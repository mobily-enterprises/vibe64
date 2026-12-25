import { CONVERSATION_SIZE_BLOCK_BYTES, CONVERSATION_SIZE_STOPPED } from "@local/vibe64-terminals/shared/conversationZap";
import { continuedConversation, measureNothing } from "./conversationSize.js";

// A working turn's conversation is measured this often, and again whenever its turn changes (a helper agent starts or
// ends), but at most once per CHANGE_CHECK_MS: one long turn with many helpers grew a conversation to 25 GB (17 Dec
// 2026), while the size limit was checked only before each message.
const CONVERSATION_SIZE_WATCH_MS = 60_000;
const CHANGE_CHECK_MS = 10_000;
// Stop rounds for background items: a stopped item's agent may have started another before it stopped.
const BACKGROUND_STOP_ROUNDS = 3;
// The chat's note, once for the conversation, while a stop at 2 GB has not gone through: the turn still works and writes.
const CONVERSATION_SIZE_STOP_FAILED = "This AI conversation reached 2 GB, but Vibe64 could not stop its turn yet. " +
  "It tries again within a minute; you can also press **Stop**.";

/**
 * Watches each session's working turn: once its AI conversation reaches 2 GB, the turn stops, with every background
 * item it runs (helper agents, commands), so nothing writes to the conversation any more; the goal pauses, as at any
 * Stop. The chat says why, and the next message waits for Zap context (conversationSize.js).
 * @param {object} dependencies
 * @param {import("./types.js").ConversationSizeMeasure} dependencies.measure the host's, or measureNothing
 * @param {{ runInProjectContext: Function, createRuntimeWithoutSource: Function }} dependencies.project
 * @param {{ interruptAgentTurn: Function, agentSessionState: Function, stopAgentBackgroundItem: Function }} dependencies.terminals
 * @param {import("@local/vibe64-core/server/types").PublishSessionChanged} dependencies.publishSessionChanged
 * @param {{ warn: Function }} dependencies.logger
 * @param {() => number} [dependencies.now]
 * @param {number} [dependencies.intervalMs]
 * @param {{ setInterval: typeof setInterval, clearInterval: typeof clearInterval }} [dependencies.timers]
 */
function createConversationSizeWatch({
  measure, project, terminals, publishSessionChanged, logger, now = Date.now, intervalMs = CONVERSATION_SIZE_WATCH_MS,
  // The watch never keeps the server running by itself.
  timers = { setInterval: (callback, ms) => setInterval(callback, ms).unref(), clearInterval }
}) {
  /** Each watched turn's session, by project and session: { timer, checkedAt, checking, stopping, stopped }. */
  const watched = new Map();

  async function stop(runtime, sessionId, conversation) {
    const options = { runtime };
    for (let round = 0; round < BACKGROUND_STOP_ROUNDS; round += 1) {
      const items = (await terminals.agentSessionState(sessionId, options))?.turn?.backgroundItems || [];
      if (!items.length) break;
      for (const item of items) await terminals.stopAgentBackgroundItem(sessionId, { itemId: item.id }, options);
    }
    await terminals.interruptAgentTurn(sessionId, { reason: "conversation-size" }, options);
    const turn = await runtime.store.writeConversationSystemMessage(sessionId, {
      messageId: `conversation-size-stopped-${conversation.engineId}-${conversation.conversationId}`,
      text: CONVERSATION_SIZE_STOPPED
    });
    await publishSessionChanged(sessionId, {
      reason: "conversation-size",
      ...(turn ? { payload: { conversationLogPatch: { type: "upsert-turn", turn } } } : {})
    });
  }

  /** Tells the chat, once per conversation, that the stop at 2 GB did not go through and is tried again. */
  async function noteStopFailed(runtime, sessionId, conversation) {
    const turn = await runtime.store.writeConversationSystemMessage(sessionId, {
      messageId: `conversation-size-stop-failed-${conversation.engineId}-${conversation.conversationId}`,
      text: CONVERSATION_SIZE_STOP_FAILED
    });
    if (!turn) return;
    await publishSessionChanged(sessionId, {
      reason: "conversation-size",
      payload: { conversationLogPatch: { type: "upsert-turn", turn } }
    });
  }

  /** Measures the turn's conversation now, and stops the turn at 2 GB. */
  async function check(watch, projectSlug, sessionId) {
    await project.runInProjectContext(projectSlug, async () => {
      const runtime = await project.createRuntimeWithoutSource();
      const conversation = continuedConversation(await runtime.store.readSession(sessionId));
      if (!conversation || !(await measure(conversation, { fresh: true }) >= CONVERSATION_SIZE_BLOCK_BYTES)) return;
      // While the stop runs, the minute's check waits for this check (run), and a turn change gets no check: the stop's
      // own item stops and interrupt publish turn changes and wait for their answer, so this check would wait on itself.
      // A stop that fails leaves the watch on, so the next check tries again.
      watch.stopping = true;
      try {
        await stop(runtime, sessionId, conversation);
      } catch (error) {
        // The chat says so while the stop is tried again; a failed note never hides why the stop failed.
        await noteStopFailed(runtime, sessionId, conversation).catch(() => null);
        throw error;
      } finally {
        watch.stopping = false;
      }
      // Stopped once: the stop's own changes to the turn are not measured again; its turn's end ends the watch.
      watch.stopped = true;
      timers.clearInterval(watch.timer);
    });
  }

  function run(watch, projectSlug, sessionId) {
    if (watch.checking) return watch.checking;
    watch.checkedAt = now();
    watch.checking = check(watch, projectSlug, sessionId).catch((error) => {
      logger.warn(
        { projectSlug, sessionId, code: error?.code, error: error?.message },
        "A working turn's AI conversation size could not be checked; the next check tries again."
      );
    }).finally(() => {
      watch.checking = null;
    });
    return watch.checking;
  }

  /**
   * A session's turn started, or changed while it works: the first starts its watch, and a change is measured at once
   * unless the last check was within CHANGE_CHECK_MS.
   * @param {{ projectSlug: string, sessionId: string }} turn
   */
  function turnActive({ projectSlug, sessionId }) {
    if (measure === measureNothing || !projectSlug || !sessionId) return null;
    const key = JSON.stringify([projectSlug, sessionId]);
    let watch = watched.get(key);
    if (!watch) {
      watch = { checkedAt: -Infinity, checking: null, timer: null, stopping: false, stopped: false };
      watch.timer = timers.setInterval(() => run(watch, projectSlug, sessionId), intervalMs);
      watched.set(key, watch);
    }
    if (watch.stopped || watch.stopping) return null;
    return now() - watch.checkedAt >= CHANGE_CHECK_MS ? run(watch, projectSlug, sessionId) : watch.checking;
  }

  /** @param {{ projectSlug: string, sessionId: string }} turn its session's turn ended: its watch ends */
  function turnIdle({ projectSlug, sessionId }) {
    const key = JSON.stringify([projectSlug, sessionId]);
    const watch = watched.get(key);
    if (watch) timers.clearInterval(watch.timer);
    watched.delete(key);
  }

  function close() {
    for (const watch of watched.values()) timers.clearInterval(watch.timer);
    watched.clear();
  }

  return Object.freeze({
    close,
    turnActive,
    turnIdle
  });
}

export { CONVERSATION_SIZE_WATCH_MS, createConversationSizeWatch };
