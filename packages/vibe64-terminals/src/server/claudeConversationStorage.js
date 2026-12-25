import path from "node:path";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { VIBE64_ASSISTANT_ENGINE_IDS, VIBE64_ASSISTANT_TRANSPORT_IDS } from "@local/vibe64-runtime/shared";
import { renewalCleanupContext } from "./sessionRenewalHandover.js";

const ENGINE = VIBE64_ASSISTANT_ENGINE_IDS.CLAUDE;
const TRANSPORT = VIBE64_ASSISTANT_TRANSPORT_IDS.CLAUDE_STREAM_JSON;

/** Apply only to an offline disposable copy, never to a live execution owner. */
export function prepareCopiedClaudeConversationState(serialized) {
  const state = JSON.parse(serialized);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid copied Claude conversation state.");
  state.executionId = "";
  if (["starting", "active", "finalizing"].includes(state.state)) state.state = "interrupted";
  return JSON.stringify(state);
}

/** Prepare retained Helper/Colleague receipts in an offline copied state tree. */
export async function prepareCopiedScopedClaudeConversations(root) {
  let count = 0;
  async function visit(directory, receiptDepth = 0) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(file, entry.name === "claude-conversations" ? 1 : receiptDepth ? receiptDepth + 1 : 0);
      } else if (receiptDepth === 2 && entry.name.endsWith(".json")) {
        if (!entry.isFile()) throw new Error("Copied Claude receipts must be regular files.");
        const serialized = await readFile(file, "utf8");
        if (JSON.parse(serialized).schemaVersion !== 1) {
          throw new Error("Upgrade the parent's retained Claude conversation before copying it.");
        }
        await writeFile(file, prepareCopiedClaudeConversationState(serialized), { mode: 0o600 });
        count += 1;
      }
      // Directory aliases are never followed into the parent or another tree.
    }
  }
  await visit(root);
  return count;
}

/**
 * Vibe64's existing session metadata and retained scoped-Claude receipt storage.
 * @param {object} dependencies
 * @param {typeof import("./terminalShared.js").claudeConversationError} dependencies.createError
 */
function createClaudeConversationStorage({ createError: error }) {
  /** A renewal successor stays hidden until its renewal commits, so only renewal-only session access reaches it. */
  const renewalSuccessor = context => Boolean(context.session?.metadata?.renewed_from);

  async function metadata(context, values) {
    if (context.assistantScope) return;
    const store = context.runtime.store;
    const renewal = renewalSuccessor(context);
    const write = renewal ? store.writeMetadataValueForRenewal.bind(store) : store.writeMetadataValue.bind(store);
    const mutate = renewal ? store.mutateSessionForRenewal.bind(store) : store.mutateSession.bind(store);
    // Values written as the ones already saved change nothing; the writes report their own changes.
    await mutate(context.sessionId, async () => {
      for (const [name, value] of Object.entries(values)) {
        if (value === null) await store.deleteMetadataValue(context.sessionId, name);
        else await write(context.sessionId, name, String(value));
      }
    }, { changed: () => false });
    context.session.metadata ||= {};
    Object.assign(context.session.metadata, values);
    for (const [name, value] of Object.entries(values)) {
      if (value === null) delete context.session.metadata[name];
    }
  }

  function scopedConversationPath(context, id) {
    return path.join(context.assistantScope.runtimeRoot, "claude-conversations", context.sessionId, `${id}.json`);
  }
  async function save(entry) {
    const state = {
      executionId: entry.process?.executionId || entry.executionId || "",
      accountIdentity: entry.accountIdentity,
      accountIdentities: entry.accountIdentities,
      sent: entry.sent,
      state: entry.turn?.state || "ready",
      turnId: entry.turn?.id || "",
      pausedGoal: entry.pausedGoal || null,
      blockedGoal: entry.blockedGoal || null,
      lastMessageId: entry.lastMessageId || "",
      main: entry.main,
      persistent: entry.persistent === true,
      nativeWorkdir: entry.nativeWorkdir || entry.context.workdir
    };
    if (!entry.context.assistantScope) {
      return metadata(entry.context, { [`claude_conversation_${entry.id}`]: JSON.stringify(state) });
    }
    if (!entry.persistent) return;
    const file = scopedConversationPath(entry.context, entry.id);
    const contents = JSON.stringify({ schemaVersion: 1, ...state });
    const saving = (entry.saving || Promise.resolve()).then(async () => {
      await writeFileAtomic(file, contents, { directoryMode: 0o700, fileMode: 0o600 });
    });
    // The queue tail only orders later saves; this save's own caller receives its failure.
    entry.saving = saving.catch(() => {});
    await saving;
  }

  const projectContextRoot = entry => entry.context.runtime.projectContextRoot || entry.context.workdir;

  const modelProviderId = entry => entry.context.selection.modelProviderId;

  function readSessionConversations(ctx) {
    const records = session => ({
      get context() {
        return { ...ctx, session };
      },
      ids: Object.entries(session?.metadata || {})
        .filter(([key, value]) => key.startsWith("claude_conversation_") && key !== "claude_conversation_id" && value)
        .map(([key]) => key.slice("claude_conversation_".length))
    });
    // A deleted conversation must not be restored from a captured old snapshot.
    if (ctx.assistantScope) return records(null);
    // Renewal cleanup rereads its exact hidden session through the renewal reader.
    if (!renewalCleanupContext(ctx.sessionId, ctx)) {
      return Promise.resolve(ctx.runtime.getSessionWithoutSource(ctx.sessionId)).then(records);
    }
    return ctx.runtime.getSessionForRenewalWithoutSource(ctx.sessionId).then(session => {
      renewalCleanupContext(ctx.sessionId, { ...ctx, session });
      return records(session);
    });
  }

  function select(ctx, id) {
    // Restoring a retained entry is not a main-chat changeover. Only a main
    // operation selects Claude, including when restoration already cached it.
    const identity = {
      claude_conversation_id: id,
      agent_identity_conversation_id: id,
      agent_identity_provider: ENGINE,
      agent_identity_resume_strategy: "provider-native",
      agent_identity_status: "ready",
      agent_identity_workdir: ctx.workdir,
      agent_transport_id: TRANSPORT,
      agent_transport_kind: "stream-json"
    };
    if (Object.entries(identity).some(([name, value]) => ctx.session?.metadata?.[name] !== value)) {
      return metadata(ctx, identity);
    }
  }

  function read(ctx, id) {
    if (!ctx.assistantScope) return ctx.session?.metadata?.[`claude_conversation_${id}`];
    return (async () => {
      try {
        const saved = await readFile(scopedConversationPath(ctx, id), "utf8");
        let state = null;
        try {
          state = JSON.parse(saved);
        } catch {
          // A damaged record is kept as it is for repair; the refusal below says what to do.
        }
        if (!state || typeof state !== "object" || Array.isArray(state)) {
          throw error("This saved Claude conversation is damaged and cannot be read. Restore its saved state, or start a new conversation.", { code: "vibe64_claude_conversation_unreadable" });
        }
        if (state.schemaVersion !== 1) throw error("This retained Claude conversation needs a compatible Vibe64 release.", { code: "vibe64_claude_conversation_release_required" });
        return saved;
      } catch (failure) {
        if (failure.code !== "ENOENT") throw failure;
      }
    })();
  }

  async function remove(entry) {
    await metadata(entry.context, { [`claude_conversation_${entry.id}`]: null });
    if (entry.context.assistantScope) {
      await entry.saving;
      await rm(scopedConversationPath(entry.context, entry.id), { force: true });
    }
  }

  const hasMessage = (ctx, messageId) => renewalSuccessor(ctx)
    ? ctx.runtime.store.conversationMessageIdExistsForRenewal(ctx.sessionId, messageId)
    : ctx.runtime.store.conversationMessageIdExists(ctx.sessionId, messageId);

  return Object.freeze({
    metadata,
    projectContextRoot,
    modelProviderId,
    readSessionConversations,
    select,
    read,
    save,
    remove,
    hasMessage
  });
}

export { createClaudeConversationStorage };
