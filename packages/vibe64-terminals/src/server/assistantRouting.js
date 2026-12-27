import { listGenesisPasses } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { createAssistantRoutingState } from "./assistantRoutingState.js";
import { createAssistantRoutingRecords } from "./assistantRoutingRecords.js";
import { createAssistantRoutingDecisions } from "./assistantRoutingDecisions.js";
import { createAssistantRoutingDelivery } from "./assistantRoutingDelivery.js";
import { withRoutingTimeline } from "./assistantRoutingTimeline.js";
import { createAssistantRoutingCancellation } from "./assistantRoutingCancellation.js";
import { createAssistantRoutingAdmission } from "./assistantRoutingAdmission.js";
import { createAssistantRoutingPlanFinish } from "./assistantRoutingPlanFinish.js";
import { createAssistantRoutingOutcomes } from "./assistantRoutingOutcomes.js";
import { createAssistantRoutingInterruptions } from "./assistantRoutingInterruptions.js";
import { createAssistantRoutingPlanQueue, pauseQueueForPlan } from "./assistantRoutingPlanQueue.js";
import { createMasterPassNextPass } from "./masterPassNextPass.js";
import { STALE_TIMING, createPassCheckWake } from "./passCheckWake.js";
import { NO_CONVERSATION_LIMIT, createPassConversationZap } from "./passConversationZap.js";
import { NO_TURN_SHELL_RUNS } from "./wholeSuiteRuns.js";
import { NO_CHECK_RUNNER } from "./planItemChecks.js";
import { createAssistantRoutingGoals } from "./assistantRoutingGoals.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { NO_WRITES_WHILE_ASSISTANT_WORKS } from "./writesWhileAssistantWorks.js";
import { NO_SERVER_RUN } from "./turnInterruptions.js";
import { compactionOutcomeInstructions, read, worksInParallel } from "./assistantRoutingRequests.js";
import { withSteerReplyRequest } from "./steerReplies.js";
import { readHelperConcurrency } from "./sessionGuidanceInput.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";
import { NO_PASS_RUNS, passRunOf } from "./passRequests.js";
import { checkFix } from "./passLedgerCommands.js";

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

/** Without pass-run pages, a pass run's step updates none. */
async function followNoPassRun() {
  return null;
}

// The steps of a pass run Vibe64 writes itself, after which the session's pass-run pages follow it.
const PASS_RUN_WRITES = Object.freeze(["start", "step", "finish", "abandon", "queueAdd", "queueNext"]);

/**
 * Genesis's pass runs (genesisPassRun.js) as routing calls them, in the session's source (26 Dec 2026: passes came out
 * of plans, so no plan change follows a pass any more): after each step Vibe64 writes (PASS_RUN_WRITES) the session's
 * pass-run pages are updated, and a Master pass's first publishes its page, whose link the chat shows once per Master
 * pass (its queue's id). A start (`start`, `queue next`) answers the run it started, which is the Master pass's when it
 * names a queue; its request is the one being admitted (`admitted`, the call's third argument), not saved yet, whose
 * chat shows the link: the saved request is still the one before it (L9, 26 Dec 2026). Any other step follows the
 * saved request's own run. A page that can't follow is logged and never fails the step.
 * @param {{ passRun: object, passRunChanged: Function, logger: { warn: Function },
 *   pageShown: (context: object, page: object, admitted: object | null) => Promise<void> }} dependencies
 */
function followedPassRuns({ passRun, passRunChanged, logger, pageShown }) {
  async function follow(context, answer, admitted) {
    const sessionId = context.session.sessionId;
    try {
      const state = admitted || await read(context.runtime.store, sessionId);
      const run = passRunOf(state);
      const queueId = answer?.run?.pass ? answer.run.queueId : run?.master && run.queueId;
      // Only a run of a Master pass's queue publishes its page: a request admitted as a typed Master pass names that task
      // before its queue starts, and is no Master pass's page yet.
      const request = queueId ? { ...state, task: MASTER_PASS_TASK, messageId: queueId }
        : state?.task === MASTER_PASS_TASK ? { ...state, task: undefined } : state;
      const page = await passRunChanged({ sessionId, sourceRoot: sessionSourcePath(context.session), request });
      if (page) await pageShown(context, page, admitted || null);
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass-run pages could not follow the pass's step.");
    }
  }
  // Genesis runs in the session's source, which a routing context names only through its session.
  const inSource = (context) => (context.sourceRoot ? context : { ...context, sourceRoot: sessionSourcePath(context.session) });
  const calls = Object.entries(passRun).map(([name, call]) => [name, name === "stateDir" ? call : async (context, input, admitted) => {
    const answer = await call(inSource(context), input);
    if (PASS_RUN_WRITES.includes(name)) await follow(context, answer, admitted);
    return answer;
  }]);
  return Object.freeze(Object.fromEntries(calls));
}

/**
 * A sibling chat's routing chooses no AI for its session: only Main chat's first message does (resolveSessionStart).
 */
async function chooseNoSessionStart() {
  return null;
}

/**
 * Every request a chat sends goes out here, the person's and Vibe64's alike (a workflow's or plan's step, a pass, the
 * plan's Review and Deslop), so the chat's Work in parallel choice is read here, once, as each one is sent: the engine
 * ends a new turn's prompt with its line (withParallelWork). A person's steer gains its reply line here too, the same for
 * every engine (withSteerReplyRequest).
 * With it on, a request that gets the line (not a steer, which joins a turn that keeps its own, nor a slash command)
 * takes the host's helper limit with it (readHelperConcurrency), for the line's "up to N at once"; a steer never waits
 * on it. Each chat's requests go out in the order they came (dispatchOrder): each takes its place before any wait, and
 * is dispatched once the one before it was.
 * @param {{ dispatch: Function, keyFor: (sessionId: string, context: object) => string,
 *   checkRunner: import("./types.js").CheckRunner }} dependencies keyFor: the chat a request goes to
 */
function createRequestDispatch({ dispatch, keyFor, checkRunner }) {
  const dispatchOrder = new Map();
  return (sessionId, input, context) => {
    const workInParallel = worksInParallel(context.session.metadata);
    const getsLine = workInParallel && input.submissionKind !== "steer" && !String(input.message || "").startsWith("/");
    const key = keyFor(sessionId, context);
    const ready = Promise.all([dispatchOrder.get(key), getsLine ? readHelperConcurrency(checkRunner) : undefined]);
    const placed = ready.then(doNothing);
    dispatchOrder.set(key, placed);
    placed.then(() => {
      if (dispatchOrder.get(key) === placed) dispatchOrder.delete(key);
    });
    return ready.then(([, helpersAtOnce]) => dispatch(sessionId, {
      ...withSteerReplyRequest(input), workInParallel, ...(helpersAtOnce ? { helpersAtOnce } : {})
    }, context));
  };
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
 * @param {object | null} [dependencies.passRun] Genesis's pass runs (genesisPassRun.js), which every pass request
 *   drives: its start, its steps, its final check, its finish and its queue; none (NO_PASS_RUNS): it runs no pass
 * @param {(change: { sessionId: string, sourceRoot: string, request: object }) => Promise<object | null>}
 *   [dependencies.passRunChanged] the session's pass-run pages after a pass run's step (passRunPage.js's
 *   passPlanChanged), answering a Master pass's page when it is new to the chat; none by default
 * @param {{ quietMs?: number, boundMs?: number }} [dependencies.passStaleTiming] how long a pass's stale final check
 *   waits for a quiet tree (passCheckWake.js's STALE_TIMING by default)
 * @param {(context: object, check: { n: number, commit: string }) => Promise<object>} [dependencies.resumeFixCheck] a
 *   pass's fix check an earlier editor left unended, run again from the start (passCheckWake.js): checkFix on this
 *   routing's pass runs and check runner by default
 * @param {{ measure: Function, messageWaiting: Function, zap: Function }} [dependencies.conversationLimit] the
 *   conversation's size as the host measures it, whether a person's message waits at the size gate, and Zap context,
 *   with which a pass's full conversation is zapped and the pass carried on (passConversationZap.js); none: nothing is
 *   measured
 * @param {{ schedule: (sessionId: string, conversationId: string, atMs: number) => void }} [dependencies.limitResume]
 *   the host's timer that resumes a turn its AI account's usage limit cut once the limit resets
 *   (serviceTurnLimitResume.js); none by default
 * @param {() => number} [dependencies.now] the clock a usage limit's reset is read against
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
  resolveSessionStart = chooseNoSessionStart,
  listPasses = listGenesisPasses,
  serverRun = NO_SERVER_RUN,
  turnShellRuns = NO_TURN_SHELL_RUNS,
  checkRunner = NO_CHECK_RUNNER,
  noteQueuedPlanSender = doNothing,
  passRun = NO_PASS_RUNS,
  passRunChanged = followNoPassRun,
  passStaleTiming = STALE_TIMING,
  conversationLimit = NO_CONVERSATION_LIMIT,
  limitResume,
  now = Date.now,
  resumeFixCheck = null
}) {
  const routingState = createAssistantRoutingState({ systemRoot, allowAuto });
  const dispatchRequest = createRequestDispatch({
    dispatch,
    keyFor: (sessionId, context) => records.keyFor(sessionId, context),
    checkRunner
  });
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
    listPasses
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
  // How a plan or a pass finishes, one owner for a turn's end and the person's Continue alike; the plan queue, made
  // below, starts the next queued plan once it is saved, and a pass queue's next pass starts before it.
  // Genesis's pass runs as routing calls them: each step Vibe64 writes updates the session's pass-run pages.
  const passRuns = followedPassRuns({
    passRun, passRunChanged, logger, pageShown: (context, page, admitted) => planFinish.masterPassPageShown(context, page, admitted)
  });
  const planFinish = createAssistantRoutingPlanFinish({
    records,
    publish,
    onPlanCompleted,
    passRun: passRuns,
    logger,
    startQueuedPlan: (sessionId, context) => planQueue.startAfterFinish(sessionId, context),
    startPassQueueNext: (sessionId, finished) => masterPassNext.startAfterFinish(sessionId, finished),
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
      start: (...args) => outcomes.startPlanCheck(...args),
      refusedStep: (...args) => outcomes.refusedStep(...args)
    },
    serverRun,
    pausePlanQueue,
    passRun: passRuns
  });
  // What follows a turn an interruption ended (assistantRoutingInterruptions.js): its red entry, then its resume after an
  // orderly restart, or once a usage limit's AI account changes or its limit resets, or its end with the reason.
  const interruptions = createAssistantRoutingInterruptions({
    records,
    decisions,
    delivery,
    agent,
    exclusiveAfterWrites,
    serverRun,
    logger,
    passRun: passRuns,
    limitResume,
    now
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
    open,
    planFinish,
    serverRun,
    logger,
    turnShellRuns,
    checkRunner,
    continueQueuedStart: (...args) => planQueue.continueQueuedStart(...args),
    masterPassOwedAtTurnEnd: (context) => masterPassNext.owedAtTurnEnd(context),
    passCheckWake: {
      waitAtTurnEnd: (context, state) => passCheckWake.waitAtTurnEnd(context, state),
      owedAtTurnEnd: (context) => passCheckWake.owedAtTurnEnd(context),
      staleAtCheckEnd: (context, stale) => passCheckWake.staleAtCheckEnd(context, stale),
      followStale: (sessionId) => passCheckWake.followStale(sessionId),
      waiting: (store, sessionId) => passCheckWake.waiting(store, sessionId)
    },
    passConversationZap: {
      dueBeforeNextStep: (context) => passConversationZap.dueBeforeNextStep(context),
      claimAtTurnEnd: (context) => passConversationZap.claimAtTurnEnd(context),
      zapClaimed: (...args) => passConversationZap.zapClaimed(...args),
      resumeAfterRestart: (...args) => passConversationZap.resumeAfterRestart(...args)
    },
    passRun: passRuns,
    interruptions
  });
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
  // A pass of a Genesis pass queue, finished and saved, starts the queue's next pass by itself, as a request of its own,
  // as the plan queue starts a plan (masterPassNextPass.js).
  const masterPassNext = createMasterPassNextPass({
    records,
    delivery,
    routingState,
    passRun: passRuns,
    exclusiveAtTurnEnd: outcomes.exclusiveAtTurnEnd,
    requestUnderWay: planQueue.requestUnderWay,
    ownRequest: planQueue.ownRequest,
    refusedStep: (...args) => outcomes.refusedStep(...args),
    logger
  });
  // A pass whose turn waited for fix checks Vibe64 runs is carried on once they have all ended, as the person's message
  // carries an open pass on (passCheckWake.js).
  const passCheckWake = createPassCheckWake({
    records,
    delivery,
    routingState,
    passRun: passRuns,
    exclusiveAtTurnEnd: outcomes.exclusiveAtTurnEnd,
    requestUnderWay: planQueue.requestUnderWay,
    ownRequest: planQueue.ownRequest,
    refusedStep: (...args) => outcomes.refusedStep(...args),
    serverRun,
    logger,
    // A pass's final check that went stale runs again on the plan checks' own path (passCheckWake.js).
    recheckStale: (...args) => outcomes.recheckStalePass(...args),
    startCheck: (...args) => outcomes.startPlanCheck(...args),
    isClosing: () => admission.isClosing(),
    staleTiming: passStaleTiming,
    // A fix check an earlier editor left unended runs again here, as `vibe64-helper pass fix check` runs it.
    resumeFixCheck: resumeFixCheck || ((context, check) => checkFix({
      passRun: passRuns,
      context: { ...context, sourceRoot: sessionSourcePath(context.session) },
      session: context.session,
      checks: { runner: checkRunner }
    }, check))
  });
  // A pass whose conversation reaches the zap's size is zapped at a turn's end and carried on in a fresh conversation
  // with one brief, as the person's message carries an open pass on (passConversationZap.js).
  const passConversationZap = createPassConversationZap({
    records,
    delivery,
    routingState,
    passRun: passRuns,
    exclusiveAtTurnEnd: outcomes.exclusiveAtTurnEnd,
    open,
    requestUnderWay: planQueue.requestUnderWay,
    ownRequest: planQueue.ownRequest,
    refusedStep: (...args) => outcomes.refusedStep(...args),
    conversationLimit,
    serverRun,
    logger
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

  return Object.freeze({
    afterCompaction,
    send: admission.send,
    cancel: cancellation.cancel,
    stop: cancellation.stop,
    cancelMessage: cancellation.cancelMessage,
    isCancelled: cancellation.isCancelled,
    inspectDelivery: cancellation.inspectDelivery,
    recordOutcome: outcomes.recordOutcome,
    startPlan: outcomes.startPlan,
    afterTurn: outcomes.afterTurn,
    prepareGoal: goals.prepareGoal,
    applyGoalSelection: goals.applyGoalSelection,
    reconcile: outcomes.reconcile,
    resumeAfterLimit: outcomes.resumeAfterLimit,
    stopUnrecovered: outcomes.stopUnrecovered,
    planEnded: planFinish.planEnded,
    startQueuedPlan: planQueue.startQueuedPlan,
    resumeQueue: planQueue.resumeQueue,
    removeQueued: planQueue.removeQueued,
    queuePlan: planQueue.queuePlan,
    queueingTurn: planQueue.queueingTurn,
    queueFrom: planQueue.queueFrom,
    passFixCheckStarted: passCheckWake.started,
    passFixCheckEnded: passCheckWake.ended,
    close: admission.close
  });
}

export {
  assistantRoutingRequestForMessage,
  assistantCancelledMessageIds,
  prepareCopiedAssistantRouting
} from "./assistantRoutingRequests.js";
export {
  createAssistantRouting,
  createRequestDispatch
};
