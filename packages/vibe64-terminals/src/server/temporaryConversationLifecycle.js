import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import {
  assistantRoutingPreferences,
  assistantRoutingFromMetadata
} from "@local/vibe64-runtime/shared/assistantRouting";
import { actsAsWorkspaceOwner } from "@local/vibe64-core/server/actionContext";
import {
  ASSISTANT_NO_FINISHING
} from "@local/vibe64-runtime/shared/assistantFinishing";
import { throwIfAgentWriteBusy } from "@local/vibe64-runtime/server/agentWriteLock";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import {
  teamTemporaryModesRefusal,
  temporaryAutoModeRefusal,
  presentation,
  recentChatContext,
  numberedConversations,
  temporaryConversationNamespace,
  routingRequest
} from "./temporaryConversationRules.js";
import { NO_MESSAGES } from "./temporaryConversationTurns.js";

/** @typedef {import("./types.js").ReadSessionContext} ReadSessionContext */
/** @typedef {import("./types.js").ConversationRuntime} ConversationRuntime */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRouting} AssistantRouting */
/** @typedef {import("./types.js").TemporaryConversationRecords} TemporaryConversationRecords */
/** @typedef {import("./types.js").TemporaryConversationTurns} TemporaryConversationTurns */
/** @typedef {import("./types.js").ConversationTurnPublishers} ConversationTurnPublishers */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * A temporary chat from creation to Close: creating, listing and reading chats, stopping a turn,
 * closing and retiring chats, finishing an interrupted Close after its engine's next turn or before
 * the session is archived or renewed, and saving an idle turn before its review.
 * @param {object} dependencies
 * @param {TemporaryConversationRecords} dependencies.chatRecords
 * @param {TemporaryConversationTurns} dependencies.chatTurns
 * @param {ConversationRuntime} dependencies.conversationRuntime
 * @param {SessionAgentManager} dependencies.sessionAgent
 * @param {ReadSessionContext} dependencies.readSessionContext
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {number} dependencies.temporaryCompletionAttempts
 * @param {number} dependencies.temporaryCompletionRetryMs
 * @param {AssistantRouting} dependencies.routing
 * @param {ConversationTurnPublishers} dependencies.conversationTurns
 * @param {RuntimeLogger} dependencies.logger
 */
function createTemporaryConversationLifecycle({
  chatRecords,
  chatTurns,
  conversationRuntime,
  sessionAgent,
  readSessionContext,
  publishSessionChanged,
  temporaryCompletionAttempts,
  temporaryCompletionRetryMs,
  routing,
  conversationTurns,
  logger
}) {
  /**
   * `options.aiTask`, from the AI tasks feature only, makes this chat that task's conversation: it receives
   * the session's conversations inside this write, and returns the task to save or throws its refusal.
   */
  async function createTemporaryConversation(sessionId, input, options = {}) {
    let created = false;
    const { aiTask = null, ...writeOptions } = options;
    const result = await chatTurns.writeSnapshot(sessionId, writeOptions, async (ctx) => {
      const conversationId = input.conversationId || randomUUID();
      const existing = await ctx.runtime.store.readSessionConversation(sessionId, conversationId);
      if (existing) return chatTurns.snapshotWithAccess(ctx, existing);
      const task = aiTask ? aiTask(await ctx.runtime.store.listSessionConversations(sessionId)) : null;
      created = true;
      const parentPreferences = assistantRoutingFromMetadata(ctx.session.metadata);
      const parentSelection = vibe64AssistantSelectionFromMetadata(ctx.session.metadata);
      // Team members' temporary chats run on their own Fix it with AI or Custom model; no person is the owner only on
      // the standalone editor.
      const owner = actsAsWorkspaceOwner(input.vibe64User || options.vibe64User);
      let inheritedPreferences = { mode: "fix" };
      if (owner) {
        inheritedPreferences = parentPreferences
          ? { ...parentPreferences, mode: parentPreferences.mode === "auto" ? "senior" : parentPreferences.mode }
          : { mode: "senior", override: parentSelection };
      }
      const fixRequired = task?.turn.routing === "fix";
      const requestedPreferences = fixRequired ? { mode: "fix" } : input.assistantRouting || inheritedPreferences;
      if (requestedPreferences.mode === "auto") throw temporaryAutoModeRefusal(owner);
      if (!owner && ["senior", "junior"].includes(requestedPreferences.mode)) throw teamTemporaryModesRefusal();
      // A Custom model asked for here is resolved and checked as changing to it is (updateTemporaryConversation).
      const customOverride = requestedPreferences === input.assistantRouting && requestedPreferences.mode === "custom"
        ? { override: await sessionAgent.resolveSelection(requestedPreferences.override, ctx) } : {};
      if (customOverride.override) await sessionAgent.requireAssistantAccessForSelection(customOverride.override, ctx);
      const preferences = assistantRoutingPreferences({ ...requestedPreferences, ...customOverride, ...ASSISTANT_NO_FINISHING });
      const initialPresentation = presentation(input.presentation);
      const recentContext = input.includeRecentChatContext === true
        ? await ctx.runtime.store.mutateSession(sessionId, () => recentChatContext(ctx.runtime.store, sessionId)) : null;
      // Numbered among the temporary chats alone, as their tabs list them: an AI task's conversation is none of them.
      const chats = (await ctx.runtime.store.listSessionConversations(sessionId)).filter(record => !record.task);
      const numbers = numberedConversations(chats).map(item => item.number);
      const record = await ctx.runtime.store.writeSessionConversation(sessionId, conversationId, {
        ...initialPresentation,
        ...(task ? { task } : {}),
        number: Math.max(0, ...numbers) + 1,
        ...(Object.hasOwn(initialPresentation, "draft") ? { draftRevision: randomUUID() } : {}),
        ...(preferences ? {
          routingMetadata: {
            assistant_routing: JSON.stringify(preferences),
            ...(recentContext ? { assistant_changeover: JSON.stringify({ lastEngine: "", engines: {} }) } : {})
          }
        } : {}),
        ...(recentContext ? { recentChatContext: recentContext } : {}),
        // Its mode decides its model; a model of the person's own is Custom, checked above.
        agentSettings: {},
        assistantSelection: parentSelection,
        providerConversationId: "",
        nativeBindings: {},
        state: "open",
        status: "ready",
        attachments: []
      });
      return chatTurns.snapshotWithAccess(ctx, record);
    });
    // Other open views of this session list the new chat; Close has the same notice.
    if (created && result?.ok !== false) {
      await publishSessionChanged(sessionId, {
        reason: "temporary-conversation-created",
        payload: { conversationId: result.conversationId }
      });
    }
    return result;
  }

  /**
   * The person's temporary chats, as their tabs and Colleague's list read them, without their messages: a tab reads
   * its chat's own, and the AI reads them with the read tool. An AI task's conversation belongs to its task's window,
   * so it is never listed.
   */
  async function listTemporaryConversations(sessionId, options = {}) {
    let context;
    const list = async (ctx, savedOnly = false) => {
      context = ctx;
      const records = (await ctx.runtime.store.listSessionConversations(sessionId))
        .filter(record => !record.task);
      const conversations = [];
      for (const record of records) {
        conversations.push(savedOnly
          ? await chatTurns.savedSnapshot(ctx, record, undefined, NO_MESSAGES)
          : await chatTurns.displaySnapshot(ctx, record, undefined, NO_MESSAGES));
      }
      return { ok: true, conversations: numberedConversations(conversations) };
    };
    let result = await chatTurns.write(sessionId, { ...options, lockWaitMs: 0 }, list);
    if (result?.code === "vibe64_agent_write_mode_busy") {
      context = await readSessionContext(sessionId, options);
      result = await list(context, true);
    }
    if (result?.ok === false) return result;
    if (result.conversations.some(record => record.deferredReconciliation)) return result;
    // Provider availability is read-only and can be slow. Polling must not
    // hold the session write lock while looking up every chat's modes.
    return {
      ...result,
      conversations: await Promise.all(result.conversations.map(async (record) => ({
        ...record,
        purposes: await chatRecords.purposes(context, record)
      })))
    };
  }

  /**
   * A temporary chat as its views show it, with its newest `input.messageLimit` messages (12 by default) before
   * `input.beforeMessageId`, read from only the turns they come from. `options.transcriptQuery` narrows the
   * transcript page the conversation runtime reads.
   * @param {string} sessionId
   * @param {object} input
   * @param {object} [options]
   * @param {object} [options.transcriptQuery]
   */
  async function readTemporaryConversation(sessionId, input, options = {}) {
    const { transcriptQuery, ...context } = options;
    const messageWindow = { beforeMessageId: input.beforeMessageId || "", limit: input.messageLimit || 12 };
    let deferred = false;
    try {
      await routing.reconcile(sessionId, { ...context, conversationId: input.conversationId, lockWaitMs: 0 });
    } catch (error) {
      if (error.code !== "vibe64_agent_write_mode_busy") throw error;
      deferred = true;
    }
    let result = deferred ? { code: "vibe64_agent_write_mode_busy" }
      : await chatTurns.writeSnapshot(sessionId, { ...context, lockWaitMs: 0 }, async (ctx) =>
        chatTurns.displaySnapshot(ctx, await chatRecords.recordFor(ctx, input.conversationId), transcriptQuery, messageWindow));
    if (result?.code === "vibe64_agent_write_mode_busy") {
      const ctx = await readSessionContext(sessionId, context);
      result = await chatTurns.savedSnapshot(ctx, await chatRecords.recordFor(ctx, input.conversationId), transcriptQuery, messageWindow);
    }
    if (result.missingMessageCursor) {
      throw new AppError(409, "This message cursor no longer exists. Read the latest messages again.", { code: "vibe64_conversation_cursor_missing" });
    }
    return result;
  }

  /**
   * Settles what an earlier server left in a temporary chat's routing, as opening it would: restart recovery's way in
   * (serviceTurnRecovery.js), which waits for the session's lock instead of deferring.
   * @param {string} sessionId
   * @param {{ conversationId: string }} input
   */
  async function reconcileTemporaryConversation(sessionId, { conversationId, ...options }) {
    await routing.reconcile(sessionId, { ...options, conversationId });
  }

  /**
   * Restart recovery's stop of a temporary chat's turn it could not settle (serviceTurnRecovery.js).
   * @param {string} sessionId
   * @param {{ conversationId: string }} options
   * @param {{ messageId: string, error: string }} input
   */
  function stopUnrecoveredTemporaryTurn(sessionId, options, input) {
    return routing.stopUnrecovered(sessionId, options, input);
  }

  async function stopTemporaryConversation(sessionId, input, options = {}) {
    await routing.cancel(sessionId, { ...options, conversationId: input.conversationId });
    const stopped = await chatTurns.write(sessionId, options, async (ctx) => {
      const record = await chatRecords.recordFor(ctx, input.conversationId);
      const result = await conversationRuntime.stopPersistentConversation(chatTurns.persistentConversationOptions(ctx, record));
      return { ...result, routingMetadata: record.routingMetadata };
    });
    await conversationTurns.settled(sessionId, input.conversationId);
    return stopped;
  }

  /**
   * How a chat's turn stands, read from its assistant as a turn's end reads it; null once the chat is closed.
   * @param {string} sessionId
   * @param {string} conversationId
   * @param {object} [options]
   */
  function readConversationTurn(sessionId, conversationId, options = {}) {
    return chatTurns.write(sessionId, options, async (ctx) => {
      const record = await ctx.runtime.store.readSessionConversation(sessionId, conversationId);
      if (!record) return null;
      const observed = await chatTurns.snapshot(ctx, record);
      const saved = await ctx.runtime.store.readSessionConversation(sessionId, conversationId);
      return {
        status: observed.status,
        messageId: saved?.messageId || record.messageId || "",
        outcome: observed.outcome || null,
        error: observed.error || "",
        readError: observed.readError === true,
        routingPending: observed.routingPending === true
      };
    });
  }

  /** Removes a chat's open runtime entry, with its handles, from memory. */
  function retireOpenEntry(runtime, sessionId, conversationId) {
    return conversationRuntime.retireOpenConversation({
      namespace: temporaryConversationNamespace(runtime, sessionId, conversationId),
      sessionId
    });
  }

  async function deleteTemporaryConversation(sessionId, input, options = {}) {
    try {
      await routing.cancel(sessionId, { ...options, conversationId: input.conversationId }, { waitForCleanup: true });
    } catch (error) {
      if (!["vibe64_conversation_closed", "vibe64_conversation_closing"].includes(error.code)) throw error;
    }
    let context;
    const result = await chatTurns.write(sessionId, options, async (ctx) => {
      context = ctx;
      const record = await ctx.runtime.store.readSessionConversation(sessionId, input.conversationId);
      if (!record) return { ok: true, deleted: true };
      if (routingRequest(record)?.helper) {
        throw new AppError(409, "The routing helper could not be closed. Retry closing this conversation to finish cleanup.", {
          code: "vibe64_conversation_close_helper_busy"
        });
      }
      return conversationRuntime.deletePersistentConversation(chatTurns.persistentConversationOptions(ctx, record));
    });
    if (result.ok) {
      await chatRecords.publish(context, input.conversationId, {
        payload: {
          conversationStream: context.runtime.store.clearConversationStream({
            sessionId,
            conversationId: input.conversationId
          })
        }
      });
      // The closed chat's open runtime entry and its handles leave memory now.
      await retireOpenEntry(context.runtime, sessionId, input.conversationId);
      await publishSessionChanged(sessionId, {
        reason: "temporary-conversation-closed",
        payload: { conversationId: input.conversationId }
      });
    }
    return result;
  }

  /**
   * After a turn of `engineId` settles in a session, Close finishes there each interrupted Close whose
   * remaining native conversations all belong to that engine, which is then already at work, so no
   * engine starts only for it. Such a Close is the person's own, retried, or an old repair chat the
   * 20261104 state upgrade handed to Close. A Close that still cannot finish keeps its closing record
   * for the engine's next turn or the person's own Close; this never throws.
   * @param {string} sessionId
   * @param {string} engineId
   * @param {object} [options]
   */
  async function finishInterruptedCloses(sessionId, engineId, options = {}) {
    const unfinished = error => logOperationalEvent(logger, "warn", {
      component: "vibe64.temporary_conversation",
      event: "vibe64.temporary_conversation.close_unfinished",
      sessionId,
      code: error?.code
    }, "An interrupted Close could not finish; the engine's next turn tries again.");
    if (!engineId) return;
    let records;
    try {
      records = await (await readSessionContext(sessionId, options)).runtime.store.listSessionConversations(sessionId);
    } catch (error) {
      unfinished(error);
      return;
    }
    for (const record of records) {
      const engines = Object.values(record.nativeBindings || {}).map(binding => binding?.assistantSelection?.engineId);
      if (record.state !== "closing" || engines.some(engine => engine !== engineId)) continue;
      try {
        // A busy session answers at once and keeps the record for the engine's next turn.
        await deleteTemporaryConversation(sessionId, { conversationId: record.conversationId }, { ...options, lockWaitMs: 0 });
      } catch (error) {
        unfinished(error);
      }
    }
  }

  /**
   * Before a session is archived or renewed, Close finishes there each interrupted Close, whatever its
   * engines, starting an engine for it as the person's own Close does. No Close reaches a chat in an
   * archive, so a closing record packed into one would leave its Codex and OpenCode conversations in
   * the engine's storage for good. A Close that still cannot finish keeps its record and stops the
   * archive or renewal with a retryable error that says why.
   * @param {string} sessionId
   * @param {object} [options]
   */
  async function finishInterruptedClosesBeforeArchive(sessionId, options = {}) {
    const { runtime } = await readSessionContext(sessionId, options);
    let finished = 0;
    for (const record of await runtime.store.listSessionConversations(sessionId)) {
      if (record.state !== "closing") continue;
      try {
        throwIfAgentWriteBusy(await deleteTemporaryConversation(sessionId, { conversationId: record.conversationId }, options));
      } catch (error) {
        const reason = String(error?.message || "Close did not finish").trim().replace(/\.$/u, "");
        const message = `A chat in this session could not finish closing: ${reason}. Resolve that, then try again.`;
        throw Object.assign(new AppError(409, message, {
          cause: error,
          code: "vibe64_conversation_close_unfinished",
          details: { conversationId: record.conversationId }
        }), { retryable: true });
      }
      finished += 1;
    }
    return { ok: true, finished };
  }

  /**
   * Archive: once its source is gone a session's temporary chats cannot
   * reopen, so their open runtime entries leave memory with it.
   */
  async function retireTemporaryConversations(sessionId, options = {}) {
    const { runtime } = await readSessionContext(sessionId, options);
    for (const record of await runtime.store.listSessionConversations(sessionId)) {
      await retireOpenEntry(runtime, sessionId, record.conversationId);
    }
    return { ok: true };
  }

  async function afterTemporaryTurn(sessionId, payload, options = {}) {
    // No browser event follows this idle completion, so a busy lease is
    // retried instead of leaving the saved turn in progress; the last try throws.
    for (let attempt = 1; ; attempt += 1) {
      try {
        const record = await chatTurns.write(sessionId, options, async (ctx) => {
          const conversations = await ctx.runtime.store.listSessionConversations(sessionId);
          const completed = conversations.find((item) =>
            item.providerConversationId === payload.conversationId && item.state !== "closing");
          if (!completed) return null;
          // Persist the completed reply before review checks for unanswered questions.
          const observed = await chatTurns.snapshot(ctx, completed);
          if (observed.readError) throw new Error(observed.error);
          return completed;
        });
        throwIfAgentWriteBusy(record);
        if (record?.conversationId) {
          await routing.afterTurn(sessionId, { payload: { agentRun: payload.temporaryRun } }, {
            ...options,
            conversationId: record.conversationId
          });
          await conversationTurns.settled(sessionId, record.conversationId);
          await finishInterruptedCloses(sessionId, record.assistantSelection?.engineId, options);
        }
        return;
      } catch (error) {
        if (error?.code !== "vibe64_agent_write_mode_busy" || attempt >= temporaryCompletionAttempts) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, temporaryCompletionRetryMs));
    }
  }

  return Object.freeze({
    createTemporaryConversation,
    listTemporaryConversations,
    readTemporaryConversation,
    reconcileTemporaryConversation,
    stopUnrecoveredTemporaryTurn,
    stopTemporaryConversation,
    readConversationTurn,
    deleteTemporaryConversation,
    retireTemporaryConversations,
    finishInterruptedCloses,
    finishInterruptedClosesBeforeArchive,
    afterTemporaryTurn
  });
}

export {
  createTemporaryConversationLifecycle
};
