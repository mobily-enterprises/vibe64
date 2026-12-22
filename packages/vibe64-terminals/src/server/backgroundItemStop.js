import { AppError } from "@jskit-ai/kernel/server/runtime";
import { claudeTerminalNamespace, codexTerminalNamespace, opencodeTerminalNamespace } from "./terminalShared.js";

/** @typedef {import("./types.js").ConversationRuntime} ConversationRuntime */

// The namespace each engine keeps its Main conversation's open entry under (its conversation host's `namespace`).
const MAIN_NAMESPACES = Object.freeze({
  claude: claudeTerminalNamespace,
  codex: codexTerminalNamespace,
  opencode: opencodeTerminalNamespace
});

const NOT_RUNNING = Object.freeze({
  status: 409,
  code: "vibe64_background_item_not_running",
  message: "This background item isn't running any more."
});

// JSKIT's refusals, by messageCode, in the person's words.
const REFUSALS = Object.freeze({
  conversation_forbidden: {
    status: 403,
    code: "vibe64_background_item_forbidden",
    message: "You can't stop background items in this chat."
  },
  "assistant.conversation.backgroundTaskUnavailable": {
    status: 409,
    code: "vibe64_background_item_chat_unavailable",
    message: "This chat isn't open on this server, so its background items can't be stopped here. Use Stop to end the whole turn."
  },
  // The chat closed while the stop was asked for (its engine stopped, or the chat was archived).
  "assistant.conversation.handleClosed": {
    status: 409,
    code: "vibe64_background_item_chat_closed",
    message: "This chat closed before its background item could be stopped."
  },
  "assistant.conversation.backgroundTaskUnsupported": {
    status: 400,
    code: "vibe64_background_item_unsupported",
    message: "This AI can't stop a single background item. Use Stop to end the whole turn."
  },
  "assistant.claude.backgroundTaskNotRunning": NOT_RUNNING,
  "assistant.codex.backgroundTaskNotRunning": NOT_RUNNING,
  "assistant.claude.backgroundTaskControlUnavailable": {
    status: 409,
    code: "vibe64_background_item_control_unavailable",
    message: "Claude can't be reached to stop this item right now. Try again, or use Stop to end the whole turn."
  }
});

const UNCONFIRMED = "The AI didn't confirm that it stopped this item, so it may still be running. Try again, or use Stop to end the whole turn.";

function refusal(error) {
  return REFUSALS[error?.messageCode] || REFUSALS[error?.code] || null;
}

/**
 * A person's stop of one background item (a command or agent the engine runs beside the turn) in the session's Main
 * chat: the turn keeps running. JSKIT authorizes it as a Stop ("cancel") before anything else and asks the engine;
 * each refusal answers in plain words. A stop the engine did not confirm answers `ok: false` with why.
 * @param {object} options
 * @param {ConversationRuntime} options.conversationRuntime
 * @param {{ id: string }} options.provider the session's Main engine
 * @param {{ sessionId: string }} options.context the call's trusted context
 * @param {{ itemId?: string }} options.input
 */
async function stopMainBackgroundItem({ conversationRuntime, provider, context, input }) {
  const namespace = MAIN_NAMESPACES[provider.id];
  try {
    const result = await conversationRuntime.stopPersistentConversationBackgroundTask({
      conversationId: context.sessionId,
      ...(namespace ? { namespace: namespace(context.sessionId) } : {}),
      taskId: String(input?.itemId ?? "").trim(),
      context
    });
    if (result?.ok === false) {
      return { ok: false, stopped: false, code: "vibe64_background_item_stop_unconfirmed", error: UNCONFIRMED };
    }
    return { ok: true, stopped: result?.stopped === true };
  } catch (error) {
    const known = refusal(error);
    if (!known) throw error;
    throw new AppError(known.status, known.message, { code: known.code });
  }
}

/**
 * Stops the background items still running in a turn no open request owns any more, which a new message ends
 * (orphanTurn in assistantRoutingAdmission.js). Such a turn is done, but an engine keeps a turn open while any of its
 * background tasks runs, so one it left behind (21 Dec 2026, a project's background `sleep 1700` wait timer; 23 Dec
 * 2026, a re-armed Monitor) held the turn open and the next messages were folded into it. An item already stopping is
 * left to finish stopping. Each label is the item's own (backgroundItems.js).
 * @param {{ stopBackgroundTask: (sessionId: string, input: { itemId: string }, options: object) => Promise<{ ok?: boolean }> }} agent
 * @param {string} sessionId
 * @param {{ backgroundItems?: Array<{ id: string, label: string, status: string }> } | null | undefined} turn
 * @param {object} context the call's trusted context
 * @returns {Promise<{ stopped: string[], unstopped: string[] }>}
 */
async function stopFinishedTurnBackground(agent, sessionId, turn, context) {
  const stopped = [];
  const unstopped = [];
  for (const item of turn?.backgroundItems || []) {
    if (item.status !== "running") continue;
    const label = item.label || item.id;
    const answer = await agent.stopBackgroundTask(sessionId, { itemId: item.id }, context).catch(() => ({ ok: false }));
    (answer?.ok === false ? unstopped : stopped).push(label);
  }
  return { stopped, unstopped };
}

export { stopFinishedTurnBackground, stopMainBackgroundItem };
