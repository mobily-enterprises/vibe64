import { setTimeout as delay } from "node:timers/promises";
import { nativeConversationBindings } from "@local/vibe64-terminals/server/nativeConversationBindings";
import {
  CONVERSATION_SIZE_BLOCK,
  CONVERSATION_SIZE_BLOCK_BYTES,
  CONVERSATION_SIZE_WARNING_BYTES,
  conversationSizeWarning
} from "@local/vibe64-terminals/shared/conversationZap";

/** @typedef {import("./types.js").ConversationSizeMeasure} ConversationSizeMeasure */

// A composed host measures a session's current AI conversation (its native history) through this token; without one
// nothing is measured and no message waits.
const SESSION_CONVERSATION_SIZE_TOKEN = "vibe64.sessions.conversation-size";
// How often a waiting message checks whether Zap context has started a fresh conversation.
const CONVERSATION_FULL_CHECK_MS = 2_000;

/**
 * Measures nothing, so no message waits: Sessions without a host's measure.
 * @type {ConversationSizeMeasure}
 */
async function measureNothing() {
  return null;
}

/** @param {unknown} measure */
function assertConversationSizeMeasure(measure) {
  if (measure && typeof measure !== "function") {
    throw new TypeError("A session's conversation size measure must be a function or null.");
  }
}

/**
 * The native conversation the session's next message continues, or null when it starts a fresh one: none was started
 * yet, or Zap context (or another replacement) is ready for the next message.
 * @param {{ metadata?: Record<string, string> }} session
 */
function continuedConversation(session) {
  const metadata = session.metadata || {};
  if (JSON.parse(metadata.assistant_changeover || "null")?.replacement?.status === "ready") return null;
  const engineId = metadata.agent_identity_provider;
  const conversationId = metadata.agent_identity_conversation_id;
  if (!engineId || !conversationId) return null;
  return nativeConversationBindings(session).find((binding) => !binding.retired &&
    binding.engineId === engineId && binding.conversationId === conversationId) || null;
}

/**
 * The fixed limits on a session's AI conversation, applied to each message before it reaches the assistant: past
 * 1 GB the chat warns once, and at 2 GB the message waits, saying why in the chat, until Zap context starts a fresh
 * conversation, and is then sent. The host's measure answers from its own cached measurement, never reading the
 * conversation's files on the message's way; an unmeasured conversation (null) never waits.
 * @param {object} dependencies
 * @param {ConversationSizeMeasure} dependencies.measure the host's, or measureNothing
 * @param {import("@local/vibe64-core/server/types").PublishSessionChanged} dependencies.publishSessionChanged
 * @param {number} [dependencies.checkMs]
 */
function createConversationSizeGate({ measure, publishSessionChanged, checkMs = CONVERSATION_FULL_CHECK_MS }) {
  /** Writes one chat notice per conversation and limit; a repeat writes nothing. */
  async function notice(runtime, sessionId, messageId, text) {
    const turn = await runtime.store.writeConversationSystemMessage(sessionId, { messageId, text });
    if (turn) {
      await publishSessionChanged(sessionId, {
        reason: "conversation-size",
        payload: { conversationLogPatch: { type: "upsert-turn", turn } }
      });
    }
  }

  /**
   * Lets the message on, after any warning, or holds it at 2 GB until the conversation it would continue changes.
   * @param {string} sessionId
   * @param {{ store: object }} runtime
   * @param {{ stage: (name: string) => void, signal: AbortSignal | null, refusal: () => Error }} controls
   *   `refusal`: the error a shutdown ends the wait with, the message unsent
   */
  async function admit(sessionId, runtime, { stage, signal, refusal }) {
    if (measure === measureNothing) return;
    const conversation = continuedConversation(await runtime.store.readSession(sessionId));
    if (!conversation) return;
    const bytes = await measure(conversation);
    if (!(bytes >= CONVERSATION_SIZE_WARNING_BYTES)) return;
    const key = `${conversation.engineId}-${conversation.conversationId}`;
    if (bytes < CONVERSATION_SIZE_BLOCK_BYTES) {
      await notice(runtime, sessionId, `conversation-size-warning-${key}`, conversationSizeWarning(bytes));
      return;
    }
    await notice(runtime, sessionId, `conversation-size-block-${key}`, CONVERSATION_SIZE_BLOCK);
    stage("conversation-full");
    for (;;) {
      try {
        await delay(checkMs, undefined, { signal: signal || undefined });
      } catch {
        throw refusal();
      }
      const current = continuedConversation(await runtime.store.readSession(sessionId));
      if (current?.engineId !== conversation.engineId || current.conversationId !== conversation.conversationId) return;
      if (!(await measure(current) >= CONVERSATION_SIZE_BLOCK_BYTES)) return;
    }
  }

  return Object.freeze({ admit });
}

export {
  CONVERSATION_FULL_CHECK_MS,
  SESSION_CONVERSATION_SIZE_TOKEN,
  assertConversationSizeMeasure,
  continuedConversation,
  createConversationSizeGate,
  measureNothing
};
