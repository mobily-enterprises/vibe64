import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { NO_SERVER_RUN, interruptionNotice } from "./turnInterruptions.js";
import { createTemporaryConversationRecords } from "./temporaryConversationRecords.js";
import { createTemporaryConversationTurns } from "./temporaryConversationTurns.js";
import { createTemporaryConversationLifecycle } from "./temporaryConversationLifecycle.js";
import { createTemporaryConversationInteraction } from "./temporaryConversationInteraction.js";

/** @typedef {import("./types.js").PublishNativeConversation} PublishNativeConversation */
/** @typedef {import("./types.js").PrepareAssistantSelection} PrepareAssistantSelection */
/** @typedef {import("./types.js").PrepareAgentSkills} PrepareAgentSkills */
/** @typedef {import("./types.js").RunMainAgentWrite} RunMainAgentWrite */
/** @typedef {import("./types.js").ReadSessionContext} ReadSessionContext */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").ConversationRuntime} ConversationRuntime */
/** @typedef {import("./types.js").SessionAttachments} SessionAttachments */
/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * A session's temporary chats. Session storage owns discovery and the
 * transcript, existing provider adapters own native turns, and only Close
 * removes a user-facing temporary chat; an interrupted Close finishes after
 * its engine's next turn in the session, or before the session is archived or
 * renewed. The parts are built
 * once, in dependency order, and the result names each of their functions.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {SessionAgentManager} dependencies.sessionAgent
 * @param {ConversationRuntime} dependencies.conversationRuntime
 * @param {ActionCatalogue} dependencies.actions
 * @param {SessionAttachments} dependencies.attachments
 * @param {RunMainAgentWrite} dependencies.runAgentWrite
 * @param {number} dependencies.routingWaitMs
 * @param {ReadSessionContext} dependencies.readSessionContext
 * @param {PrepareAgentSkills} dependencies.prepareAgentSkills
 * @param {string} dependencies.systemRoot
 * @param {import("./types.js").ServerRun} [dependencies.serverRun] This editor process's run, against which a
 *   temporary chat's turn an earlier run sent is told apart.
 * @param {PrepareAssistantSelection} dependencies.prepareSelection
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {PublishNativeConversation} dependencies.publishConversation
 * @param {ConversationTurnPublishers} dependencies.conversationTurns
 * @param {number} [dependencies.temporarySaveDelayMs]
 * @param {number} [dependencies.temporaryCompletionAttempts]
 * @param {number} [dependencies.temporaryCompletionRetryMs]
 * @param {{ schedule: Function }} [dependencies.limitResume] the host's timer that resumes a chat's turn its usage
 *   limit cut once the limit resets (serviceTurnLimitResume.js)
 */
function createSessionConversations({
  sessionAgent,
  conversationRuntime,
  actions,
  attachments,
  runAgentWrite,
  routingWaitMs,
  readSessionContext,
  prepareAgentSkills,
  systemRoot,
  serverRun,
  prepareSelection,
  publishSessionChanged,
  publishConversation,
  conversationTurns,
  logger,
  temporarySaveDelayMs = 1_000,
  temporaryCompletionAttempts = 6,
  temporaryCompletionRetryMs = 500,
  limitResume
}) {
  const chatRecords = createTemporaryConversationRecords({ sessionAgent, publishConversation });
  const chatTurns = createTemporaryConversationTurns({
    chatRecords,
    sessionAgent,
    conversationRuntime,
    attachments,
    runAgentWrite,
    routingWaitMs,
    readSessionContext,
    prepareAgentSkills,
    systemRoot,
    serverRun,
    prepareSelection,
    publishSessionChanged,
    temporarySaveDelayMs,
    logger,
    conversationTurns,
    limitResume
  });
  const chatLifecycle = createTemporaryConversationLifecycle({
    chatRecords,
    chatTurns,
    conversationRuntime,
    sessionAgent,
    readSessionContext,
    publishSessionChanged,
    temporaryCompletionAttempts,
    temporaryCompletionRetryMs,
    routing: chatTurns.routing,
    conversationTurns,
    logger
  });
  const chatInteraction = createTemporaryConversationInteraction({
    chatRecords,
    chatTurns,
    chatLifecycle,
    sessionAgent,
    conversationRuntime,
    actions,
    attachments,
    readSessionContext,
    publishSessionChanged,
    routing: chatTurns.routing,
    conversationTurns
  });

  const run = serverRun ?? NO_SERVER_RUN;

  /**
   * A temporary chat's red interruption entry (an AI task's, whose runner decides its resume), written once (its
   * message id) and shown to its open views; a crash's turn is counted into its record.
   * @param {string} sessionId
   * @param {{ conversationId: string, interruption: object, outcome: string }} input
   */
  async function writeTurnInterruptionNotice(sessionId, { conversationId, interruption, outcome }) {
    const { runtime } = await readSessionContext(sessionId);
    const notice = interruptionNotice(interruption, outcome);
    const turn = await runtime.store.writeConversationSystemMessage({ sessionId, conversationId }, notice);
    if (!turn) return;
    await publishSessionChanged(sessionId, {
      reason: "assistant-routing-changed",
      payload: { conversationId, conversationLogPatch: { type: "upsert-turn", turn } }
    });
    if (interruption.crashId) await run.countCrashTurn(interruption.crashId, outcome === "resumed");
    logOperationalEvent(logger, "warn", {
      component: "vibe64.turn_resume",
      event: `vibe64.turn_resume.${outcome === "resumed" ? "resumed" : "stopped_by_loop_rule"}`,
      sessionId,
      conversationId,
      aiTask: true,
      cause: interruption.cause,
      interruptedAt: interruption.at
    }, `An interrupted AI task: ${outcome}.`);
  }

  /**
   * What a temporary chat's engine steers back into its running turn after compacting it, read from the chat's own
   * routing record (options.conversationId).
   */
  function afterCompaction(sessionId, options) {
    return chatTurns.routing.afterCompaction(sessionId, options);
  }

  /**
   * Resumes a temporary chat's turn its AI account's usage limit cut, once, when its AI account changed or the limit
   * reset (assistantRoutingInterruptions.js resumeAfterLimit; serviceTurnLimitResume.js calls it).
   * @param {string} sessionId
   * @param {{ conversationId: string }} options
   */
  function resumeLimitedTemporaryTurn(sessionId, options) {
    return chatTurns.routing.resumeAfterLimit(sessionId, options);
  }

  /** How the server before this one ended, for an AI task it left working (vibe64-ai-tasks' runner). */
  function previousServerEnd() {
    return run.previousEnd();
  }

  return Object.freeze({
    close: chatTurns.close,
    previousServerEnd,
    writeTurnInterruptionNotice,
    temporaryConversationDataSchema: chatInteraction.temporaryConversationDataSchema,
    temporaryConversationSelectionSchema: chatInteraction.temporaryConversationSelectionSchema,
    conversationBinding: chatInteraction.conversationBinding,
    inspectTemporaryConversationDelivery: chatInteraction.inspectTemporaryConversationDelivery,
    createTemporaryConversation: chatLifecycle.createTemporaryConversation,
    listTemporaryConversations: chatLifecycle.listTemporaryConversations,
    readTemporaryConversation: chatLifecycle.readTemporaryConversation,
    reconcileTemporaryConversation: chatLifecycle.reconcileTemporaryConversation,
    stopUnrecoveredTemporaryTurn: chatLifecycle.stopUnrecoveredTemporaryTurn,
    resumeLimitedTemporaryTurn,
    updateTemporaryConversation: chatInteraction.updateTemporaryConversation,
    startTemporaryConversationTurn: chatInteraction.startTemporaryConversationTurn,
    cancelTemporaryConversationMessage: chatInteraction.cancelTemporaryConversationMessage,
    cancelTemporaryConversationRouting: chatInteraction.cancelTemporaryConversationRouting,
    stopTemporaryConversation: chatLifecycle.stopTemporaryConversation,
    readConversationTurn: chatLifecycle.readConversationTurn,
    deleteTemporaryConversation: chatLifecycle.deleteTemporaryConversation,
    retireTemporaryConversations: chatLifecycle.retireTemporaryConversations,
    finishInterruptedCloses: chatLifecycle.finishInterruptedCloses,
    finishInterruptedClosesBeforeArchive: chatLifecycle.finishInterruptedClosesBeforeArchive,
    afterTemporaryTurn: chatLifecycle.afterTemporaryTurn,
    afterCompaction
  });
}

export {
  prepareCopiedSessionConversation
} from "./temporaryConversationRules.js";
export {
  createSessionConversations
};
