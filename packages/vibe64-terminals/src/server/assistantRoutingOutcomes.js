import { parseWorkPlanLines, workPlanItems, workPlanItemsKey, workPlanScope, workPlanStep } from "../shared/assistantWorkPlan.js";
import { readPlanVerification, readWorkPlan, writePlanVerification } from "./assistantWorkPlan.js";
import { turnChangedFiles } from "./planSourceChanges.js";
import {
  assistantGoalIsActive,
  assistantRoutingOutcomeNotice,
  assistantRunsPlanReview,
  assistantWorkflowRole
} from "@local/vibe64-runtime/shared/assistantRouting";
import {
  assistantReplyAsksPerson,
  latestAssistantQuestionsAwaitingUserReply
} from "@local/vibe64-runtime/shared/conversationQuestions";
import { read, endWithPlan, failure, activeMessage, receiptTurnId, savesAutomatically, usesWorkPlan } from "./assistantRoutingRequests.js";
import { createAssistantRoutingHandoffs } from "./assistantRoutingHandoffs.js";
import { createAssistantRoutingInterruptions } from "./assistantRoutingInterruptions.js";
import { createAssistantRoutingOwedSteps } from "./assistantRoutingOwedSteps.js";
import { NO_CHECK_RUNNER, readStackChecks } from "./planItemChecks.js";
import {
  attributeFailure, itemResults, recordNoRunner, recordResults, rerunFailed, runFacts, verificationFailedTexts
} from "./planVerification.js";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */
/** @typedef {import("./types.js").AssistantRoutingPlanFinish} AssistantRoutingPlanFinish */

const MAX_WORKFLOW_STEPS = 8;
// The items a plan has built: a turn that builds one more starts a fresh allowance of steps.
const builtItems = (plan) => typeof plan?.text === "string"
  ? parseWorkPlanLines(plan.text).filter((entry) => entry.built).length : 0;
// What the request says while the plan's Review and Deslop waits for the person's Continue.
const REVIEW_WAITS = "The plan is finished: Continue starts its Review and Deslop.";

/**
 * Whether a request's turn may report the plan finished, which the server refuses while an item is open: an
 * implementation turn on the involved plan in Auto, or in a Main chat request that reviews its plan (`reviewsPlan`:
 * Senior, Junior and Custom chats outside a goal, a lesson, Fix it with AI and a temporary chat). Only a request that
 * reviews its plan starts the Review and Deslop by itself (startPlanReview); Auto's in a lesson or a goal waits for
 * the person's Continue.
 * @param {object} state the saved routing request
 */
const reportsPlanFinished = (state) => state.stage === "implementation" && (state.mode === "auto" || state.reviewsPlan === true);

/**
 * A plan's items not built yet, in its order, as a refusal names them: “item 2, “Storage bucket” (blocked on the
 * person), and item 4, “Upload avatars””.
 * @param {import("./types.js").WorkPlanImplementation} step
 */
function openItems(step) {
  const named = [...step.working, ...step.ready, ...step.blocked, ...step.waiting].sort((one, other) => one.item - other.item)
    .map((entry) => `item ${entry.item}, “${entry.title}”${step.blocked.includes(entry) ? " (blocked on the person)" : ""}`);
  return named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")}, and ${named.at(-1)}`;
}

/**
 * Refuses the outcome of an implementation turn on the active plan that changed the session's files and moved no item:
 * its items' marks, State and Checked lines (workPlanItemsKey) are as the turn found them, and a file's content changed
 * since (turnChangedFiles), against what the turn recorded when it started (`planTurn`, assistantRoutingDelivery). A
 * person's Save during the turn, and HEAD moved by Save or Update, change no file's content, so they are never the
 * turn's change. Continue, handoff and wait are refused alike, and Progress alone moves no item. A plan whose every
 * item is built has nothing left to move, and a turn that recorded nothing (one started before this check) is not
 * compared. Cheap: two parses of the plan, and, when no item moved, one status and the changed files' contents.
 * @param {object} context the routing context
 * @param {object} state the saved routing request
 * @param {{ involvesPlan: boolean, planReview: boolean, decision: string, plan: object | null }} report
 */
async function refuseUnmovedPlan(context, state, { involvesPlan, planReview, decision, plan }) {
  const started = state.planTurn;
  if (!involvesPlan || planReview || state.stage !== "implementation" || assistantRunsWholeChecks(state) || typeof started?.source !== "object" ||
      !["continue", "handoff", "wait"].includes(decision) || plan?.status !== "active" ||
      workPlanStep(plan)?.step !== "implementation" || workPlanItemsKey(plan.text) !== started.items) return;
  const changes = await turnChangedFiles(started.source, context.session).catch(() => null);
  if (!changes?.files.length) return;
  const named = `${changes.files.slice(0, 3).join(", ")}${changes.files.length > 3 ? `, and ${changes.files.length - 3} more` : ""}`;
  throw failure(`The plan is behind this turn's work: the session's files changed during this turn and no item moved ` +
    `(${named}; Progress alone moves none). ` + "Update its items first with vibe64-helper plan write: State: working on each item you " +
    "work on, - [~] on each built item (then vibe64-helper plan check --item N), State: blocked: <why> on one that " +
    "needs the person; then report this outcome again.", "vibe64_assistant_workflow_plan_items_unmoved");
}

/**
 * Refuses the outcome of an implementation turn on the active plan in Implementation that ran the whole suite straight
 * in the shell (wholeSuiteRuns.js: the Stack's Verification command, or a runner given no files, found in the turn's
 * transcripts since it started): tests run once, at the plan's end, and an item's own run is `plan check --item N`.
 * The refusal names the command, once: the transcripts are read from where they end then, so the turn's next report
 * goes through unless it runs the whole suite again.
 * @param {object} context the routing context
 * @param {object} state the saved routing request
 * @param {{ involvesPlan: boolean, planReview: boolean, plan: object | null }} report
 * @param {{ turnShellRuns: { start: Function, wholeSuiteRuns: Function }, records: { save: Function } }} owners
 */
async function refuseWholeSuiteRun(context, state, { involvesPlan, planReview, plan }, { turnShellRuns, records }) {
  if (!involvesPlan || planReview || state.stage !== "implementation" || assistantRunsWholeChecks(state) ||
      plan?.status !== "active" || workPlanStep(plan)?.step !== "implementation") return;
  const [run] = await turnShellRuns.wholeSuiteRuns(context, state.planTurn?.transcripts ?? null).catch(() => []);
  if (!run) return;
  state.planTurn = { ...state.planTurn, transcripts: await turnShellRuns.start(context).catch(() => null) };
  await records.save(context, state);
  throw failure(
    `This turn ran the whole suite in the shell (${run}) while the plan is in Implementation: tests run once, at ` +
    "the plan's end. Run an item's own tests with vibe64-helper plan check --item N, and report this outcome again.",
    "vibe64_assistant_workflow_whole_suite_run"
  );
}

/**
 * Refuses an outcome planning may not report: planning alone authorises neither implementation nor a plan's
 * completion.
 * @param {object} state the saved routing request
 * @param {{ decision: string }} input the reported outcome
 */
function refusePlanningOutcome(state, input) {
  if (state.stage !== "planning" || ["continue", "wait"].includes(input.decision)) return;
  throw failure("Planning alone does not authorise implementation or plan completion.", "vibe64_assistant_workflow_planning_outcome_refused");
}

/**
 * What follows a workflow turn: the outcome its agent reports, the next automatic step, and the
 * reconciliation of a request that a restart interrupted.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingAdmission} dependencies.admission
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {AssistantRoutingPlanFinish} dependencies.planFinish A finished plan's completion, archive and save, and the
 *   end of a request whose plan ended.
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, against which a turn an
 *   earlier run sent is told apart, with how that run ended.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger Where each interrupted turn's
 *   outcome is recorded.
 * @param {{ start: Function, wholeSuiteRuns: Function }} dependencies.turnShellRuns what a turn ran in the shell
 * @param {import("./types.js").CheckRunner | null} dependencies.checkRunner the host's check runner, which runs the plan's
 *   Verification; null: an AI turn runs it
 * @param {(sourceRoot: string) => Promise<object>} dependencies.planCheckStack the Stack's checks, for a rerun of named files
 */
function createAssistantRoutingOutcomes({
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
  checkRunner = NO_CHECK_RUNNER,
  planCheckStack = readStackChecks
}) {
  // An automatic step another turn or message came before: owed, then decided again (assistantRoutingOwedSteps.js).
  const owed = createAssistantRoutingOwedSteps({ routingState, records, delivery, admission, agent, exclusiveAfterWrites });
  const { exclusiveAtTurnEnd, oweRefusedStep, settleRefusedStep, continueAfterAccount, owesStep, continueOwed, continueRecovered } = owed;
  // What follows a turn an interruption ended: its red entry, and its resume once (assistantRoutingInterruptions.js).
  const interruptions = createAssistantRoutingInterruptions({
    routingState,
    records,
    decisions,
    delivery,
    admission,
    exclusiveAfterWrites,
    oweRefusedStep,
    continueAfterAccount,
    serverRun,
    logger
  });
  const { interruptionOf, afterInterruption, resumeUnsent, scheduleResume, stopUnrecovered } = interruptions;
  // A turn's request handed on to the turn that may do it (assistantRoutingHandoffs.js).
  const handoffs = createAssistantRoutingHandoffs({ records, delivery, agent, exclusiveAfterWrites, continueRecovered, settleRefusedStep });

  /**
   * The active agent declares an outcome; this does not dispatch while its turn runs. Its identity is the workflow a
   * plan read returns (messageId, turnId, stage and, when given, status), under the same names.
   */
  async function recordOutcome(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || (!state.workflow && state.stage !== "planning") || state.stopped ||
          state.status !== "working" || state.delivery !== "accepted" || input.messageId !== state.messageId ||
          input.turnId !== state.turnId || input.stage !== state.stage || (input.status !== undefined && input.status !== state.status)) {
        throw failure("The workflow outcome does not match the active request and turn.", "vibe64_assistant_workflow_outcome_mismatch");
      }
      await decisions.validateDecision(context, state, Boolean(state.followup));
      const native = await agent.sessionState(sessionId, context);
      if (!native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the active workflow turn can report its outcome.", "vibe64_assistant_workflow_turn_inactive");
      }
      if (!["continue", "handoff", "wait", "complete"].includes(input.decision) ||
          typeof input.explanation !== "string" || !input.explanation.trim() || input.explanation.length > 2000 || typeof input.progress !== "boolean") {
        throw failure("Report continue, handoff, wait or complete with a concrete explanation and progress boolean.", "vibe64_assistant_workflow_outcome_invalid");
      }
      // A plan change made while the plan is being implemented hands the implementation back once it is saved.
      const resumes = state.stage === "planning" && state.resumeImplementation === true && input.decision === "handoff";
      if (!resumes) refusePlanningOutcome(state, input);
      // A request while the person has the plan paused (planPaused) is its own, whatever its report names: the plan
      // waits for its Continue, so the report neither moves it on nor is refused for leaving it unfinished.
      const involvesPlan = !state.planPaused && (resumes || input.expectedRevision !== undefined || state.planInvolved);
      // The plan's Review and Deslop: the one turn that completes a plan.
      const planReview = assistantRunsPlanReview(state);
      const plan = await readWorkPlan(context);
      if (involvesPlan && (!plan || input.expectedRevision !== plan.revision ||
          (input.expectedProgressRevision || null) !== plan.progressRevision)) {
        throw failure("Read the complete current Plan and Progress before reporting this outcome.", "vibe64_assistant_workflow_plan_unread");
      }
      // A plan is finished only when its implementing turn says so: complete from an implementation turn on the
      // active plan is that report, as handoff is, and starts the plan's Review and Deslop, which alone completes it.
      // Only Senior's own complete counts so: Auto's Junior never completes (refused below).
      const finishReport = involvesPlan && reportsPlanFinished(state) && plan?.status === "active" &&
        (input.decision === "handoff" || input.decision === "complete" && assistantWorkflowRole(state) === "senior");
      const decision = finishReport ? "handoff" : input.decision;
      // Only Senior completes work in Auto; a direct chat's agent completes only work that changed no files and
      // involves no plan, and Senior's review of a plan completes it.
      if (decision === "complete" && assistantWorkflowRole(state) !== "senior") {
        if (state.mode === "auto") throw failure("Only Senior can complete the work.", "vibe64_assistant_workflow_completion_senior_only");
        if (involvesPlan && !planReview) {
          throw failure("Only the plan's Review and Deslop completes a plan: leave it active and report handoff once its work is finished.", "vibe64_assistant_workflow_plan_handoff_required");
        }
      }
      // The server, not the marks alone, decides that a plan is finished: every item built when its turn reports it.
      const open = finishReport ? workPlanStep(plan) : null;
      if (open?.step === "implementation") {
        const message = `The plan stays in Implementation until every item is built: ${open.built} of ${open.items} are; ` +
          `still - [ ]: ${openItems(open)}. Build each and half-tick it, then report handoff; report wait with numbered ` +
          `questions for an item that needs the person. ${PLAN_ITEMS_TOGETHER}`;
        throw failure(message, "vibe64_assistant_workflow_plan_items_open");
      }
      await refuseUnmovedPlan(context, state, { involvesPlan, planReview, decision, plan });
      await refuseWholeSuiteRun(context, state, { involvesPlan, planReview, plan }, { turnShellRuns, records });
      // The plan's Review and Deslop is Done once the plan is completed: every item proven, then completed with the plan
      // helper, the plan agreed as the turn found it. A change of its wording or items in the same turn is a plan change
      // the turn reports first (continue, or handoff for rework), so the next turn reviews the plan as it then stands.
      if (planReview && involvesPlan && decision === "complete" && state.workPlan && workPlanScope(plan.text) !== workPlanScope(state.workPlan.text)) {
        const message = "The plan changed during this Review and Deslop (its wording or items): report continue to review it as it now " +
          "stands, or handoff for rework, then verify every item and explicitly complete it in a later turn.";
        throw failure(message, "vibe64_assistant_workflow_plan_changed_in_review");
      }
      if (planReview && involvesPlan && decision === "complete" && plan.status !== "completed") {
        const message = "The plan's Review and Deslop is Done once the plan is completed: full-tick every item your review " +
          "proves, complete the plan with the plan helper, then report complete with the returned revisions. If the plan " +
          "changed (new items) or needs rework, move those items back and report handoff.";
        throw failure(message, "vibe64_assistant_workflow_plan_incomplete");
      }
      if (involvesPlan && decision !== "complete" && plan.status !== "active") {
        throw failure("The involved plan is no longer active.", "vibe64_assistant_workflow_plan_inactive");
      }
      // A turn that built another of the plan's items has made progress: its next steps get a fresh allowance.
      if (involvesPlan && builtItems(plan) > builtItems(state.workPlan)) state.steps = 0;
      state.planInvolved = involvesPlan;
      // A turn that worked a plan the person hadn't approved did so at their word (they asked in chat): it is approved.
      if (involvesPlan && state.stage !== "planning") delete state.planAwaitsApproval;
      state.workPlan = involvesPlan ? plan : null;
      state.outcome = {
        decision,
        explanation: input.explanation.trim(),
        progress: input.progress,
        turnId: state.turnId,
        stage: state.stage,
        planRevision: state.workPlan?.revision || null,
        progressRevision: state.workPlan?.progressRevision || null
      };
      await records.save(context, state);
      return { ok: true, outcome: state.outcome };
    });
  }

  /**
   * Finished work is saved when the chat's Automatically save changes is on
   * now; Save itself runs after the lock.
   */
  function saveAfter(context, state) {
    return savesAutomatically(context.session.metadata) ? { context, state, save: true } : null;
  }

  /**
   * The plan's Review and Deslop, the one step that starts by itself: once a turn that may report its plan finished
   * (reportsPlanFinished) reported it, with every item built (recordOutcome refuses the report before), at that turn's
   * end, once. One Senior turn reviews and deslops the plan's changes and completes the plan. It waits for the
   * person's Continue instead when it can't start now: the request's step limit or stall rule (`held`, why), a chat
   * without automatic steps, a request that doesn't review its plan by itself (Auto's in a lesson or a goal:
   * `reviewsPlan` false), a goal, a person's message since the turn began, a question the turn asked, or a refused
   * delivery. Nothing decides it again at a later turn's end. A restart
   * that cut off this turn's scheduling leaves it to the next server's recovery, as any next step.
   * @returns {Promise<void>}
   */
  async function startPlanReview(context, state, plan, { recovered, live, ended }, held = "") {
    Object.assign(state, { planReview: true, planInvolved: true, workPlan: plan });
    state.steps = (state.steps || 0) + 1;
    await records.prepareFollowup(context, state, "review");
    const wait = async (message) => {
      Object.assign(state, { status: "waiting", error: message });
      await records.save(context, state);
    };
    if (held) return wait(`${held} ${REVIEW_WAITS}`);
    if (!routingState.allowAuto || state.reviewsPlan !== true ||
        assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) return wait(REVIEW_WAITS);
    state.status = "working";
    await records.save(context, state);
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    if (recovered && !live) return continueRecovered(context, state, ended);
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await settleRefusedStep(context, state, error);
    }
  }

  /**
   * The plan's one Verification, which runs once every item is built, when its implementing turn's finished report is
   * accepted, before the plan's Review and Deslop (planVerification.js): with the host's check runner Vibe64 runs it
   * after the lock (runPlanVerification), the whole Verification the first time and only the failed items' files
   * after a fix; without one, one AI turn on Senior runs it. The plan keeps how it went (readPlanVerification), so it
   * runs once per plan whichever request reaches the plan's end, the plan's Continue at a built plan included: one that
   * passed, or that the AI's turn reported, is not run again, and the Review and Deslop starts.
   * @returns {Promise<"verified" | "ai" | { messageId: string, session: object, rerun: object[] | null, schedule: object }>}
   */
  async function beginPlanVerification(context, state, plan, schedule) {
    const recorded = await readPlanVerification(context);
    if (recorded && !["running", "ai"].includes(state.planVerification?.status)) state.planVerification = recorded;
    const status = state.planVerification?.status;
    if (["passed", "reported"].includes(status) || !routingState.allowAuto) return "verified";
    if (checkRunner) {
      // Only the failed items' tests run again; a run that failed outside them runs whole again.
      const rerun = status === "failed" && state.planVerification.failed?.length ? state.planVerification.failed : null;
      state.planVerification = { ...state.planVerification, status: "running" };
      state.status = "working";
      await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-verification:${state.messageId}:${state.steps || 0}`,
        text: rerun ? "Vibe64 runs the failed items' tests again, only theirs." : "Every item is built: Vibe64 runs the plan's Verification once."
      });
      // Each item naming test files, should a failed whole run need telling which of them failed (planVerification.js).
      const items = workPlanItems(plan.text).items.filter((entry) => entry.tests?.files?.length)
        .map(({ item, title, tests }) => ({ item, title, files: tests.files }));
      return { messageId: state.messageId, session: context.session, rerun, items, schedule };
    }
    await deliverAiVerification(context, state, plan, schedule);
    return "ai";
  }

  /** Without a host runner: one AI turn on Senior runs the project's Verification once and reports. */
  async function deliverAiVerification(context, state, plan, { recovered, live, ended }, reason = "") {
    await recordNoRunner(context, plan.text);
    Object.assign(state, {
      planVerification: { status: "ai", ...(reason ? { reason } : {}) },
      wholeChecks: { status: "run" },
      planReview: false,
      resolvedMode: ["custom", "fix"].includes(state.mode) ? state.mode : "senior"
    });
    state.steps = (state.steps || 0) + 1;
    await records.prepareFollowup(context, state, "implementation");
    state.followup = {
      ...state.followup,
      displayMessage: "Run the plan's Verification.",
      message: `Every item of the plan is built: run the plan's Verification now, once.${reason ? ` (${reason})` : ""}\n\n${state.followup.message}`
    };
    state.status = "working";
    await records.save(context, state);
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    if (recovered && !live) return continueRecovered(context, state, ended);
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await settleRefusedStep(context, state, error);
    }
  }

  /**
   * After the lock: the host's check runner runs the plan's Verification (or the failed items' files again), and then,
   * under the lock, each item's result is recorded and the plan goes on: to its Review and Deslop when nothing failed,
   * else back to its implementation, told what failed. A runner that can't run it hands the Verification to an AI turn.
   * A request the person stopped or replaced meanwhile is left as it is.
   * @param {string} sessionId
   * @param {{ messageId: string, session: object, rerun: object[] | null, schedule: object } | null} pending
   */
  async function runPlanVerification(sessionId, pending) {
    if (!pending || typeof pending !== "object") return;
    let answer = null;
    // The items' own runs that tell which failed in a whole run that failed without saying (attributeFailure).
    let attributed = null;
    let problem = "";
    try {
      answer = pending.rerun ? await rerunFailed(checkRunner, pending.session, planCheckStack, pending.rerun)
        : await checkRunner.runWhole({ session: pending.session });
      if (answer?.refusal) problem = answer.refusal.reason;
      else if (!pending.rerun) attributed = await attributeFailure(checkRunner, pending.session, planCheckStack, answer, pending.items);
      // A run of items' files the host refused proves nothing either way: one AI turn runs the Verification instead.
      const refused = (attributed || (pending.rerun ? answer : null))?.runs.find((run) => run.refusal);
      if (refused) problem = refused.refusal.reason;
    } catch (error) {
      problem = error.message;
    }
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (state?.messageId !== pending.messageId || state.planVerification?.status !== "running" || state.stopped) return;
      const plan = await readWorkPlan(context);
      if (plan?.status !== "active" || workPlanStep(plan)?.step !== "review") {
        Object.assign(state, { status: "waiting", error: "The plan changed while its Verification ran. Continue goes on with it." });
        delete state.planVerification;
        await records.save(context, state);
        return;
      }
      if (problem) {
        await deliverAiVerification(context, state, plan, pending.schedule, `The host's check runner could not run it: ${problem}`);
        return;
      }
      const whole = pending.rerun ? state.planVerification.run : runFacts(answer);
      const results = pending.rerun ? answer : attributed || itemResults(plan.text, answer);
      await recordResults(context, whole, results);
      // A whole run that failed while every item's own tests pass failed outside them: it is fixed and runs whole again.
      const outside = !pending.rerun && whole.exit !== 0 && results.failed.length === 0;
      if (results.failed.length || outside) {
        const failed = results.failed.map(({ item, title, files, failing, run }) =>
          ({ item, title, files, failing, ...(run ? { run } : {}) }));
        state.planVerification = { status: "failed", run: whole, failed };
        await writePlanVerification(context, state.planVerification);
        Object.assign(state, { stage: "implementation", planReview: false });
        if (state.mode === "auto") state.resolvedMode = "junior";
        state.steps = (state.steps || 0) + 1;
        await records.prepareFollowup(context, state, "implementation");
        const { told, notice } = verificationFailedTexts(failed, whole, outside);
        state.followup = { ...state.followup, displayMessage: "Fix what the plan's Verification found.", message: `${told}\n\n${state.followup.message}` };
        state.status = "working";
        await records.save(context, state);
        await records.writeNotice(context, state, { messageId: `assistant-plan-verification-failed:${state.followup.messageId}`, text: notice });
        try {
          await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
        } catch (error) {
          await settleRefusedStep(context, state, error);
        }
        return;
      }
      state.planVerification = { status: "passed", run: whole, ...(pending.rerun ? { rerun: answer.runs.filter((run) => !run.refusal) } : {}) };
      await writePlanVerification(context, state.planVerification);
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-verification-passed:${state.messageId}:${state.steps || 0}`,
        text: pending.rerun ? `The failed items' tests passed: ${answer.runs.map((run) => run.command).join(", ")}.`
          : `The plan's Verification passed: ${whole.command} (run ${whole.runId}).`
      });
      await startPlanReview(context, state, plan, pending.schedule);
    });
  }

  /** Main chat's owed step, decided again when the planned restart that paused it did not happen. */
  async function decideOwed(sessionId) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      if (admission.isClosing() || routingState.running.has(records.keyFor(sessionId, context))) return;
      const state = await read(context.runtime.store, sessionId);
      if (owesStep(state)) await continueOwed(context, state);
    });
  }

  async function afterTurn(sessionId, payload, routingOptions, options = {}) {
    const { recovered = false } = options;
    const run = payload?.payload?.agentRun;
    if (!run || run.active) return;
    let completed;
    let verifying = null;
    await exclusiveAtTurnEnd(sessionId, routingOptions, async context => {
      const key = records.keyFor(sessionId, context);
      if (admission.isClosing() || routingState.running.has(key)) return;
      const state = await read(context.runtime.store, sessionId);
      // Nothing is decided again at a turn's end but that turn's own request: a step another turn came before waits for
      // the person's Continue. A stopped turn is already paused: it waits for Continue.
      if (!state || state.status !== "working" || state.delivery !== "accepted") return;
      if (!routingState.allowAuto && state.mode === "auto") {
        state.status = "waiting";
        state.error = "Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.";
        await records.save(context, state);
        return;
      }
      if (!state.turnId) {
        // An inspection that fails decides nothing; the request still settles
        // as waiting, never stays working.
        const receipt = await agent.inspectMessageAdmission(sessionId, {
          messageId: activeMessage(state).messageId || state.messageId,
          threadId: state.threadId
        }, context).catch(() => null);
        if (receipt?.admission === "accepted") state.turnId = receiptTurnId(receipt);
      }
      if (!state.turnId) {
        state.status = "waiting";
        state.error = "The AI's turn for this request could not be confirmed. Resume to continue it, or Cancel this request.";
        await records.save(context, state);
        return;
      }
      if (state.turnId !== (run.providerTurnId || run.turnId)) return;
      const live = routingState.liveFollowupRequests.get(key) === state.messageId;
      routingState.liveFollowupRequests.delete(key);
      // The message the ended turn was sent as.
      const ended = activeMessage(state).messageId || state.messageId;
      // A turn that handed its request on (a plan change only Senior may make, or an action a turn that may only answer
      // or plan was asked for) makes it that handoff's next turn, unless the person stopped it or the turn did not complete.
      if (await handoffs.continueHandedOn(context, state, run, { recovered, live, ended })) return;
      // A step of a plan this turn ended (it archived the plan, as the person asked, say) ends with it: nothing resumes it.
      if (await planFinish.endedWithPlan(context, state)) return;
      const interruption = await interruptionOf(state, run);
      if (interruption && await afterInterruption(sessionId, context, state, interruption, routingOptions)) return;
      if (!state.workflow && state.stage !== "planning") {
        state.status = run.state === "completed" ? "complete" : "waiting";
        await records.save(context, state);
        return;
      }
      // Questions the composer offers answer controls for wait for the person's
      // answer, whatever outcome was reported, also when the AI added a short
      // message after them. The tail holds every message since the person's latest
      // one, as far as the lookback can read. Their reply is a new request; a plan
      // whose turn reported it finished then waits for its Continue.
      if (!state.stopped && run.state === "completed" && assistantReplyAsksPerson(latestAssistantQuestionsAwaitingUserReply(
        await context.runtime.store.readConversationTail(sessionId, { userLimit: 1 })
      ))) {
        Object.assign(state, { status: "waiting", awaitingAnswer: true, error: "Waiting for your answer. Reply in chat to continue." });
        await records.save(context, state);
        return;
      }
      const outcome = state.outcome;
      const schedule = { recovered, live, ended };
      // A direct chat's implementation turn that ends without reporting is an ordinary reply: nothing follows it.
      if (state.mode !== "auto" && state.stage === "implementation" && !state.stopped && run.state === "completed" &&
          outcome?.turnId !== state.turnId) {
        state.status = "complete";
        await records.save(context, state);
        return;
      }
      const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
      if (state.stopped || run.state !== "completed" || !outcome || outcome.turnId !== state.turnId ||
          (plan?.revision || null) !== outcome.planRevision || (plan?.progressRevision || null) !== outcome.progressRevision) {
        state.status = "waiting";
        state.error = state.stopped ? "Paused at your request." : run.state !== "completed" ? `The ${state.stage} turn ${run.state || "stopped"}. Resume when ready.`
          : "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it.";
        if (state.workflow && !state.stopped) await records.prepareFollowup(context, state, state.stage);
        await records.save(context, state);
        return;
      }
      if (outcome.decision === "complete") {
        const steered = (state.steering || []).map(({ messageId }) => messageId);
        const entries = await context.runtime.store.readConversationTail(sessionId, { userLimit: 2 + steered.length });
        // The turn's span: its own entry, then each later one that a steer of it or no user message starts, up to any other message.
        const own = entries.findIndex(turn => turn.user?.messageId === (activeMessage(state).messageId || state.messageId));
        const other = entries.findIndex((turn, index) => index > own && turn.user && !steered.includes(turn.user.messageId));
        const hasFinal = own >= 0 && entries.slice(own, other < 0 ? undefined : other).some(turn => turn.assistant?.text?.trim());
        if (!hasFinal) {
          state.status = "waiting";
          state.error = "The work finished, but its final explanation was not confirmed. Check delivery before completing recovery.";
          await records.save(context, state);
          return;
        }
      }
      // The AI's turn that ran the plan's Verification, without a host runner, reported it: the Review and Deslop starts.
      if (assistantRunsWholeChecks(state) && state.planVerification?.status === "ai" && ["complete", "handoff"].includes(outcome.decision) &&
          plan?.status === "active" && workPlanStep(plan)?.step === "review") {
        state.planVerification = { ...state.planVerification, status: "reported" };
        await writePlanVerification(context, state.planVerification);
        delete state.wholeChecks;
        await startPlanReview(context, state, plan, schedule);
        return;
      }
      if (outcome.decision === "complete") {
        // The plan's Review and Deslop completed the plan: Vibe64 archives it and saves the work.
        if (assistantRunsPlanReview(state) && plan?.status === "completed") {
          completed = await planFinish.finishPlan(context, state, plan);
          return;
        }
        // A plan found completed but not archived (an earlier archive failed) is archived at once, and the request ends
        // with it: only the plan's Review and Deslop completes a plan (vibe64_work_plan_review_completes).
        if (plan?.status === "completed") {
          if (!await planFinish.archiveCompletedPlan(context, state, plan)) return;
          endWithPlan(state);
        }
        state.status = "complete";
        await records.save(context, state);
        // A finished review is saved last; an answer or work that changed no files is not.
        if (state.stage === "review") completed = await saveAfter(context, state);
        return;
      }
      if (outcome.decision === "wait") {
        state.status = "waiting";
        state.error = outcome.explanation;
        await records.prepareFollowup(context, state, state.stage);
        await records.save(context, state);
        await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
        return;
      }
      state.stalledTurns = outcome.progress ? 0 : (state.stalledTurns || 0) + 1;
      const held = state.stalledTurns >= 2 ? "Two turns reported no progress. Inspect the blocker before resuming."
        : state.steps >= MAX_WORKFLOW_STEPS ? "Eight automatic workflow steps completed. Inspect progress before resuming." : "";
      // A plan its implementing turn reported finished goes to its Review and Deslop (recordOutcome refused the report
      // while an item was open), the one step that starts by itself; at the step limit or the stall rule it is the step
      // that waits for the person's Continue.
      if (outcome.decision === "handoff" && state.stage === "implementation" && state.planInvolved && reportsPlanFinished(state) &&
          plan?.status === "active" && workPlanStep(plan)?.step === "review") {
        // Its one Verification first, unless the step limit or the stall rule holds the plan for the person's Continue.
        const verification = held ? "verified" : await beginPlanVerification(context, state, plan, schedule);
        if (verification === "verified") await startPlanReview(context, state, plan, schedule, held);
        else if (verification !== "ai") verifying = verification;
        return;
      }
      if (held) {
        state.status = "waiting";
        state.error = held;
        await records.prepareFollowup(context, state, state.stage);
        await records.save(context, state);
        return;
      }
      let nextStage = state.stage;
      if (outcome.decision === "handoff" && state.stage === "planning") {
        // Senior saved a change to the plan being implemented: the implementation goes on, Junior's in Auto.
        nextStage = "implementation";
        Object.assign(state, { resolvedMode: "junior", reason: "implementation", workflow: true, review: true, planInvolved: true });
      } else if (outcome.decision === "handoff") {
        // Rework returns to implementation: Junior's in Auto, the same agent's otherwise.
        const auto = state.mode === "auto";
        const returning = state.stage === "review" && (!auto || assistantWorkflowRole(state) === "senior");
        nextStage = returning ? "implementation" : "review";
        if (returning && auto) state.resolvedMode = "junior";
        // Any other finished implementation ends the work, saved when Automatically save changes is on.
        if (state.stage === "implementation") {
          state.status = "complete";
          await records.save(context, state);
          await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
          completed = saveAfter(context, state);
          return;
        }
      }
      state.steps = (state.steps || 0) + 1;
      await records.prepareFollowup(context, state, nextStage);
      if (nextStage === "implementation") delete state.resumeImplementation;
      state.status = "working";
      await records.save(context, state);
      await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
      // A restart cut off this turn's scheduling: the next server's recovery decides the step as an owed one.
      if (recovered && !live) return continueRecovered(context, state, ended);
      try {
        await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      } catch (error) {
        await settleRefusedStep(context, state, error);
      }
    });
    // After the lock: the plan's Verification runs on the host's check runner, and finished work's automatic save runs
    // last, once the turn has ended.
    await runPlanVerification(sessionId, verifying);
    await planFinish.saveFinished(sessionId, completed);
  }

  async function reconcile(sessionId, options) {
    let outcome;
    await exclusive(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || routingState.running.has(records.keyFor(sessionId, context))) return;
      // An earlier server still running (a brief overlap at restart) owns what it sent; recovery tries again later.
      if (await serverRun.isRunning(state.serverRunId || "")) return;
      if (state.helper) {
        try {
          await records.cleanupHelper(context, state);
          state.helper = null;
        } catch (error) {
          state.status = "waiting";
          state.error = error.message;
          await records.save(context, state);
          return;
        }
        await records.save(context, state);
      }
      if (["sending", "uncertain"].includes(state.delivery) && state.attemptedMessageId &&
          await context.runtime.store.conversationMessageIdExists(sessionId, state.attemptedMessageId)) {
        state.delivery = "accepted";
        state.status = state.stopped ? "waiting" : "working";
        if (!state.stopped) delete state.error;
        await records.save(context, state);
      }
      // A request left preparing or sending ended with the run that sent it, or (in this run) with an error.
      const leftSending = ["routing", "sending"].includes(state.delivery);
      if (leftSending) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        state.status = "waiting";
        state.error = state.attemptedMessageId
          ? "Delivery was interrupted. Check its original receipt before continuing."
          : "Preparation was interrupted. Resume when ready.";
        await records.save(context, state);
      }
      const savedToSend = state.status === "working" && state.delivery === "pending" && state.followup && !state.attemptedMessageId;
      if ((leftSending || savedToSend) && !state.stopped && (state.serverRunId || "") !== serverRun.id &&
          await resumeUnsent(sessionId, context, state)) {
        return;
      }
      if (state.status === "waiting" && state.resumeAt && state.followup && !state.stopped) {
        // A resume waiting out its backoff, which an earlier run (or this one) scheduled: it is resumed at its time.
        scheduleResume(sessionId, state, options);
        return;
      }
      // An owed step an earlier server left is decided at recovery; within one run only a turn's end decides it.
      if (owesStep(state) && (state.serverRunId || "") !== serverRun.id) return continueOwed(context, state);
      if (state.status === "working" && state.delivery === "accepted") {
        const run = state.turnId && context.session.agentRuns?.find(row => (row.providerTurnId || row.turnId) === state.turnId);
        if (run && !["starting", "active", "finalizing"].includes(run.state)) {
          outcome = run;
          return;
        }
        // Accepted work runs only inside its native turn. A restart or lost
        // process can leave no turn (or no turn ID) to report its end, so
        // the native turn itself decides: when none is running, it ended.
        const native = await agent.sessionState(sessionId, context).catch(() => null);
        const turn = native?.turn;
        if (!native || native.ok === false || turn?.active === true) return;
        if (state.turnId && turn?.id === state.turnId) {
          outcome = { active: false, state: turn.runState || turn.state || turn.status, providerTurnId: turn.id };
        } else if (state.turnId && (state.serverRunId || "") !== serverRun.id) {
          // A turn an earlier run sent that nothing runs now ended with that run, without reporting its end.
          outcome = { active: false, state: "interrupted", providerTurnId: state.turnId };
        } else {
          state.status = "waiting";
          state.error = "The assistant stopped before this request finished. Send it again if it is unfinished.";
          await records.save(context, state);
        }
      }
    });
    if (outcome) await afterTurn(sessionId, { payload: { agentRun: outcome } }, options, { recovered: true });
  }

  return Object.freeze({
    recordOutcome,
    handPlanToSenior: handoffs.handPlanToSenior,
    handActionOn: handoffs.handActionOn,
    afterTurn,
    decideOwed,
    reconcile,
    stopUnrecovered,
    resumeAfterPlannedRestart: interruptions.resumeAfterPlannedRestart,
    continueAfterAccountSet: interruptions.continueAfterAccountSet,
    beginPlanVerification,
    runPlanVerification
  });
}

export {
  createAssistantRoutingOutcomes
};
