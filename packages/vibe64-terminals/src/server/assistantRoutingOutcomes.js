import { PLAN_PROOF_HOW, workPlanItemList, workPlanItemsKey, workPlanScope, workPlanStep } from "../shared/assistantWorkPlan.js";
import { planRunState, planWaiting } from "../shared/planState.js";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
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
import {
  QUEUED_START_STAGE,
  read,
  endWithPlan,
  failure,
  activeMessage,
  receiptTurnId,
  worksPlan,
  savesAutomatically,
  usesWorkPlan
} from "./assistantRoutingRequests.js";
import { queuedPlanBuilds } from "./assistantRoutingPlanQueue.js";
import { createAssistantRoutingHandoffs } from "./assistantRoutingHandoffs.js";
import { createAssistantRoutingInterruptions } from "./assistantRoutingInterruptions.js";
import { NO_CHECK_RUNNER, refuseStaleChecks } from "./planItemChecks.js";
import { restartResumes } from "./turnInterruptions.js";
import { checkingNow, createAssistantRoutingPlanChecks } from "./assistantRoutingPlanChecks.js";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */
/** @typedef {import("./types.js").AssistantRoutingPlanFinish} AssistantRoutingPlanFinish */

// Why a plan waits once the editor stopped during its final check (a crash, or a Checking record no check runs).
const CHECK_INTERRUPTED = "Vibe64 stopped during the final check";
// A turn's end waits this long between tries for a lock another operation holds, so the tries never spin.
const TURN_END_RETRY_MS = 250;
// What a plan waiting for the person's answer records: their reply carries it on (15 Dec 2026).
const NEEDS_ANSWER = "The AI needs your answer: your reply in chat carries the plan on.";
// A wait names what it waits for, in the AI's own words: the person reads "Waiting for: <waitsFor>".
const WAITS_FOR_MAX = 300;
const WAIT_UNNAMED = "A wait names what it waits for: give waitsFor, one line of at most 300 characters in your own words (another " +
  "session's commit, a deploy finishing, a test machine, a release, a person outside this chat), which the person reads as " +
  "\"Waiting for: <waitsFor>\". Ask the person a decision as numbered questions in your final reply. Only a wait takes waitsFor.";
// Why a plan that waited outside the chat waits for the person once the AI reported something other than a wait since.
const OUTSIDE_WAIT_LEFT = "the AI went on from what it waited for";
/**
 * What a plan that waits for something outside the chat, in the AI's words, waits for once a request beside it (another
 * session's or Colleague's message) reports again: the AI's latest word on that wait (16 Dec 2026: "Waiting for: session
 * …'s move of public into public/ to save" stayed for hours after that save, while the turn its message started applied
 * the work and reported it finished). A wait names what it waits for now; any other report went on from it. Only the
 * person's own message carries the plan on, as before.
 * @param {{ decision: string, explanation: string, waitsFor?: string }} outcome the request's reported outcome
 */
const outsideWaitAfter = (outcome) => outcome.decision === "wait"
  ? planWaiting({ kind: "outside", why: outcome.waitsFor, message: outcome.explanation })
  : planWaiting({ kind: "ended", why: OUTSIDE_WAIT_LEFT, message: outcome.explanation });
// A failed final check's one automatic fix never waits: the check runs again once it is through, and a second failure
// leaves the plan waiting for the person (the owner, 9 Dec 2026). 14 Dec 2026: a fix turn that found nothing to change
// waited for "the final check to run again on the test machine", which nothing ran, and the plan sat waiting.
const FIX_RECHECKS = "This request is the plan's one automatic fix after its final check failed, and the check runs again once " +
  "it is through: a wait would hold it there. If you changed nothing because the failure wasn't the change's (load, a time " +
  "limit, a flaky test), say why in your reply and report the plan finished (handoff with its revisions): its Review and " +
  "Deslop and the final check then run again, and a second failure leaves the plan waiting for you. Anything you need from " +
  "the person is a numbered question in your reply, which leaves the plan waiting for their answer whatever you report.";
/**
 * The automatic fix's own turns, which never wait (FIX_RECHECKS): the plan's implementation while its record says its
 * one automatic fix is used (`automaticFix: "used"`, 15 Dec 2026: the plan keeps it, not the request); not its Review
 * and Deslop, which waits with its Needs you questions, nor an AI-run check turn (`checks`), whose every outcome but
 * complete is the check's failure.
 */
const fixTurn = async (context, state, checks) => state.stage === "implementation" && state.planInvolved === true && !checks &&
  (await readPlanState(context).catch(() => null))?.automaticFix === "used";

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

// A completed current plan takes no continue or handoff: Senior's review reopens it first (the plan helper's reopen,
// which keeps it the current plan, active).
const reopenFirst = (plan) => plan?.status === "completed"
  ? "the plan is completed, so reopen it with the plan helper (it stays the current plan), then " : "";

/**
 * The refusal of a report that a plan is finished while it is still in Implementation: an item not built yet, or one
 * built and not yet proven (the owner, 9 Dec 2026: only proven things go to Review and Deslop). The turn hears which
 * items and how to prove each, and goes on building: the plan stays Building, its step implementation.
 * @param {import("./types.js").WorkPlanImplementation} step
 */
function unfinishedPlanRefusal(step) {
  const proven = step.built - step.unproven.length;
  const open = step.built < step.items ? ` Still - [ ]: ${openItems(step)}.` : "";
  const unproven = step.unproven.length ? ` Built, not yet proven: ${workPlanItemList(step.unproven)}.` : "";
  const message = `The plan stays in Implementation until every item is proven (- [x]): ${step.built} of ${step.items} built, ` +
    `${proven} proven.${open}${unproven} Build each item and half-tick it (- [~]); then ${PLAN_PROOF_HOW} Report handoff once ` +
    `every item is proven; report wait with numbered questions for an item that needs the person. ${PLAN_ITEMS_TOGETHER}`;
  return failure(message, open ? "vibe64_assistant_workflow_plan_items_open" : "vibe64_assistant_workflow_plan_items_unproven");
}

/**
 * A refused automatic step (the request's next turn): the request ends with why, and nothing starts it by itself
 * later; where its message may have left, its delivery stays uncertain for Check delivery, which never sends it twice.
 * @param {{ save: Function }} records
 */
async function settleRefused(records, context, state, error) {
  state.status = "complete";
  state.delivery = state.attemptedMessageId ? "uncertain" : "pending";
  state.error = error.message;
  await records.save(context, state);
}

/**
 * Finished work is saved when the chat's Automatically save changes is on now; Save itself runs after the lock, and
 * waits while a plan in the session is Checking, waiting or paused (planFinish.saveFinished). A plan archived as the
 * work finished (`planFinished`, its title `planTitle`) is followed by the plan queue there, saved or not.
 */
function saveAfter(context, state, planFinished = false, planTitle = "") {
  const save = savesAutomatically(context.session.metadata);
  return save || planFinished ? { context, state, save, planFinished, planTitle } : null;
}

/**
 * Refuses the outcome of an implementation turn on the active plan that changed the session's files and moved no item:
 * its items' marks, State and Checked lines (workPlanItemsKey) are as the turn found them, and a file's content changed
 * since (turnChangedFiles), against what the turn recorded when it started (`planTurn`, assistantRoutingDelivery). A
 * person's Save during the turn, and HEAD moved by Save or Update, change no file's content, so they are never the
 * turn's change. Continue, handoff and wait are refused alike, and Progress alone moves no item. A plan whose every
 * item is proven has nothing left to move, and a turn that recorded nothing (one started before this check) is not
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
    "work on, - [~] on each built item (then vibe64-helper plan check --item N, and - [x] once it passes), State: blocked: <why> " +
    "on one that needs the person; then report this outcome again.", "vibe64_assistant_workflow_plan_items_unmoved");
}

/**
 * Refuses the outcome of an implementation turn on the active plan in Implementation that ran the whole suite straight
 * in the shell (wholeSuiteRuns.js: the Stack's Verification command, or a runner given no files, found in the turn's
 * transcripts since it started): a plan's turns never run the whole Verification, and an item's own run is
 * `plan check --item N`.
 * The refusal names the command, once: the transcripts are read from where they end then, so the turn's next report
 * goes through unless it runs the whole suite again.
 * @param {object} context the routing context
 * @param {object} state the saved routing request
 * @param {{ involvesPlan: boolean, planReview: boolean, plan: object | null }} report
 * @param {{ turnShellRuns: { start: Function, wholeSuiteRuns: Function }, records: { save: Function } }} owners
 */
async function refuseWholeSuiteRun(context, state, { involvesPlan, planReview, plan }, { turnShellRuns, records }) {
  // Only what this turn ran counts: a turn that recorded no start is never read from the transcripts' beginning (11 Dec
  // 2026, daniela: a turn that only made a plan was refused for an earlier turn's npm test).
  if (!involvesPlan || planReview || state.stage !== "implementation" || assistantRunsWholeChecks(state) || !state.planTurn?.transcripts ||
      plan?.status !== "active" || workPlanStep(plan)?.step !== "implementation") return;
  const [run] = await turnShellRuns.wholeSuiteRuns(context, state.planTurn?.transcripts ?? null).catch(() => []);
  if (!run) return;
  state.planTurn = { ...state.planTurn, transcripts: await turnShellRuns.start(context).catch(() => null) };
  await records.save(context, state);
  throw failure(
    `This turn ran the whole suite in the shell (${run}) while the plan is in Implementation. A plan's turns never run ` +
    "the whole Verification: run an item's own tests with vibe64-helper plan check --item N, and report this outcome again.",
    "vibe64_assistant_workflow_whole_suite_run"
  );
}

/**
 * Refuses the outcome planning may not report: planning alone never authorises implementation (handoff). It may end
 * its request (complete): only a plan's Review and Deslop completes a plan, whatever a request reports (whs2, 10 Dec
 * 2026: asked to archive a plan already archived, planning could only report wait, and the chat looped on "Waits for
 * you: changing the plan" and Continue).
 * @param {object} state the saved routing request
 * @param {{ decision: string }} input the reported outcome
 */
function refusePlanningOutcome(state, input) {
  // The queued plan's first turn compares it with the code: it hands on to building it, or waits for the person.
  if (state.stage === QUEUED_START_STAGE && input.decision === "complete") {
    throw failure("A queued plan's first turn completes nothing: report handoff with the plan's revisions to build it, or ask " +
      "the person a numbered question and report wait.", "vibe64_assistant_workflow_queued_start_complete");
  }
  if (state.stage !== "planning" || input.decision !== "handoff") return;
  throw failure("Planning alone does not authorise implementation.", "vibe64_assistant_workflow_planning_outcome_refused");
}

/**
 * Why a turn ended without a report Vibe64 can act on, in its own words (10 Dec 2026: four causes read alike as "ended
 * without reporting how far it got", and neither the person nor the AI could tell which): the turn didn't complete, it
 * reported nothing, its report named another turn, or the plan or its Progress changed after the report.
 * @returns {{ summary: string, message: string }} the wait's short words (its `why`) and its message
 */
function endedWithoutReport(state, run, outcome, plan) {
  const turn = `The ${state.stage} turn`;
  if (run.state !== "completed") return { summary: `the AI's turn ${run.state || "stopped"}`, message: `${turn} ${run.state || "stopped"}.` };
  if (!outcome) return { summary: "the AI ended its turn without reporting", message: `${turn} ended without reporting how far it got.` };
  if (outcome.turnId !== state.turnId) {
    return { summary: "the AI's report named another turn", message: `${turn} ended, and its report named another turn.` };
  }
  const changed = (plan?.revision || null) !== outcome.planRevision ? "the plan" : "the plan's Progress";
  return {
    summary: `${changed} changed after the AI's report`,
    message: `${turn} ended after ${changed} changed since its report, so the report no longer says where it got.`
  };
}

// What a request reporting the plan's revisions hears while the plan isn't its to move: the person paused it, or it waits
// for the person, and only their own Resume or message carries it on (15 Dec 2026).
const PAUSED_REPORT = "The plan is paused: only the person's Resume carries it on. Report this request's outcome without " +
  "the plan's revisions, and tell the person so: never say the plan's next step runs.";
const waitingReport = (waiting, at) => `This chat's plan is waiting for the person (${waiting?.why || "waiting"}${at ? `, ` +
  `since ${at}` : ""}): only their own next message carries it on. Report this request's outcome without the plan's ` +
  "revisions, and never say the plan's next step runs.";

/**
 * Whether the plan's record says its final check runs (checkingNow: paused or not, as Pause lets a running check finish)
 * and was written before `since` (an ISO time; "" is never).
 */
async function checkingBefore(context, since) {
  const planState = await readPlanState(context);
  return checkingNow(planState) && (planState.at || "") < (since || "");
}

/**
 * Refuses a report of the plan's own (its revisions) from a request that isn't the plan's, while the plan waits for the
 * person (Colleague's, another session's) or is paused (a message the person sent meanwhile): that request is its own,
 * whatever its report names, and only the person's own message or Resume carries the plan on (15 Dec 2026). Answered ok,
 * such a report moved nothing, and the AI told the person the plan went on (10 Dec 2026, whs2: three reports were
 * answered ok while Plan A stayed stopped, and the AI said Vibe64's Review and Deslop was running). The plan's own turn
 * that ran as the person paused it still reports (worksPlan).
 * @returns {Promise<boolean>} whether the request is not the plan's now, so its report involves no plan
 */
async function refuseHeldReport(context, state, input, resumes) {
  const planState = await readPlanState(context).catch(() => null);
  const planNow = planRunState(planState);
  const held = planNow === "waiting" || planNow === "paused" && !await worksPlan(context, state);
  if (held && input.expectedRevision !== undefined && !resumes) {
    if (planNow === "paused") throw failure(PAUSED_REPORT, "vibe64_assistant_workflow_plan_paused");
    throw failure(waitingReport(planState.waiting, planState.at), "vibe64_assistant_workflow_plan_waiting");
  }
  return held;
}

/**
 * Ends the request that worked the plan, and nothing starts after it: the person paused the plan as its turn ran
 * (decision point 2: the plan keeps its phase, and Resume carries it on), or their Stop already left it waiting
 * (assistantRoutingCancellation.js).
 */
async function endPlanRequest(records, context, state) {
  endWithPlan(state);
  await records.save(context, state);
}

/**
 * The person's message that carried on a plan whose next step is its final check, answered first (admission's
 * `checkAfterAnswer`), ended: once its turn completed, the check runs, as after the plan's Review and Deslop; a turn that
 * didn't complete leaves the plan waiting for the person (a question already did), and a paused plan starts nothing.
 * @returns {Promise<object | null>} what beginPlanCheck answered, for the turn's end to run
 */
async function checkAfterAnswer({ planChecks, records }, context, state, run, paused) {
  delete state.checkAfterAnswer;
  if (paused) {
    await endPlanRequest(records, context, state);
    return null;
  }
  if (run.state !== "completed") {
    const message = `The answer before the plan's final check ${run.state || "stopped"}: your next message runs the check.`;
    await planChecks.waitWithRequest(context, state, planWaiting({ kind: "ended", message }));
    return null;
  }
  Object.assign(state, { workflow: true, stage: "implementation", reason: "implementation" });
  return planChecks.beginPlanCheck(context, state);
}

/**
 * Whether the request's turn ended with its final reply: its own chat entry, then each later one that a steer of it or
 * no user message starts, up to any other message, holds an answer of the AI's.
 * @param {{ readConversationTail: Function }} store
 * @param {string} sessionId
 * @param {object} state the request
 */
async function finalReplyConfirmed(store, sessionId, state) {
  const steered = (state.steering || []).map(({ messageId }) => messageId);
  const entries = await store.readConversationTail(sessionId, { userLimit: 2 + steered.length });
  const own = entries.findIndex(turn => turn.user?.messageId === (activeMessage(state).messageId || state.messageId));
  const other = entries.findIndex((turn, index) => index > own && turn.user && !steered.includes(turn.user.messageId));
  return own >= 0 && entries.slice(own, other < 0 ? undefined : other).some(turn => turn.assistant?.text?.trim());
}

/**
 * What a plan's turn that ended without a report after the person's message (its report made stale by their steer, or
 * the person's own turn the request took, takePersonsTurn) counts as: continue, at the plan as it is, so its step goes
 * on (item 31: a message never stops a plan). It reported nothing, so it moves no count of turns without progress.
 * @param {object} state the saved routing request
 * @param {{ revision?: string, progressRevision?: string } | null} plan the plan as the turn ended
 */
const steeredContinue = (state, plan) => ({
  decision: "continue",
  progress: false,
  explanation: "The person's message came after the turn's report.",
  turnId: state.turnId,
  planRevision: plan?.revision || null,
  progressRevision: plan?.progressRevision || null
});

/**
 * The report a turn made before the person's steers made it stale (joinSteering), when nothing goes on with its step: a
 * turn working no plan that answered them and made no newer report keeps it (22 Dec 2026: an Auto chat's finished turn
 * answered questions after its handoff and ended "The implementation turn ended without reporting how far it got.").
 */
function keptSteeredReport(state, run, works) {
  return !works && !state.stopped && run.state === "completed" && state.steeredOutcome?.turnId === state.turnId
    ? state.steeredOutcome : null;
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
 *   final check; null: an AI turn runs it
 * @param {(context: object, state: object) => Promise<void>} [dependencies.continueQueuedStart] the plan queue's start of
 *   a queued plan's first turn once the turn that queued it ends (assistantRoutingPlanQueue.js)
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
  continueQueuedStart
}) {
  /**
   * The lock for what follows a Main chat turn, which is never lost to a busy lock, whoever holds it: it queues again
   * until it runs or routing closes, as it does behind a Save or Update, so nothing waits for a page to reconcile the
   * request. A temporary chat's turn end retries a busy lock itself (temporaryConversationLifecycle.js).
   */
  async function exclusiveAtTurnEnd(sessionId, options, operation) {
    for (;;) {
      try {
        return await exclusiveAfterWrites(sessionId, options, operation);
      } catch (error) {
        // Only Main chat's routing allows Auto.
        if (error?.code !== "vibe64_agent_write_mode_busy" || !routingState.allowAuto || admission.isClosing()) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, TURN_END_RETRY_MS));
    }
  }

  const settleRefusedStep = (context, state, error) => settleRefused(records, context, state, error);

  // What follows a turn an interruption ended: its red entry, then its resume after an orderly restart, or its end with
  // the reason, a plan waiting for the person (assistantRoutingInterruptions.js).
  const interruptions = createAssistantRoutingInterruptions({ records, delivery, exclusiveAfterWrites, serverRun, logger });
  const { interruptionOf, afterInterruption, resumeUnsent, stopUnrecovered } = interruptions;
  // A turn's request handed on to the turn that may do it (assistantRoutingHandoffs.js).
  const handoffs = createAssistantRoutingHandoffs({
    records,
    delivery,
    agent,
    exclusiveAfterWrites,
    settleRefusedStep,
    serverRun,
    continueQueuedStart
  });
  // The plan's final check, Checking, and the wait for the person that ends a plan's request (assistantRoutingPlanChecks.js).
  const planChecks = createAssistantRoutingPlanChecks({
    records,
    delivery,
    planFinish,
    exclusiveAtTurnEnd,
    checkRunner,
    settleRefusedStep,
    agent,
    serverRun,
    reviewFirst,
    logger,
    routingState
  });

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
      const waitsFor = typeof input.waitsFor === "string" ? input.waitsFor.trim().replace(/\.+$/u, "") : "";
      if (input.decision === "wait" ? !waitsFor || waitsFor.length > WAITS_FOR_MAX || /[\r\n]/u.test(waitsFor) : input.waitsFor !== undefined) {
        throw failure(WAIT_UNNAMED, "vibe64_assistant_workflow_wait_unnamed");
      }
      // A plan change made while the plan is being implemented hands the implementation back once it is saved.
      const resumes = state.stage === "planning" && state.resumeImplementation === true && input.decision === "handoff";
      if (!resumes) refusePlanningOutcome(state, input);
      const held = await refuseHeldReport(context, state, input, resumes);
      const involvesPlan = !held && (resumes || input.expectedRevision !== undefined || state.planInvolved);
      // The AI's turn that runs the plan's final check, without a host runner: complete is its pass, any other its failure.
      const checks = assistantRunsWholeChecks(state);
      if (input.decision === "wait" && await fixTurn(context, state, checks)) throw failure(FIX_RECHECKS, "vibe64_assistant_workflow_fix_rechecks");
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
      const finishReport = !checks && involvesPlan && reportsPlanFinished(state) && plan?.status === "active" &&
        (input.decision === "handoff" || input.decision === "complete" && assistantWorkflowRole(state) === "senior");
      const decision = finishReport ? "handoff" : input.decision;
      // Only Senior completes work in Auto; a direct chat's agent completes only work that changed no files and
      // involves no plan, and Senior's review of a plan completes it.
      if (decision === "complete" && assistantWorkflowRole(state) !== "senior" && !checks) {
        if (state.mode === "auto") throw failure("Only Senior can complete the work.", "vibe64_assistant_workflow_completion_senior_only");
        if (involvesPlan && !planReview) {
          throw failure("Only the plan's Review and Deslop completes a plan: leave it active and report handoff once its work is finished.", "vibe64_assistant_workflow_plan_handoff_required");
        }
      }
      // The server, not the marks alone, decides that a plan is finished: every item proven, on the code as it is now.
      const open = finishReport ? workPlanStep(plan) : null;
      if (open?.step === "implementation") throw unfinishedPlanRefusal(open);
      if (finishReport) await refuseStaleChecks(context, context.session, plan);
      await refuseUnmovedPlan(context, state, { involvesPlan, planReview, decision, plan });
      await refuseWholeSuiteRun(context, state, { involvesPlan, planReview, plan }, { turnShellRuns, records });
      // The plan's Review and Deslop is Done once the plan is completed: every item proven, then completed with the plan
      // helper, the plan agreed as the turn found it. A change of its wording or items in the same turn is a plan change
      // the turn reports first (continue, or handoff for rework), so the next turn reviews the plan as it then stands. A
      // review that completed the plan it changed reopens it first, since a completed plan takes neither (PR-C02JR2DT).
      if (planReview && involvesPlan && decision === "complete" && state.workPlan && workPlanScope(plan.text) !== workPlanScope(state.workPlan.text)) {
        const message = "The plan changed during this Review and Deslop (its wording or items): " + reopenFirst(plan) +
          "report continue to review it as it now stands, or handoff for rework, then verify every item and explicitly " +
          "complete it in a later turn.";
        throw failure(message, "vibe64_assistant_workflow_plan_changed_in_review");
      }
      if (planReview && involvesPlan && decision === "complete" && plan.status !== "completed") {
        const message = "The plan's Review and Deslop is Done once the plan is completed: full-tick every item your review " +
          "proves, complete the plan with the plan helper, then report complete with the returned revisions. If the plan " +
          "changed (new items) or needs rework, move those items back and report handoff.";
        throw failure(message, "vibe64_assistant_workflow_plan_incomplete");
      }
      if (involvesPlan && !checks && decision !== "complete" && plan.status !== "active") {
        const reopen = planReview && plan.status === "completed"
          ? " It is completed: reopen it with the plan helper (it stays the current plan), then report again." : "";
        throw failure(`The involved plan is no longer active.${reopen}`, "vibe64_assistant_workflow_plan_inactive");
      }
      // A report never starts the plan: a turn that only made it reports on it too (11 Dec 2026, daniela: a Senior chat's
      // new plan, waiting for approval, was taken for Building and stopped as its turn ended). The person's Implement
      // plan or Resume starts it, or the turn they asked in chat: plan start, or its first built tick.
      state.planInvolved = involvesPlan;
      state.workPlan = involvesPlan ? plan : null;
      state.outcome = {
        decision,
        explanation: input.explanation.trim(),
        ...(decision === "wait" ? { waitsFor } : {}),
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
   * The plan's Review and Deslop, Building's last step: once a turn that may report its plan finished
   * (reportsPlanFinished) reported it with every item proven (recordOutcome refuses the report before), one Senior turn
   * reviews and deslops the plan's changes, proves each item and completes the plan; its final check follows
   * (assistantRoutingPlanChecks.js), so the check proves the reviewed code. Where it can't start by itself (a chat
   * without automatic steps, a request that doesn't review its plan: a lesson's, a goal's or Fix it with AI's, or a
   * goal running) the plan waits for the person there, and their next message starts it; so does a refused delivery.
   * @returns {Promise<void>}
   */
  async function startPlanReview(context, state, plan) {
    Object.assign(state, { planReview: true, planInvolved: true, workPlan: plan });
    if (!routingState.allowAuto || state.reviewsPlan !== true ||
        assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) {
      await planChecks.waitWithRequest(context, state, planWaiting({
        kind: "ended",
        why: "its Review and Deslop needs your message to start",
        message: "Every item is proven. Its Review and Deslop doesn't start by itself in this chat: your next message starts it."
      }));
      return;
    }
    await records.prepareFollowup(context, state, "review");
    state.status = "working";
    await records.save(context, state);
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await planChecks.refusedStep(context, state, error);
    }
  }

  /**
   * A plan an earlier editor sent to its check before its Review and Deslop completed it (stage implementation, the
   * plan still active): the plan is Building again and that review runs (startPlanReview), so the check that follows
   * proves the reviewed code; the earlier check's fields go with it. A paused plan starts no review: Resume does.
   */
  async function reviewFirst(context, state, plan) {
    delete state.planVerification;
    delete state.wholeChecks;
    await records.recordPhase(context, "building");
    if ((await readPlanState(context).catch(() => null))?.on === false) return endPlanRequest(records, context, state);
    await startPlanReview(context, state, plan);
  }

  /**
   * A turn's end, then the plan's final check that end began (its Review and Deslop completed the plan), run to its end
   * on the host's runner.
   */
  async function afterTurn(sessionId, payload, routingOptions) {
    await planChecks.runPlanCheck(sessionId, await endOfTurn(sessionId, payload, routingOptions));
  }

  /**
   * What a turn's end decides, and all that follows it but the plan's final check that end began, which it answers for
   * its caller to run: a turn's end (afterTurn) runs it to its end, and reconcile starts it and never waits for it.
   * @returns {Promise<object | null>} what beginPlanCheck answered, or null
   */
  async function endOfTurn(sessionId, payload, routingOptions) {
    const run = payload?.payload?.agentRun;
    if (!run || run.active) return null;
    let completed;
    let checking = null;
    // Whether the request held messages that joined the plan and no turn received yet: only then does anything answer
    // them after the lock (answerJoined), so an ordinary turn's end takes the routing lock once.
    let joined = false;
    // The turn's own request settles first; then a final check that failed beside this turn starts what it owes.
    const endTurn = async context => {
      const key = records.keyFor(sessionId, context);
      if (admission.isClosing() || routingState.running.has(key)) return;
      const state = await read(context.runtime.store, sessionId);
      joined = Boolean(state?.steering?.some((entry) => entry.unanswered));
      // Nothing is decided again at a turn's end but that turn's own request: a request another turn came before, or
      // one the person stopped, has already ended.
      if (!state || state.status !== "working" || state.delivery !== "accepted") return;
      if (!routingState.allowAuto && state.mode === "auto") {
        state.status = "complete";
        state.error = "Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.";
        await records.save(context, state);
        return;
      }
      if (!state.turnId) {
        // An inspection that fails decides nothing; the request still ends, never stays working.
        const receipt = await agent.inspectMessageAdmission(sessionId, {
          messageId: activeMessage(state).messageId || state.messageId,
          threadId: state.threadId
        }, context).catch(() => null);
        if (receipt?.admission === "accepted") state.turnId = receiptTurnId(receipt);
      }
      if (!state.turnId) {
        state.status = "complete";
        state.error = "The AI's turn for this request could not be confirmed. Send a message to go on.";
        await records.save(context, state);
        return;
      }
      if (state.turnId !== (run.providerTurnId || run.turnId)) return;
      // A turn that handed its request on (a plan change only Senior may make, or an action a turn that may only answer
      // or plan was asked for) makes it that handoff's next turn, unless the person stopped it or the turn did not complete.
      if (await handoffs.continueHandedOn(context, state, run)) return;
      // A step of a plan this turn ended (it archived the plan, as the person asked, say) ends with it: nothing resumes it.
      if (await planFinish.endedWithPlan(context, state)) return;
      const interruption = await interruptionOf(state, run);
      if (interruption && await afterInterruption(sessionId, context, state, interruption)) return;
      // Whether this request works the chat's plan, as the plan's state says (worksPlan): read once, as the turn ended.
      const works = await worksPlan(context, state);
      // Decision point 2 (15 Dec 2026): Vibe64 goes on with a plan only while the person has it on (endPlanRequest); why
      // the plan waits (a question, an unfinished turn) is still recorded.
      const paused = works && (await readPlanState(context).catch(() => null))?.on === false;
      if (!state.workflow && state.stage !== "planning" && !works) {
        state.status = "complete";
        await records.save(context, state);
        return;
      }
      // A turn that ends asking the person something ends its request, whatever outcome was reported, also when the AI
      // added a short message after its questions: their reply is the next request. The tail holds every message since
      // the person's latest one, as far as the lookback can read. A plan this turn worked waits for the person's answer,
      // which carries it on.
      if (!state.stopped && run.state === "completed" && assistantReplyAsksPerson(latestAssistantQuestionsAwaitingUserReply(
        await context.runtime.store.readConversationTail(sessionId, { userLimit: 1 })
      ))) {
        if (works) {
          await planChecks.waitWithRequest(context, state, planWaiting({ kind: "question", message: NEEDS_ANSWER }));
          return;
        }
        // Ended, its AI's question is the person's to answer: the session needs them (sessionWaitsForPerson).
        Object.assign(state, { status: "complete", awaitingAnswer: true });
        await records.save(context, state);
        return;
      }
      if (state.checkAfterAnswer === true && works) {
        checking = await checkAfterAnswer({ planChecks, records }, context, state, run, paused);
        return;
      }
      let outcome = state.outcome;
      // A turn whose report the person's steer made stale, or the person's own turn (takePersonsTurn), ended without one.
      const goesOn = works && !state.stopped && run.state === "completed" && !outcome && state.reportSteered === state.turnId;
      // The AI's turn that ran the plan's final check, without a host runner: its report is the check's result. One that
      // goes on (goesOn) runs the check again, unless the person paused the plan: then it ended without a result.
      if (assistantRunsWholeChecks(state) && works) {
        const reported = !state.stopped && run.state === "completed" && outcome?.turnId === state.turnId ? outcome : null;
        delete state.reportSteered; delete state.steeredOutcome;
        if (goesOn && !paused) checking = await planChecks.beginPlanCheck(context, state);
        else completed = await planChecks.checkTurnEnded(context, state, reported);
        return;
      }
      // A direct chat's implementation turn that ends without reporting is an ordinary reply: nothing follows it.
      if (state.mode !== "auto" && state.stage === "implementation" && !state.stopped && run.state === "completed" &&
          outcome?.turnId !== state.turnId && !works) {
        state.status = "complete";
        await records.save(context, state);
        return;
      }
      const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
      // The plan's Review and Deslop completed the plan, which only it can (vibe64_work_plan_review_completes), and its final
      // reply is there: its final check runs, then Vibe64 archives the plan and saves the work, whatever came after the
      // turn's report. The plan's own state decides (the owner, 11 Dec 2026, choosing it over item 31 for a completed
      // plan): public's "general" answered "Are you doing anything right now?" after its review's report, which went stale,
      // and the whole review ran again before the final check.
      if (assistantRunsPlanReview(state) && !state.stopped && run.state === "completed" && plan?.status === "completed" &&
          await finalReplyConfirmed(context.runtime.store, sessionId, state)) {
        if (paused) await endPlanRequest(records, context, state);
        else checking = await planChecks.beginPlanCheck(context, state);
        return;
      }
      // Its step goes on with a turn that reads the steer, the step as prepared (a refused step's next stage included).
      if (goesOn) outcome = steeredContinue(state, plan);
      outcome ||= keptSteeredReport(state, run, works);
      delete state.reportSteered; delete state.steeredOutcome;
      if (state.stopped || run.state !== "completed" || !outcome || outcome.turnId !== state.turnId ||
          (plan?.revision || null) !== outcome.planRevision || (plan?.progressRevision || null) !== outcome.progressRevision) {
        // A turn of the plan that ended without finishing leaves the plan waiting for the person, saying which way: their
        // next message carries it on. The person's Stop already did (assistantRoutingCancellation.js, its one owner).
        // Any other request ends with why: the person's next message goes on.
        const ended = state.stopped ? null : endedWithoutReport(state, run, outcome, plan);
        if (works) {
          if (ended) await planChecks.waitWithRequest(context, state, planWaiting({ kind: "ended", why: ended.summary, message: ended.message }));
          else await endPlanRequest(records, context, state);
          return;
        }
        state.status = "complete";
        if (ended) state.error = `${ended.message} Send a message to go on.`;
        else delete state.error;
        await records.save(context, state);
        return;
      }
      // A report beside a plan that waits outside the chat is the AI's latest word on that wait (outsideWaitAfter).
      if (!works) await records.replaceOutsideWait(context, outsideWaitAfter(outcome));
      if (outcome.decision === "complete") {
        if (!await finalReplyConfirmed(context.runtime.store, sessionId, state)) {
          state.status = "complete";
          state.error = "The work finished, but its final explanation was not confirmed.";
          await records.save(context, state);
          return;
        }
      }
      if (outcome.decision === "complete") {
        // A plan found completed but not archived (an earlier archive failed) is archived at once, and the request ends
        // with it: only the plan's Review and Deslop completes a plan (vibe64_work_plan_review_completes).
        const archives = plan?.status === "completed";
        if (archives && !await planFinish.archiveCompletedPlan(context, state, plan)) return;
        if (archives) endWithPlan(state);
        state.status = "complete";
        await records.save(context, state);
        // A finished review is saved last; an answer or work that changed no files is not. A plan archived here is
        // finished as finishPlan finishes one, whatever the stage: saved, and followed by the plan queue.
        if (state.stage === "review" || archives) completed = saveAfter(context, state, archives, plan?.title);
        return;
      }
      // The AI reported it waits, asking nothing (a question waits above): the plan waits for what the report names, in
      // the AI's words ("Waiting for: <what>"), and the person's next message carries it on (shared/planState.js, waiting
      // kind "outside"; 11 Dec 2026, sas geoff: a "wait" stopped the plan as "ended", and nothing said how it went on).
      if (outcome.decision === "wait" && works) {
        await planChecks.waitWithRequest(context, state, planWaiting({ kind: "outside", why: outcome.waitsFor, message: outcome.explanation }));
        return;
      }
      // The AI's "wait" ends its request: its reply says what it needs, and the person's next message goes on. Nothing
      // waits for a Continue that would only bring the same answer (whs2, 10 Dec 2026: "Waits for you: changing the
      // plan", Continue, the same reply, again).
      if (outcome.decision === "wait") {
        state.status = "complete";
        await records.save(context, state);
        await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
        return;
      }
      // A turn that reported nothing after the person's message (goesOn) moves no count: their message never stops a plan.
      if (!goesOn) state.stalledTurns = outcome.progress ? 0 : (state.stalledTurns || 0) + 1;
      const stalled = state.stalledTurns >= 2 ? "Two turns reported no progress. Send a message to go on." : "";
      if (stalled && works) {
        await planChecks.waitWithRequest(context, state, planWaiting({ kind: "stalled", message: `Two turns reported no progress: ${outcome.explanation}` }));
        return;
      }
      // Everything after this goes on with the plan (its Review and Deslop, its next turn): never while it is paused.
      if (paused) return endPlanRequest(records, context, state);
      // A plan its implementing turn reported finished goes to its Review and Deslop (recordOutcome refused the report
      // while an item was open or not yet proven), Building's last step, a fix after a failed final check included: the final check
      // follows the review, so it proves the reviewed code.
      if (outcome.decision === "handoff" && state.stage === "implementation" && state.planInvolved && reportsPlanFinished(state) &&
          plan?.status === "active" && workPlanStep(plan)?.step === "review") {
        await startPlanReview(context, state, plan);
        return;
      }
      if (stalled) {
        state.status = "complete";
        state.error = stalled;
        await records.save(context, state);
        return;
      }
      let nextStage = state.stage;
      if (outcome.decision === "handoff" && state.stage === "planning") {
        // Senior saved a change to the plan being implemented: the implementation goes on, Junior's in Auto.
        nextStage = "implementation";
        Object.assign(state, { resolvedMode: "junior", reason: "implementation", workflow: true, review: true, planInvolved: true });
      } else if (outcome.decision === "handoff" && state.stage === QUEUED_START_STAGE) {
        // The queued plan's first turn compared it with the code: it is built as Implement plan builds a plan.
        nextStage = "implementation";
        Object.assign(state, queuedPlanBuilds(state));
      } else if (outcome.decision === "handoff" && assistantRunsPlanReview(state)) {
        // The plan's Review and Deslop is the one review that sends rework back: to implementation, Junior's in Auto,
        // the same agent's otherwise.
        nextStage = "implementation";
        Object.assign(state, { reason: "implementation", ...(state.mode === "auto" ? { resolvedMode: "junior" } : {}) });
      } else if (outcome.decision === "handoff") {
        // Any other handoff reports the request finished, a review's as an implementation's (16 Dec 2026: a fix request
        // Router read as a review was fixed and reported, then bounced to "Returning to Junior for rework" and a second
        // turn), saved when Automatically save changes is on.
        state.status = "complete";
        await records.save(context, state);
        await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
        completed = saveAfter(context, state);
        return;
      }
      await records.prepareFollowup(context, state, nextStage);
      if (nextStage === "implementation") delete state.resumeImplementation;
      state.status = "working";
      await records.save(context, state);
      await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
      try {
        await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      } catch (error) {
        // A plan's next turn that can't start leaves the plan waiting for the person, unless its message may have left.
        if (works) await planChecks.refusedStep(context, state, error);
        else await settleRefusedStep(context, state, error);
      }
    };
    await exclusiveAtTurnEnd(sessionId, routingOptions, async context => {
      await endTurn(context);
      if (!admission.isClosing() && !routingState.running.has(records.keyFor(sessionId, context))) {
        await planChecks.owedAtTurnEnd(context);
      }
    });
    // Under the lock, a final check a turn of the person's ran beside starts what it owes (its automatic fix or report
    // turn) once that turn has ended. After the lock: messages that joined the plan and that no turn of it will receive
    // now are answered first (admission's answerJoined), then finished work's automatic save. A turn that began the
    // plan's final check has neither: that check is its caller's to run (`checking`).
    if (joined) await admission.answerJoined(sessionId, routingOptions);
    await planChecks.afterCheck(sessionId, completed);
    return checking;
  }

  async function reconcile(sessionId, options) {
    let outcome;
    let checking = null;
    await exclusive(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || routingState.running.has(records.keyFor(sessionId, context))) return;
      // An earlier server still running (a brief overlap at restart) owns what it sent; a later reconcile settles it.
      if (await serverRun.isRunning(state.serverRunId || "")) return;
      if (state.helper) {
        try {
          await records.cleanupHelper(context, state);
          state.helper = null;
        } catch (error) {
          state.status = "complete";
          state.error = error.message;
          await records.save(context, state);
          return;
        }
        await records.save(context, state);
      }
      // The plan's final check on the host's runner: this server runs it now, or an earlier one did. Only an orderly
      // restart (a planned stop or an update) keeps the plan's state, so its check runs again from the start; after a
      // crash the plan waits for the person, and nothing runs until their next message (a check that crashed the editor
      // must never rerun itself in a loop).
      if (state.status === "working" && state.planVerification?.status === "running" && !assistantRunsWholeChecks(state) && !state.stopped) {
        if (records.checkRunning(context) || (state.serverRunId || "") === serverRun.id) return;
        const ended = await serverRun.endOf(state.serverRunId || "");
        if (!ended || restartResumes(ended.cause)) {
          checking = await planChecks.beginPlanCheck(context, state);
        } else {
          await planChecks.waitWithRequest(context, state, planWaiting({
            kind: "interrupted",
            why: CHECK_INTERRUPTED,
            message: "The editor stopped unexpectedly while the plan's final check ran: your next message runs it again."
          }));
        }
        return;
      }
      // A plan left Checking that no check runs or resumes: a message replaced the check's request (E81), then the
      // editor that ran the check ended. A request that owns its check (resumed above, or an AI turn's) and a check
      // this server runs keep it, as does a record this server wrote (its check's end may be waiting for this lock).
      // For a record older than this server, how the editor before this one ended decides (the record names no run),
      // as for a check its request owns: after an orderly restart the host's runner runs the check again from the
      // start, beside the message's request (planChecks.checkAgain; 10 Dec 2026, the plan stopped and waited for the
      // person); after a crash, or without a host runner, the plan waits for the person, never rerun by itself. A Checking
      // record never outlives its check.
      if (state.planVerification?.status !== "running" && !records.checkRunning(context) &&
          await checkingBefore(context, serverRun.startedAt)) {
        const ended = await serverRun.previousEnd();
        if (checkRunner && (!ended || restartResumes(ended.cause))) {
          checking = await planChecks.checkAgain(context, state);
        } else {
          await records.waitForPerson(context, planWaiting({
            kind: "interrupted",
            why: CHECK_INTERRUPTED,
            message: "The plan's final check stopped when Vibe64 restarted: your next message runs it again."
          }));
        }
      }
      if (["sending", "uncertain"].includes(state.delivery) && state.attemptedMessageId &&
          await context.runtime.store.conversationMessageIdExists(sessionId, state.attemptedMessageId)) {
        state.delivery = "accepted";
        state.status = state.stopped ? "complete" : "working";
        if (!state.stopped) delete state.error;
        await records.save(context, state);
      }
      // A request left preparing or sending ended with the run that sent it, or (in this run) with an error. A request
      // that ended (a resume that couldn't be sent stopped its plan, say) keeps the delivery its send left, yet has
      // nothing left to send: what ended it decided it, once, and no second path marks its message failed or sends it
      // again (10 Dec 2026).
      const leftSending = state.status !== "complete" && ["routing", "sending"].includes(state.delivery);
      if (leftSending) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        state.status = "complete";
        state.error = state.attemptedMessageId
          ? "Delivery was interrupted. Check delivery before sending it again."
          : "Preparation was interrupted. Send a message to go on.";
        await records.save(context, state);
      }
      const savedToSend = state.status === "working" && state.delivery === "pending" && state.followup && !state.attemptedMessageId;
      if ((leftSending || savedToSend) && !state.stopped && (state.serverRunId || "") !== serverRun.id &&
          await resumeUnsent(sessionId, context, state)) {
        return;
      }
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
          state.status = "complete";
          state.error = "The assistant stopped before this request finished. Send it again if it is unfinished.";
          await records.save(context, state);
        }
      }
    });
    // The ended turn's end first, which resumes an interrupted turn at once; then the final check run again, and one
    // that turn's end began (a Review and Deslop that completed the plan, whose end the editor before never decided),
    // start whatever that end did, as the person's Resume starts its check (planChecks.startPlanCheck). Reconcile never
    // waits for either to end: restart recovery goes on to the next session at once.
    let begun = null;
    try {
      if (outcome) begun = await endOfTurn(sessionId, { payload: { agentRun: outcome } }, options);
    } finally {
      planChecks.startPlanCheck(sessionId, checking);
      planChecks.startPlanCheck(sessionId, begun);
    }
  }

  return Object.freeze({
    recordOutcome,
    handPlanToSenior: handoffs.handPlanToSenior,
    handActionOn: handoffs.handActionOn,
    startPlan: handoffs.startPlan,
    afterTurn,
    reconcile,
    stopUnrecovered,
    beginPlanCheck: planChecks.beginPlanCheck,
    startPlanCheck: planChecks.startPlanCheck,
    refusedStep: planChecks.refusedStep,
    exclusiveAtTurnEnd
  });
}

export {
  FIX_RECHECKS,
  NEEDS_ANSWER,
  PAUSED_REPORT,
  createAssistantRoutingOutcomes,
  waitingReport
};
