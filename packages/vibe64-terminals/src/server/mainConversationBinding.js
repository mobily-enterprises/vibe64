import { AppError } from "@jskit-ai/kernel/server/runtime";
import { isNativeConversationBindingKey } from "./nativeConversationRetirement.js";
import { vibe64AssistantConversationKey, vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { conversationMessageIdentity, conversationMessageVersion } from "@local/vibe64-runtime/server/sessionStore";
import {
  codexAppServerThreadIdForSession,
  codexAppServerThreadPreparationForSession,
  codexAppServerToolSchemaIdentityForSession,
  writeCodexAppServerIdentityMetadata
} from "@local/vibe64-runtime/server/codexAppServerSessionBridge";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { readAssistantChangeoverState, requireCompletedNativeConversationReplacement, STATE_KEY } from "./mainConversationContext.js";
import { createCodexMainMessagePreparation } from "./mainConversationMessages.js";
import { isZapHandover } from "../shared/conversationZap.js";
import { asSentence } from "../shared/sentenceText.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").OpenCodeHostPreparation} OpenCodeHostPreparation */
/** @typedef {import("./types.js").OpenCodeConversationEvents} OpenCodeConversationEvents */
/** @typedef {import("./types.js").OpenCodeConversationPresentation} OpenCodeConversationPresentation */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").PublishNativeConversation} PublishNativeConversation */
/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */
/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

// A history budget of exactly JSKIT's empty catch-up envelope sends none of the chat.
const ZAP_HISTORY_BYTES = Buffer.byteLength(JSON.stringify({ messages: [], removedMessageIds: [] }));

const MAIN_CONVERSATION_PRESENTATION = Object.freeze({
  label: "Vibe64 conversation changeover",
  applicationName: "Vibe64",
  contextName: "Vibe64 session",
  sharedContext: "The workspace and visible conversation are shared.",
  replacementUnavailableCode: "vibe64_conversation_replacement_unavailable",
  unconfirmedCode: "vibe64_changeover_delivery_unconfirmed",
  unconfirmedMessage: "The AI may have received this message, but delivery could not be confirmed. Retry this same message to check its receipt without sending it twice, or Cancel it so later messages can be sent. You can still choose another AI."
});

function requireCompletedConversationRewind(session) {
  requireCompletedNativeConversationReplacement(session);
  const state = readAssistantChangeoverState(session?.metadata);
  if (state?.rewind && !state.rewind.completed) {
    throw new AppError(409, "An unfinished conversation Undo from a previous release blocks assistant work. Complete it using the previous release before upgrading.", { code: "vibe64_conversation_rewind_pending" });
  }
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {object} current
 */
async function requireMainConversationAdmission(runtime, sessionId, current) {
  requireCompletedConversationRewind(current.session || await runtime.getSessionWithoutSource(sessionId));
}

function synchronousConversationHost(provider, sessionId, context, purpose, label) {
  const host = provider.prepareConversationHost(sessionId, context, purpose);
  if (!host || host instanceof Promise) {
    throw new TypeError(`${label} requires synchronous native host facilities.`);
  }
  return host;
}

/**
 * Project cleanup has no conversation identity. This returns configured native
 * facilities synchronously; the shared owner retains its original preparation.
 */
function prepareProjectConversationCleanup(provider, context, input) {
  const host = synchronousConversationHost(provider, undefined, context, "projectCleanup", "Project cleanup");
  return { engine: provider.id, native: host.native, context, input };
}

/**
 * Account cleanup preserves the native owner's synchronous closing fence.
 */
function prepareConversationRuntimeInvalidation(provider, context, input) {
  const host = synchronousConversationHost(provider, undefined, context, "invalidation", "Runtime invalidation");
  return { engine: provider.id, native: host.native, context, input };
}

/**
 * Startup uses the same configured native owner without creating a Main binding.
 */
function prepareConversationReconciliation(provider, context, sessions, options) {
  const host = synchronousConversationHost(provider, undefined, context, "reconciliation", "Reconciliation");
  return { engine: provider.id, native: host.native, context, sessions, options };
}

/**
 * Explicit readiness prepares the selected host facilities without opening a
 * retained binding. Native readiness decisions belong to the common driver.
 */
async function prepareSessionConversationReadiness(provider, sessionId, context) {
  const request = provider.prepareConversationRequest("ensureSession", context);
  const host = await provider.prepareConversationHost(sessionId, context, "readiness");
  return { sessionId, engine: provider.id, native: host.native, context: request.context };
}

async function prepareSessionConversationSettings(provider, sessionId, context) {
  const host = await provider.prepareConversationHost(sessionId, context, "settings");
  return { sessionId, engine: provider.id, native: host.native, context };
}

/**
 * Creation has no retained native identity. The same admitted application owner
 * prepares its input and native facilities without constructing a Main binding.
 */
async function prepareSessionConversationCreation(provider, sessionId, context, input) {
  const request = provider.prepareConversationRequest("createConversation", context, input);
  const host = await provider.prepareConversationHost(sessionId, context, "create");
  return { sessionId, engine: provider.id, native: host.native, input: request.input, context: request.context };
}

/**
 * Activity reads the selected inventory without opening a retained conversation.
 */
async function prepareSessionConversationActivity(provider, sessionId, context) {
  const host = await provider.prepareConversationHost(sessionId, context, "activity");
  return {
    sessionId,
    engine: provider.id,
    native: host.native,
    context: Object.hasOwn(host, "context") ? host.context : context
  };
}

/**
 * Renewal proof cleanup uses its original trusted lifecycle authority. Facilities
 * are synchronous; native owners retain the close/release order and lazy reads.
 */
function prepareSessionConversationRenewalProof(provider, sessionId, context, input, method) {
  const request = provider.prepareConversationRequest(method, context, input);
  const host = synchronousConversationHost(provider, sessionId, context, "renewalProof", "Renewal proof release");
  return {
    sessionId,
    engine: provider.id,
    native: host.native,
    context: Object.hasOwn(request, "context") ? request.context : context,
    input: Object.hasOwn(request, "input") ? request.input : input
  };
}

/**
 * Renewal supplies the original native owner without reading or opening a Main binding.
 */
async function prepareSessionConversationRenewal(provider, sessionId, context, input) {
  const host = await provider.prepareConversationHost(sessionId, context, "renewal");
  return { sessionId, engine: provider.id, native: host.native, context, input };
}

/**
 * Uncached cleanup prepares resource ownership without opening a Main record.
 */
async function prepareSessionConversationDisposal(provider, sessionId, context, options) {
  const host = await provider.prepareConversationHost(sessionId, context, "dispose");
  return {
    sessionId,
    namespace: host.namespace,
    engine: provider.id,
    native: host.native,
    context,
    options: Object.hasOwn(host, "cleanupOptions") ? host.cleanupOptions : options
  };
}

/**
 * Historical source records retain native IDs without the later scoped identity.
 * Keep the original provider request codec; no retained binding is constructed.
 */
async function prepareSessionDetachedConversationCleanup(provider, sessionId, context, input, method) {
  const request = provider.prepareConversationRequest(method, context, input);
  const host = await provider.prepareConversationHost(sessionId, context, "detachedCleanup");
  return { sessionId, engine: provider.id, native: host.native, input: request.input, context: request.context };
}

/**
 * Detached execution retains admitted context separately from the original
 * provider-specific native options, without opening a Main binding.
 */
async function prepareSessionDetachedConversationRun(provider, sessionId, context, input, options) {
  const host = await provider.prepareConversationHost(sessionId, context, "detached", input);
  return { sessionId, engine: provider.id, native: host.native, context, input, options };
}

/**
 * Storage authority and engine selection come from the saved binding, independently
 * of the current assistant. The caller retains preservation and writer exclusion.
 */
async function prepareSessionConversationStorage(provider, sessionId, context, binding) {
  const host = await provider.prepareConversationHost(sessionId, context, "storage");
  return { sessionId, engine: provider.id, native: host.native, binding, context };
}

/**
 * The provider contributes its existing native owner and historical state projection.
 * Application binding, admission and transcript ownership are assembled only here.
 */
async function createSessionConversationBinding(provider, sessionId, options = {}) {
  const { prepareInput, ...openingContext } = options;
  const engine = provider.id;
  const selection = engine === "codex" ? openingContext.selection : undefined;
  if (engine === "codex") delete openingContext.selection;
  const scoped = (openingContext.assistantScope || openingContext.routingConversationId) && openingContext.scopedConversationId;
  const conversationId = scoped ? String(openingContext.scopedConversationId ?? "").trim() : "";
  if (scoped) {
    requireScopedConversationContext(
      sessionId,
      openingContext,
      conversationId,
      engine === "codex" ? "The scoped conversation must retain its original scope and native identity." : undefined
    );
  }
  const host = await provider.prepareConversationHost(sessionId, openingContext, scoped ? "scoped" : "main");
  if (scoped) {
    return {
      sessionId,
      namespace: `${host.namespace}\0${conversationId}`,
      engine,
      native: { ...host.native, scoped: { conversationId, context: openingContext } }
    };
  }
  const { runtime, session } = host.context;
  const original = createMainConversationBinding(runtime.store, sessionId, {
    runtime,
    session,
    readSession: () => runtime.getSessionWithoutSource(sessionId)
  });
  const conversation = original.conversation({ engine, publish: host.publish, checkpoint: host.checkpoint });
  // A budget lifts JSKIT's 30-message window, so a host without context usage
  // gets one only while a zap awaits its first message; every replacement rebinds.
  const zapPending = !host.readContextUsage && isZapHandover((await conversation.state.read())?.replacement?.handover);
  const binding = {
    ...conversation,
    namespace: host.namespace,
    engine,
    prepareInput: engine === "codex" && prepareInput ? async (input, current) => {
      const prepared = await prepareInput(input, current);
      return { ...prepared, actorContext: prepared.vibe64User || null };
    } : prepareInput,
    ...(host.readContextUsage || zapPending ? {
      async maximumHistoryBytes({ context, signal, input, handover, setPhase }) {
        // A zap's fresh conversation sees its handover line and none of the chat.
        if (isZapHandover(handover)) return ZAP_HISTORY_BYTES;
        if (!host.readContextUsage) return Number.MAX_SAFE_INTEGER;
        /**
         * Count UTF-8 bytes conservatively instead of assuming English text's
         * usual characters/token ratio. Keep normal model settings unchanged.
         * The window already ends at the native auto-compaction point.
         */
        const room = async () => {
          const { usedTokens, windowTokens } = await host.readContextUsage({ context, signal, input });
          if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 ||
              !Number.isSafeInteger(windowTokens) || windowTokens < 1) {
            throw new AppError(503, "The selected assistant's context usage is unavailable. Retry after reconnecting it.", { code: "vibe64_assistant_context_unavailable" });
          }
          const reserve = Math.max(32_768, Math.ceil(windowTokens * 0.05));
          const requestBytes = Buffer.byteLength(String(input.message || "")) +
            Buffer.byteLength(JSON.stringify(handover || ""));
          return windowTokens - usedTokens - reserve - requestBytes - 4096;
        };
        let bytes = await room();
        // A nearly full native context is summarised in place, exactly as its
        // own automatic compaction would, before the missed history is sized.
        if (bytes < 32_768 && host.compactContext) {
          try {
            await setPhase("compacting");
            // A working turn cannot be summarised, but it compacts itself as
            // it works, so the message joins it with the history that fits.
            if (await host.compactContext({ context, signal, input }) === false) return Math.max(bytes, 1024);
          } catch (error) {
            if (signal?.aborted) throw error;
            const reason = String(error?.message || "").trim();
            throw new AppError(409, `The assistant's memory is full and could not be summarised automatically${reason ? `: ${asSentence(reason)}` : "."} Your chat is saved; try again.`, {
              code: "vibe64_assistant_context_full",
              params: { reason: error.message },
              messageCode: "vibe64_assistant_context_compaction_failed",
              messageParams: { reason: error.message }
            });
          } finally {
            await setPhase("preparing");
          }
          bytes = await room();
        }
        if (bytes < 1024) {
          throw new AppError(409, "The assistant's memory is too full to receive this conversation. Your chat is saved; try again, or switch to another assistant.", {
            code: "vibe64_assistant_context_full",
            messageCode: "vibe64_assistant_context_too_full"
          });
        }
        return bytes;
      }
    } : {}),
    ...(engine === "codex" ? { selection } : {}),
    async admission(current) {
      if (engine !== "codex") return requireMainConversationAdmission(runtime, sessionId, current);
      const latest = await runtime.getSessionWithoutSource(sessionId);
      requireCompletedConversationRewind(latest);
      if (vibe64AssistantSelectionFromMetadata(latest.metadata).engineId !== "codex") {
        throw new AppError(409, "The selected assistant changed. Open its current conversation.", {
          code: "vibe64_main_assistant_changed"
        });
      }
    },
    async read(current, representation, nativeResult) {
      const value = await host.state.read(current, representation, nativeResult);
      if (!Object.hasOwn(value, "session")) return value;
      const configuration = vibe64AssistantSelectionFromMetadata(value.session.metadata);
      // JSKIT reads a ready replacement as pending, and its composer then refuses the
      // very message that delivers the briefing (the send reads the saved state, not
      // this). Only a replacement still being prepared holds Send.
      const delivery = await original.state.read();
      if (delivery?.replacement?.status === "ready") delete delivery.replacement;
      return {
        threadId: value.threadId,
        configuration,
        ...(Object.hasOwn(value, "run") ? { run: value.run } : {}),
        ...(Object.hasOwn(value, "turn") ? { turn: value.turn } : {}),
        delivery,
        nativeResult: value.nativeResult
      };
    },
    ...(host.state.readIdentity ? {
      identity: {
        ...conversation.identity,
        read: host.state.readIdentity,
        ...(host.state.readToolSchemaIdentity ? { readToolSchemaIdentity: host.state.readToolSchemaIdentity } : {})
      }
    } : {}),
    native: engine === "codex" ? {
      ...host.native,
      messagePreparation: createCodexMainMessagePreparation(sessionId, host.messageEnvironment, host.native.messagePreparation)
    } : host.native
  };
  return binding;
}

// Claude message preparation marks these stages on JSKIT's delivery observer.
const CLAUDE_PREPARATION_DELIVERY_STAGES = Object.freeze(["git-actor", "genesis-rendered"]);

function requireScopedConversationContext(
  sessionId,
  context,
  conversationId,
  message = "A scoped conversation requires its original scope and native identity."
) {
  if (!conversationId || (context.assistantScope
    ? context.assistantScope.id !== sessionId
    : context.session?.sessionId !== sessionId || !context.runtime)) {
    throw new TypeError(message);
  }
}

async function openMainConversation(conversationRuntime, context, prepareInput, representation = "native") {
  if (!conversationRuntime || context.assistantScope) return null;
  return conversationRuntime.open({
    id: context.sessionId,
    representation,
    context: { ...context, ...(prepareInput ? { prepareInput } : {}) }
  });
}

/**
 * Publishes a Main conversation event to the application, then to the conversation runtime.
 * @param {(sessionId: string) => string} namespaceForSession
 * @param {PublishSessionChanged} publishApplicationSessionChanged
 * @param {PublishNativeConversation} publishConversation
 * @param {string} sessionId
 * @param {object} event
 * @param {object} [applicationEvent] the application's copy, when it differs from the conversation's
 */
async function publishMainConversationEvent(
  namespaceForSession,
  publishApplicationSessionChanged,
  publishConversation,
  sessionId,
  event,
  applicationEvent = event
) {
  await publishApplicationSessionChanged(sessionId, applicationEvent);
  await publishConversation({ namespace: namespaceForSession(sessionId), sessionId, event });
}

/**
 * The original files remain authoritative. This composition does not open a
 * provider, copy a native run, create a runtime record or subscribe to output.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {object} context
 */
function createMainConversationBinding(store, sessionId, context) {
  const binding = {
    state: {
      async read() {
        const saved = await store.readMetadataValue(sessionId, STATE_KEY);
        return saved ? JSON.parse(saved) : undefined;
      },
      write: (value) => saveState(store, sessionId, value),
      transaction: (callback) => store.mutateSession(sessionId, () => callback({
        write: (value) => saveState(store, sessionId, value),
        async releaseBinding(replacement) {
          for (const name of replacement.bindingNames) await store.deleteMetadataValue(sessionId, name);
          // A stopped terminal's resume command must not advertise the predecessor.
          await store.deleteMetadataValue(sessionId, "agent_resume_command");
          const current = context.readSession ? await context.readSession() : context.session;
          for (const run of current.agentRuns || []) {
            if (run.providerThreadId === replacement.previous.conversationId || run.threadId === replacement.previous.conversationId) {
              await store.writeAgentRunEvent(sessionId, run.id, {
                event: { kind: "native-context-replaced" },
                patch: { providerThreadId: "", threadId: "", providerTurnId: "", turnId: "", providerGoalThreadId: "" }
              });
            }
          }
        }
      }))
    },
    identity: context && {
      async inspect(expectedId) {
        const current = context.readSession ? await context.readSession() : context.session;
        const selection = vibe64AssistantSelectionFromMetadata(current.metadata);
        const metadata = current.metadata;
        const fail = (message) => {
          throw new AppError(409, message, { code: "vibe64_conversation_replacement_unavailable" });
        };
        if (metadata.agent_identity_provider !== selection.engineId || metadata.agent_identity_conversation_id !== expectedId ||
            !metadata.agent_identity_workdir) fail("The native predecessor identity changed or is incomplete.");
        const bindingNames = Object.keys(metadata).filter((name) =>
          (name === "agent_identity_conversation_id" || isNativeConversationBindingKey(name)) &&
          metadata[name] === expectedId);
        if (bindingNames.length < 2) fail("The native conversation binding is incomplete.");
        if (selection.engineId === "codex" && Object.hasOwn(metadata, "codex_conversation_tool_schema_identity")) {
          bindingNames.push("codex_conversation_tool_schema_identity");
        }
        return {
          bindingNames,
          previous: {
            conversationId: expectedId,
            assistantSelection: selection,
            // The session's own records (Core's trustedSessionRecords.js); agent_identity_model_provider is in the session's
            // folder, where its AI can write, so it never decides the provider.
            modelProviderId: metadata.codex_routing_home_provider || selection.modelProviderId,
            workdir: metadata.agent_identity_workdir
          }
        };
      }
    },
    transcript: {
      history: () => readMainConversationHistory(store, sessionId),
      // The changeover reads only what an engine missed through these, where the store keeps revisions.
      ...(store.conversationStorage ? createMainConversationHistory(store, sessionId) : {}),
      readConversationLog: () => store.readConversationLog(sessionId),
      readConversationLogPage: query => store.readConversationLogPage(sessionId, query),
      hasMessage: (messageId) => store.conversationMessageIdExists(sessionId, messageId),
      ...(store.findSubmittedConversationTurn
        ? { findSubmittedTurn: (messageId) => store.findSubmittedConversationTurn(sessionId, messageId) }
        : {}),
      ...(store.readConversationLogTurn ? { readTurn: (turnId) => store.readConversationLogTurn(sessionId, turnId) } : {}),
      async writeUserMessage(message) {
        const current = context.readSession ? await context.readSession() : context.session;
        return store.writeConversationUserMessage(sessionId, {
          ...message,
          turnMetadata: {
            ...message.turnMetadata,
            assistantSelection: vibe64AssistantSelectionFromMetadata(current.metadata)
          }
        });
      }
    },
    conversation({ publish, checkpoint, engine = "codex" }) {
      if (!context?.runtime || context.runtime.store !== store || context.session?.sessionId !== sessionId) {
        throw new TypeError("A main conversation requires its original runtime, session and publication facilities.");
      }
      const { runtime, session } = context;
      return {
        sessionId,
        runtime,
        state: binding.state,
        identity: binding.identity,
        transcript: binding.transcript,
        readStream: () => runtime.store.readConversationStream(sessionId),
        presentation: MAIN_CONVERSATION_PRESENTATION,
        publish: ({ nativeGoal: _nativeGoal, ...event }) => publish(sessionId, event),
        ...(checkpoint ? { checkpoint: input => checkpoint(sessionId, input) } : {}),
        ...(engine === "codex" ? {
          preparation(input) {
            return codexAppServerThreadPreparationForSession({ ...input, runtime, session });
          },
          identity: {
            ...binding.identity,
            read: workdir => codexAppServerThreadIdForSession(session, workdir),
            async readToolSchemaIdentity(workdir = session.nativeExecutionRoot || sessionSourcePath(session)) {
              return codexAppServerToolSchemaIdentityForSession({ metadata: await store.readMetadata(sessionId) }, workdir);
            },
            write({ appServerRuntime, threadId, toolSchemaIdentity, workdir }) {
              return writeCodexAppServerIdentityMetadata({ appServerRuntime, runtime, sessionId, threadId, toolSchemaIdentity, workdir });
            }
          }
        } : {})
      };
    }
  };
  return binding;
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {object} state
 */
function saveState(store, sessionId, state) {
  return store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(state));
}

function turnConversationKey(turn) {
  // readable-check: allow no-dual-shape - data: a turn names its assistant in metadata.assistantSelection, and a changeover notice only by its metadata's own engineId
  const selection = turn.metadata?.assistantSelection || turn.metadata;
  return selection?.engineId === "codex" ? "codex" : vibe64AssistantConversationKey(selection);
}

/**
 * A turn's messages as the changeover reads them, thinking aside. A turn read with its revision stamps
 * (readChangesAfter) also gives each message's `addedSequence` and `changedSequence`.
 * @param {object} turn
 */
function mainTurnMessages(turn) {
  return (turn.messages || []).filter((message) => (
    message.role !== "thinking"
  )).map((message) => {
    const id = conversationMessageIdentity(turn.turnId, message);
    const content = { role: message.role, text: message.text, attachments: message.attachments || [] };
    return {
      id,
      ...content,
      messageId: message.messageId,
      ...(message.receipt === false ? { receipt: false } : {}),
      engineId: turnConversationKey(turn) || "",
      assistantSelection: turn.metadata?.assistantSelection,
      originalVersion: turn.metadata?.nativeMessageVersions?.[id],
      ...(message.transcriptRevision ? {
        addedSequence: message.transcriptRevision.added,
        changedSequence: message.transcriptRevision.changed
      } : {}),
      version: conversationMessageVersion(content)
    };
  });
}

/**
 * The transcript remains authoritative. Delivery cursors and pending native
 * writes share one record so Send and AI changes use the same boundary.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function readMainConversationHistory(store, sessionId) {
  return (await store.readConversationLog(sessionId)).flatMap(mainTurnMessages);
}

/**
 * A turn's later replies repeat its first's identity. The first keeps it; each later one adds its own message id, or
 * its place among them, and a repeated identity's original version (which names only the last reply written) is
 * dropped. The changeover gives a list of messages these identities itself (JSKIT's continuity.js distinctMessages);
 * a history reader's messages already have them, so a saved `seen` version means the same message either way.
 * @param {object[]} messages one turn's
 */
function distinctTurnMessages(messages) {
  const repeats = Map.groupBy(messages, (message) => message.id);
  return messages.map((message) => {
    const repeated = repeats.get(message.id);
    if (repeated.length === 1) return message;
    const { originalVersion: _lastWritten, ...distinct } = message;
    const position = repeated.indexOf(message);
    return position ? { ...distinct, id: `${message.id}${message.messageId || position + 1}` } : distinct;
  });
}

/**
 * The changeover's reads of a chat (JSKIT's ConversationHistoryReader), in readMainConversationHistory's message shape
 * with the changeover's distinct identities, each one transaction that opens only the turns it returns: what changed
 * after a revision (the chat's own, kept by its store), the newest messages and one message. A send to an engine
 * therefore reads what that engine missed, not the chat. A chat whose engines have no saved revision yet is read whole
 * once, and saves one.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
function createMainConversationHistory(store, sessionId) {
  const read = (operation) => store.conversationStorage.read(sessionId, operation);
  const messagesOf = (turn) => (turn?.messages?.length ? distinctTurnMessages(mainTurnMessages(turn)) : []);

  function readChangesAfter(after) {
    return read(async (transaction) => {
      const { revision, turns } = await transaction.readChangesAfter(after);
      const messages = [];
      const removed = [];
      for (const turn of turns) {
        for (const { changedSequence = 0, addedSequence = 0, ...message } of messagesOf(turn)) {
          if (changedSequence > after) messages.push({ ...message, addedSequence });
        }
        // A reply replaceAssistant dropped had the identity distinctTurnMessages gave it in its turn.
        for (const removal of turn.messages.flatMap((message) => message.transcriptRemovals || [])) {
          if (removal.removed <= after) continue;
          const id = `${conversationMessageIdentity(turn.turnId, removal)}${removal.messageId || removal.position + 1}`;
          removed.push({ addedSequence: removal.added, id });
        }
      }
      return { sequence: revision, messages, removed };
    });
  }

  function readRecentMessages(limit) {
    return read(async (transaction) => {
      const sequence = await transaction.readRevision();
      const ids = await transaction.listTurnIds();
      const messages = [];
      for (let index = ids.length - 1; index >= 0 && messages.length < limit; index -= 1) {
        messages.unshift(...messagesOf(await transaction.readTurn(ids[index])));
      }
      return { sequence, messages: limit ? messages.slice(-limit) : [] };
    });
  }

  function readMessage(messageId) {
    return read(async (transaction) => {
      const turnId = await transaction.findMessageTurnId(messageId);
      return (turnId && messagesOf(await transaction.readTurn(turnId)).find((message) => message.messageId === messageId)) || null;
    });
  }

  return Object.freeze({
    readChangesAfter,
    readRecentMessages,
    readMessage
  });
}

export {
  MAIN_CONVERSATION_PRESENTATION,
  requireCompletedConversationRewind,
  prepareProjectConversationCleanup,
  prepareConversationRuntimeInvalidation,
  prepareConversationReconciliation,
  prepareSessionConversationReadiness,
  prepareSessionConversationSettings,
  prepareSessionConversationCreation,
  prepareSessionConversationActivity,
  prepareSessionConversationRenewalProof,
  prepareSessionConversationRenewal,
  prepareSessionConversationDisposal,
  prepareSessionDetachedConversationCleanup,
  prepareSessionDetachedConversationRun,
  prepareSessionConversationStorage,
  createSessionConversationBinding,
  CLAUDE_PREPARATION_DELIVERY_STAGES,
  openMainConversation,
  publishMainConversationEvent,
  createMainConversationBinding,
  createMainConversationHistory,
  distinctTurnMessages,
  readMainConversationHistory
};
