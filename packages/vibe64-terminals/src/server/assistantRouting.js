import { listGenesisPasses } from "@local/vibe64-genesis/server";
import { createAssistantRoutingState } from "./assistantRoutingState.js";
import { createAssistantRoutingRecords } from "./assistantRoutingRecords.js";
import { createAssistantRoutingDecisions } from "./assistantRoutingDecisions.js";
import { createAssistantRoutingDelivery } from "./assistantRoutingDelivery.js";
import { withRoutingTimeline } from "./assistantRoutingTimeline.js";
import { createAssistantRoutingCancellation } from "./assistantRoutingCancellation.js";
import { createAssistantRoutingAdmission } from "./assistantRoutingAdmission.js";
import { createAssistantRoutingPlanFinish } from "./assistantRoutingPlanFinish.js";
import { createAssistantRoutingOutcomes } from "./assistantRoutingOutcomes.js";
import { createAssistantRoutingResumedTurns } from "./assistantRoutingResumedTurns.js";
import { createAssistantRoutingPlanQueue, pauseQueueForPlan } from "./assistantRoutingPlanQueue.js";
import { NO_TURN_SHELL_RUNS } from "./wholeSuiteRuns.js";
import { NO_CHECK_RUNNER } from "./planItemChecks.js";
import { createAssistantRoutingGoals } from "./assistantRoutingGoals.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { NO_WRITES_WHILE_ASSISTANT_WORKS } from "./writesWhileAssistantWorks.js";
import { NO_SERVER_RUN } from "./turnInterruptions.js";
import { compactionOutcomeInstructions, read, worksInParallel } from "./assistantRoutingRequests.js";
import { withSteerReplyRequest } from "./steerReplies.js";
import { stopFinishedTurnBackground } from "./backgroundItemStop.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * Main routing reports send timing and follows a completed plan (automatic
 * save); a sibling chat's routing does neither.
 */
function followNoCompletedPlan() {
  return "";
}

/** Without a host that records passes, an ended Master pass records nothing. */
async function finishNoMasterPass() {
  return null;
}

/**
 * A sibling chat's routing declares no pass finished when it archives its completed plan: passes run in Main chat,
 * whose routing does (finishPlanPass).
 */
async function finishNoPlanPass() {
  return null;
}

/**
 * A sibling chat's routing chooses no AI for its session: only Main chat's first message does (resolveSessionStart).
 */
async function chooseNoSessionStart() {
  return null;
}

/**
 * The ordinary conversation owns delivery and history. This record only holds
 * the one request being prepared, its working plan snapshot and follow-up.
 * Cancel also needs the chat's context without the agent-write lock (open), the
 * interrupt Stop uses (interrupt), and the native attempt's discard, which runs
 * under that lock (discardPending).
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {string} dependencies.systemRoot
 * @param {boolean} [dependencies.allowAuto]
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, input: object, context: object) => Promise<object>} dependencies.dispatch
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, selection: object, context: object) => Promise<unknown>} dependencies.prepareSelection
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {typeof import("./assistantChangeover.js").discardAssistantChangeoverMessage} dependencies.discardPending
 * @param {import("./types.js").WritesWhileAssistantWorks} [dependencies.writesWhileAssistantWorks] The Saves and
 *   Updates holding the agent-write lock while the AI works, which Stop and steers never wait for.
 * @param {(timing: object) => void} [dependencies.onTiming]
 * @param {(sessionId: string, details: object) => unknown} [dependencies.onPlanCompleted]
 * @param {(context: object, archivedPlan: object) => Promise<object | null>} [dependencies.finishPlanPass] Declares
 *   finished the pass a completed plan ran, once Vibe64 archives it (serviceSessionWork.js's finishArchivedPlan).
 * @param {(context: object, masterPass: { messageId: string, request: string }) => Promise<object | null>} [dependencies.finishMasterPass]
 *   Records in its passes what an ended Master pass request did (serviceSessionWork.js's finishEndedMasterPass).
 * @param {(input: object, options: { session: object, vibe64User: object | null }) => Promise<{ assistantSelection: object } | null>} [dependencies.resolveSessionStart]
 *   The sessions owner's choice of a new session's AI, which the first message of a session with none records.
 * @param {typeof listGenesisPasses} [dependencies.listPasses] The passes Genesis offers for a
 *   project, which an explicit pass must be one of.
 * @param {import("./types.js").ServerRun} [dependencies.serverRun] This editor process's run, which each delivered
 *   request names, so a later run can tell a turn an earlier one left behind and how that run ended.
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] the host's check runner, which runs a plan's
 *   Verification; none: an AI turn runs it
 * @param {{ start: Function, wholeSuiteRuns: Function }} [dependencies.turnShellRuns] what a turn ran in the shell
 *   (wholeSuiteRuns.js): where its transcripts ended as it started, and the whole-suite runs since
 * @param {import("./assistantRoutingPlanQueue.js").NoteSender} [dependencies.noteQueuedPlanSender] the line in the chat
 *   of the session a plan was queued from, when it starts, completes, pauses or is removed here (projectPlanQueue.js's
 *   noteQueuedPlanToSender; a hand archive's note is serviceAgentConversations.js's); none: a routing whose plans no
 *   other session queues
 */
function createAssistantRouting({
  systemRoot,
  allowAuto = true,
  agent,
  exclusive,
  dispatch,
  publish,
  prepareSelection,
  open,
  interrupt,
  discardPending,
  logger,
  writesWhileAssistantWorks = NO_WRITES_WHILE_ASSISTANT_WORKS,
  onTiming = doNothing,
  onPlanCompleted = followNoCompletedPlan,
  finishPlanPass = finishNoPlanPass,
  finishMasterPass = finishNoMasterPass,
  resolveSessionStart = chooseNoSessionStart,
  listPasses = listGenesisPasses,
  serverRun = NO_SERVER_RUN,
  turnShellRuns = NO_TURN_SHELL_RUNS,
  checkRunner = NO_CHECK_RUNNER,
  noteQueuedPlanSender = doNothing
}) {
  const routingState = createAssistantRoutingState({ systemRoot, allowAuto });
  // Every request this chat sends goes out here, the person's and Vibe64's alike (a workflow's or plan's step, a pass,
  // the plan's Review and Deslop), so the chat's Work in parallel choice is read here, once, as each one is sent: the
  // engine ends a new turn's prompt with its line (withParallelWork). A person's steer gains its reply line here too, the
  // same for every engine (withSteerReplyRequest).
  const dispatchRequest = (sessionId, input, context) =>
    dispatch(sessionId, { ...withSteerReplyRequest(input), workInParallel: worksInParallel(context.session.metadata) }, context);
  /**
   * The lock for what a turn leaves behind (its reported outcome, its after-turn review): a Save or Update holds the
   * lock for its whole run, so rather than give up after the usual wait while one holds it, this queues again.
   */
  async function exclusiveAfterWrites(sessionId, options, operation) {
    for (;;) {
      const writing = writesWhileAssistantWorks.holds(sessionId);
      const started = writesWhileAssistantWorks.started(sessionId);
      try {
        return await exclusive(sessionId, options, operation);
      } catch (error) {
        const writeBlocked = writing || writesWhileAssistantWorks.started(sessionId) !== started;
        if (error?.code !== "vibe64_agent_write_mode_busy" || !writeBlocked) throw error;
      }
    }
  }
  const records = createAssistantRoutingRecords({
    routingState,
    agent,
    publish,
    listPasses,
    // An ended Master pass's request has what it did recorded in its passes (planFinish, made below).
    onMasterPassEnded: (context, state) => planFinish.masterPassEnded(context, state)
  });
  const decisions = createAssistantRoutingDecisions({
    records,
    agent,
    exclusive
  });
  // Each delivery that fails is recorded on the session's timeline, as it was thrown.
  const delivery = withRoutingTimeline(createAssistantRoutingDelivery({
    routingState,
    records,
    decisions,
    serverRun,
    agent,
    dispatch: dispatchRequest,
    prepareSelection,
    interrupt,
    logger,
    turnShellRuns
  }));
  // The person's Stop or Pause of a plan pauses the plan queue after it, naming who did it, and tells the session the
  // plan was queued from, if another (assistantRoutingPlanQueue.js). A queue that can't be paused (its folder can't be
  // written) is logged: the Stop or Pause goes on.
  const pausePlanQueue = (context, doing) => pauseQueueForPlan(context, doing, publish, noteQueuedPlanSender).catch((error) => {
    logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The plan queue could not be paused after the plan.");
  });
  const cancellation = createAssistantRoutingCancellation({
    pausePlanQueue,
    routingState,
    records,
    decisions,
    delivery,
    agent,
    exclusive,
    open,
    interrupt,
    discardPending,
    writesWhileAssistantWorks,
    logger
  });
  // How a plan finishes, one owner for a turn's end and the person's Continue alike; the plan queue, made below, starts
  // the next queued plan once it is saved.
  const planFinish = createAssistantRoutingPlanFinish({
    records,
    publish,
    onPlanCompleted,
    finishPlanPass,
    finishMasterPass,
    logger,
    startQueuedPlan: (sessionId, context) => planQueue.startAfterFinish(sessionId, context),
    noteSender: noteQueuedPlanSender
  });
  const admission = createAssistantRoutingAdmission({
    routingState,
    records,
    decisions,
    delivery,
    cancellation,
    agent,
    exclusive,
    open,
    dispatch: dispatchRequest,
    interrupt,
    writesWhileAssistantWorks,
    listPasses,
    onTiming,
    resolveSessionStart,
    logger,
    // The outcomes, made next, own the plan's final check, which the person's Resume starts at a plan paused before it.
    planChecker: {
      begin: (...args) => outcomes.beginPlanCheck(...args),
      start: (...args) => outcomes.startPlanCheck(...args)
    },
    serverRun,
    pausePlanQueue
  });
  const outcomes = createAssistantRoutingOutcomes({
    routingState,
    records,
    decisions,
    delivery,
    admission,
    agent,
    exclusive,
    exclusiveAfterWrites,
    planFinish,
    serverRun,
    logger,
    turnShellRuns,
    checkRunner,
    continueQueuedStart: (...args) => planQueue.continueQueuedStart(...args)
  });
  // A turn its engine starts again by itself after its request ended is that request's again.
  const resumedTurns = createAssistantRoutingResumedTurns({ exclusiveAtTurnEnd: outcomes.exclusiveAtTurnEnd, records, serverRun, logger });
  // The session's plan queue at work: the next queued plan starts by itself (assistantRoutingPlanQueue.js).
  const planQueue = createAssistantRoutingPlanQueue({
    routingState,
    records,
    decisions,
    delivery,
    agent,
    publish,
    exclusiveAfterWrites,
    exclusiveAtTurnEnd: outcomes.exclusiveAtTurnEnd,
    refusedStep: (...args) => outcomes.refusedStep(...args),
    noteSender: noteQueuedPlanSender
  });
  const goals = createAssistantRoutingGoals({
    records,
    decisions,
    agent,
    prepareSelection
  });

  /**
   * The text an engine steers back into this chat's running turn after compacting it (compactionOutcomeInstructions),
   * read through this routing's own open: Main's session, or a temporary chat's own record (options.conversationId).
   */
  async function afterCompaction(sessionId, options = {}) {
    const context = await open(sessionId, options);
    return compactionOutcomeInstructions(await read(context.runtime.store, sessionId), context.session.metadata);
  }

  /**
   * What a turn that hands its request on (plan handoff, plan act) leaves running is stopped: the handoff is acted on once
   * the turn ends, and an engine keeps a turn open while any background task it started runs (21 Dec 2026,
   * a project's background `sleep 1700` held Junior's handoff to Senior, and every later message was folded into that turn).
   * The answer carries what was stopped, and what wasn't, for the turn to stop itself (backgroundItemStop.js). A reported
   * outcome stops nothing: a turn may report while helpers it means to keep still run.
   */
  function handingOn(record) {
    return async (sessionId, input, options) => {
      const answer = await record(sessionId, input, options);
      const context = await open(sessionId, options);
      const native = await agent.sessionState(sessionId, context);
      return { ...answer, ...await stopFinishedTurnBackground(agent, sessionId, native?.turn, context) };
    };
  }

  /**
   * What follows a Main turn's report: its start again takes back the request it ended (resumedTurns), and its end is
   * decided (outcomes.afterTurn).
   */
  async function afterTurn(sessionId, change, options) {
    if (change?.payload?.agentRun?.active === true) return resumedTurns.noteTurnChange(sessionId, change);
    await resumedTurns.noteTurnChange(sessionId, change);
    return outcomes.afterTurn(sessionId, change, options);
  }

  /** Shows a Master pass's new live page in the session's chat (planFinish's masterPassPageShown). */
  async function noteMasterPassPage(sessionId, page) {
    return planFinish.masterPassPageShown(await open(sessionId), page);
  }

  return Object.freeze({
    afterCompaction,
    noteMasterPassPage,
    send: admission.send,
    cancel: cancellation.cancel,
    stop: cancellation.stop,
    cancelMessage: cancellation.cancelMessage,
    isCancelled: cancellation.isCancelled,
    inspectDelivery: cancellation.inspectDelivery,
    recordOutcome: outcomes.recordOutcome,
    handPlanToSenior: handingOn(outcomes.handPlanToSenior),
    handActionOn: handingOn(outcomes.handActionOn),
    startPlan: outcomes.startPlan,
    afterTurn,
    noteTurnChange: resumedTurns.noteTurnChange,
    prepareGoal: goals.prepareGoal,
    applyGoalSelection: goals.applyGoalSelection,
    reconcile: outcomes.reconcile,
    stopUnrecovered: outcomes.stopUnrecovered,
    planEnded: planFinish.planEnded,
    startQueuedPlan: planQueue.startQueuedPlan,
    resumeQueue: planQueue.resumeQueue,
    removeQueued: planQueue.removeQueued,
    queuePlan: planQueue.queuePlan,
    queueingTurn: planQueue.queueingTurn,
    queueFrom: planQueue.queueFrom,
    retryMasterPassRecord: planFinish.retryMasterPassRecord,
    close: admission.close
  });
}

export {
  assistantRoutingRequestForMessage,
  assistantCancelledMessageIds,
  prepareCopiedAssistantRouting
} from "./assistantRoutingRequests.js";
export {
  createAssistantRouting
};
