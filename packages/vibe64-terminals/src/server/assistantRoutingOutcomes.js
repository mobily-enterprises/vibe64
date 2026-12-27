import { PLAN_PROOF_HOW, workPlanItemList, workPlanItemsKey, workPlanScope, workPlanStep } from "../shared/assistantWorkPlan.js";
import { planRunState, planWaiting } from "../shared/planState.js";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { turnChangedFiles } from "./planSourceChanges.js";
import {
  assistantGoalIsActive,
  assistantRoutingOutcomeNotice,
  assistantRunsPlanReview
} from "@local/vibe64-runtime/shared/assistantRouting";
import {
  assistantReplyAsksPerson, assistantWordsSincePerson, latestAssistantQuestionsAwaitingUserReply
} from "@local/vibe64-runtime/shared/conversationQuestions";
import {
  QUEUED_START_STAGE,
  outcomeMismatch,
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
import { NO_CHECK_RUNNER, refuseStaleChecks } from "./planItemChecks.js";
import { limitWaitOf, restartResumes } from "./turnInterruptions.js";
import { checkingNow, createAssistantRoutingPlanChecks } from "./assistantRoutingPlanChecks.js";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import {
  REQUEST_ENDED, REQUEST_OPEN, decidedStep, moveRequest, requestIsOpen, requestReports
} from "@local/vibe64-runtime/shared/assistantRequestState";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import { isPassRequest } from "./passRequests.js";
import { strayPassRun } from "./passRequestAdmission.js";
import { readPassCheck } from "./passCheckState.js";
import { NO_PASS_CHECK_WAKE } from "./passCheckWake.js";
import { NO_PASS_CONVERSATION_ZAP } from "./passConversationZap.js";
import { createPassRunSteps } from "./passRunSteps.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */
/** @typedef {import("./types.js").AssistantRoutingPlanFinish} AssistantRoutingPlanFinish */

// Why a plan waits once the editor stopped during its final check (a crash, or a Checking record no check runs).
const CHECK_INTERRUPTED = "Vibe64 stopped during the final check";
// The engine's words for a turn of this run whose end never arrived, its reported step left for no turn to act on: the
// red entry reads "The AI engine stopped at <time>: <these words>." (reconcile).
const LOST_TURN_END = "it runs no turn now, and this turn's end never reached Vibe64";
// A turn's end waits this long between tries for a lock another operation holds, so the tries never spin.
const TURN_END_RETRY_MS = 250;
// How long the page's reconcile (`skipWhenBusy`) waits for the session's lock before it leaves the settling to a later
// reconcile: past a brief holder, never behind a Save, a history retirement or a conversation replacement.
const SKIPPING_LOCK_WAIT_MS = 500;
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
const fixTurn = async (context, state, checks) => state.stage === "implementation" && !checks && (isPassRequest(state)
  ? (await readPassCheck(context).catch(() => null))?.automaticFix === "used"
  : state.planInvolved === true && (await readPlanState(context).catch(() => null))?.automaticFix === "used");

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
  moveRequest(state, "refuse");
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
 * Refuses the outcome of an implementation turn on the active plan in Implementation, or of a pass request's (`pass`),
 * that ran the whole suite straight in the shell (wholeSuiteRuns.js: the Stack's Verification command, or a runner
 * given no files, found in the turn's transcripts since it started): a plan's turns never run the whole Verification,
 * and an item's own run is `plan check --item N`; a pass's never do either, as Vibe64 runs it as the run's final check.
 * The refusal names the command, once: the transcripts are read from where they end then, so the turn's next report
 * goes through unless it runs the whole suite again.
 * @param {object} context the routing context
 * @param {object} state the saved routing request
 * @param {{ involvesPlan: boolean, planReview: boolean, plan: object | null, pass?: boolean }} report
 * @param {{ turnShellRuns: { start: Function, wholeSuiteRuns: Function }, records: { save: Function } }} owners
 */
async function refuseWholeSuiteRun(context, state, { involvesPlan, planReview, plan, pass = false }, { turnShellRuns, records }) {
  // Only what this turn ran counts: a turn that recorded no start is never read from the transcripts' beginning (11 Dec
  // 2026, daniela: a turn that only made a plan was refused for an earlier turn's npm test).
  const building = pass || involvesPlan && plan?.status === "active" && workPlanStep(plan)?.step === "implementation";
  if (!building || planReview || state.stage !== "implementation" || assistantRunsWholeChecks(state) || !state.planTurn?.transcripts) return;
  const [run] = await turnShellRuns.wholeSuiteRuns(context, state.planTurn?.transcripts ?? null).catch(() => []);
  if (!run) return;
  state.planTurn = { ...state.planTurn, transcripts: await turnShellRuns.start(context).catch(() => null) };
  await records.save(context, state);
  const message = pass
    ? `This turn ran the whole suite in the shell (${run}) while the pass runs. A pass's turns never run the whole ` +
      "Verification: Vibe64 runs it on a test machine as the run's final check. Run the focused tests of what you changed, " +
      "and report this outcome again."
    : `This turn ran the whole suite in the shell (${run}) while the plan is in Implementation. A plan's turns never run ` +
      "the whole Verification: run an item's own tests with vibe64-helper plan check --item N, and report this outcome again.";
  throw failure(message, "vibe64_assistant_workflow_whole_suite_run");
}

/**
 * Refuses complete from the queued plan's first turn, which compares the plan with the code: it hands on to building
 * it, or waits for the person.
 * @param {object} state the saved routing request
 * @param {{ decision: string }} input the reported outcome
 */
function refuseQueuedStartComplete(state, input) {
  if (state.stage !== QUEUED_START_STAGE || input.decision !== "complete") return;
  throw failure("A queued plan's first turn completes nothing: report handoff with the plan's revisions to build it, or ask " +
    "the person a numbered question and report wait.", "vibe64_assistant_workflow_queued_start_complete");
}

// What a request reporting the plan's revisions hears while the plan isn't its to move: the person paused it, or it waits
// for the person, and only their own Resume or message carries it on (15 Dec 2026).
const PAUSED_REPORT = "The plan is paused: only the person's Resume carries it on. Report this request's outcome without " +
  "the plan's revisions, and tell the person so: never say the plan's next step runs.";
const waitingReport = (waiting, at) => `This chat's plan is waiting for the person (${waiting?.why || "waiting"}${at ? `, ` +
  `since ${at}` : ""}): only their own next message carries it on. Report this request's outcome without the plan's ` +
  "revisions, and never say the plan's next step runs.";

/**
 * Whether the plan's record, or a pass's final-check record (passCheckState.js), says its final check runs (checkingNow:
 * paused or not, as Pause lets a running check finish) and was written before `since` (an ISO time; "" is never).
 */
async function checkingBefore(context, since) {
  const before = (record) => checkingNow(record) && (record.at || "") < (since || "");
  return before(await readPlanState(context)) || before(await readPassCheck(context).catch(() => null));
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
async function refuseHeldReport(context, state, input) {
  const planState = await readPlanState(context).catch(() => null);
  const planNow = planRunState(planState);
  const held = planNow === "waiting" || planNow === "paused" && !await worksPlan(context, state);
  if (held && input.expectedRevision !== undefined) {
    if (planNow === "paused") throw failure(PAUSED_REPORT, "vibe64_assistant_workflow_plan_paused");
    throw failure(waitingReport(planState.waiting, planState.at), "vibe64_assistant_workflow_plan_waiting");
  }
  return held;
}

/**
 * The plan's record when `state`, a request its AI's numbered question ended (REQUEST_MOVES.ask, or its plan waiting for
 * the answer), ended so in turn `turnId`; else null.
 * @param {object} context @param {object | null} state @param {string} turnId
 * @returns {Promise<object | null>}
 */
async function askedIn(context, state, turnId) {
  if (!state || requestIsOpen(state) || state.stopped || state.delivery !== "accepted" || !turnId || state.turnId !== turnId) {
    return null;
  }
  const plan = await readPlanState(context).catch(() => null);
  return state.awaitingAnswer === true || plan?.waiting?.kind === "question" ? plan || {} : null;
}

/**
 * A question is open only until the AI says more (the owner, 22 Dec 2026): the request it ended goes on
 * (REQUEST_MOVES.pastQuestion), and its plan stops waiting for an answer nobody is asked any more. Saved by the caller.
 * @param {{ recordPhase: Function }} records @param {object} context @param {object} state changed in place
 * @param {object} plan its plan's record (askedIn)
 */
async function movePastQuestion(records, context, state, plan) {
  delete state.awaitingAnswer;
  moveRequest(state, "pastQuestion");
  if (plan.waiting?.kind === "question") await records.recordPhase(context, plan.phase);
}

/**
 * Whether the AI's latest words ask the person something (latestAssistantQuestionsAwaitingUserReply): a question counts
 * only while nothing the AI wrote follows it (the owner, 22 Dec 2026). At a turn's end its last words count too when
 * they are commentary: Claude Code saves a message's words so when a tool call ends it, and a turn that asked, then
 * reported continue in the same message and wrote nothing more, ended asking with no reply after its question
 * (23 Dec 2026, production: a deep run's question to the person, and the plan's next turn started at once).
 * @param {object | object[]} conversation the tail since the person's latest message
 */
const questionAtEnd = (conversation) => assistantReplyAsksPerson(latestAssistantQuestionsAwaitingUserReply(conversation) ||
  assistantWordsSincePerson(conversation).at(-1) || "");

/**
 * At the end of a turn whose numbered question ended its request (askedIn), in the same turn its engine started again:
 * while its latest words still ask (nothing after the question, or it asked again) the question stays open; once they
 * don't, the request moves past it (movePastQuestion) and this end decides the request as any other. Saved here.
 * @param {{ recordPhase: Function, save: Function }} records
 */
async function wordsAfterQuestion(records, context, state, turnId) {
  const asked = await askedIn(context, state, turnId);
  if (!asked || questionAtEnd(await context.runtime.store.readConversationTail(context.session.sessionId, { userLimit: 1 }))) return;
  await movePastQuestion(records, context, state, asked);
  await records.save(context, state);
}

/**
 * The AI's report a turn's end acts on, or null with the request settled here. The person's Stop ended the request
 * already, and left its plan waiting for them (assistantRoutingCancellation.js, its one owner): what its turn did since
 * decides nothing. Otherwise a turn's end is no act (the owner, 22 Dec 2026): with nothing reported for it, or a report
 * the plan's change since made stale (void, so nothing acts on it later), the request stays open and its plan as it is.
 * Its engine may start the same turn again (Claude Code reading a background task's notice), and a planned restart that
 * cuts it resumes it; idle, the person reads that the AI stopped without saying where it got, with Continue
 * (assistantRequestState.js requestView). A request that asks only for a reply (a chat's own work beside no plan, at
 * any level and in Auto alike) ends with its turn: an ordinary reply, or one that says how its turn ended.
 * @param {{ save: Function }} records
 * @param {{ run: { state?: string }, reported: object | null, plan: object | null, works: boolean,
 *   passSteps: { settledAtTurnEnd: Function } }} turn
 * @returns {Promise<object | null>}
 */
async function outcomeToActOn(records, context, state, { run, reported, plan, works, passSteps }) {
  if (state.stopped) {
    if (works) {
      await endPlanRequest(records, context, state);
    } else {
      delete state.error;
      await records.save(context, moveRequest(state, "stop"));
    }
    return null;
  }
  const outcome = reported && (plan?.revision || null) === reported.planRevision &&
    (plan?.progressRevision || null) === reported.progressRevision ? reported : null;
  if (outcome) return outcome;
  // A pass's implementation turn that reported nothing, its run settled as Genesis's status shows it, goes on as its
  // report of the run finished would, whatever started the turn (passRunSteps.js settledAtTurnEnd; F95, F74).
  if (!reported && run.state === "completed" && isPassRequest(state) &&
      await finalReplyConfirmed(context.runtime.store, context.session.sessionId, state) &&
      await passSteps.settledAtTurnEnd(context, state)) {
    return { decision: "complete", explanation: "Genesis's status shows the run read and every finding settled.", turnId: state.turnId };
  }
  if (!requestReports(state, works)) {
    moveRequest(state, "reply");
    if (run.state !== "completed") state.error = `The ${state.stage || "AI's"} turn ${run.state || "stopped"}. Send a message to go on.`;
    await records.save(context, state);
  } else if (reported) {
    delete state.outcome;
    await records.save(context, state);
  }
  return null;
}

/**
 * The AI's report in the turn whose numbered question ended its request (askedIn), while its engine runs that turn
 * again: its word after that question, which then no longer counts, whatever the report's own checks then say of it.
 * @param {{ agent: { sessionState: Function }, records: { recordPhase: Function, save: Function } }} owners
 */
async function reportAfterQuestion({ agent, records }, context, state, input) {
  const asked = await askedIn(context, state, input.turnId);
  const running = asked && (await agent.sessionState(context.session.sessionId, context).catch(() => null))?.turn;
  if (!asked || running?.active !== true || running.id && running.id !== input.turnId) return;
  await movePastQuestion(records, context, state, asked);
  await records.save(context, state);
}

/**
 * A plan's step Vibe64 prepared and could not send while another turn ran (stepWaitsForIdle): it goes now that the
 * engine is idle, prepared afresh from the conversation as it is (REQUEST_MOVES.nextStep); its final check, begun again.
 * @returns {Promise<{ sent: boolean, checking?: object | null }>} whether the request held such a step
 */
async function sendPendingStep({ records, delivery, planChecks }, context, state) {
  if (state?.status !== REQUEST_OPEN || state.delivery !== "pending" || !state.followup || state.attemptedMessageId || state.stopped) {
    return { sent: false };
  }
  if (assistantRunsWholeChecks(state)) return { sent: true, checking: await planChecks.beginPlanCheck(context, state) };
  await records.prepareFollowup(context, state, state.stage ?? null);
  await records.save(context, moveRequest(state, "nextStep"));
  try {
    await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
  } catch (error) {
    await planChecks.refusedStep(context, state, error);
  }
  return { sent: true };
}

/**
 * A plan's step that waits for the engine to be idle (stepWaitsForIdle) goes at the end of the turn beside it
 * (sendPendingStep). Review of item 17, 24 Dec 2026: that end, lost in this server run, left the step pending for good,
 * the plan working with no turn running and nothing sending its step. Recovery that finds the engine idle sends it.
 * @returns {Promise<{ sent: boolean, checking?: object | null }>} as sendPendingStep answers; not sent while a turn runs
 */
async function sendPendingStepWhenIdle({ agent, records, delivery, planChecks }, context, state) {
  const native = await agent.sessionState(context.session.sessionId, context).catch(() => null);
  if (!native || native.ok === false || native.turn?.active === true) return { sent: false };
  return sendPendingStep({ records, delivery, planChecks }, context, state);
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
 * `checkAfterAnswer`), ended with its turn completed: the check runs, as after the plan's Review and Deslop, and a
 * paused plan starts nothing. A turn that didn't complete leaves the request as it is, for Continue (a question already
 * asked the person).
 * @returns {Promise<object | null>} what beginPlanCheck answered, for the turn's end to run
 */
async function checkAfterAnswer({ planChecks, records }, context, state, paused) {
  delete state.checkAfterAnswer;
  if (paused) {
    await endPlanRequest(records, context, state);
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
 * The report's shape, refused unless it is one of the four outcomes with a concrete explanation and a progress boolean;
 * answers what a wait waits for, in the AI's words ("" for any other outcome, which names none).
 * @param {{ decision: string, explanation: string, progress: boolean, waitsFor?: string }} input
 */
function reportedWaitsFor(input) {
  if (!["continue", "handoff", "wait", "complete"].includes(input.decision) || typeof input.explanation !== "string" ||
      !input.explanation.trim() || input.explanation.length > 2000 || typeof input.progress !== "boolean") {
    throw failure("Report continue, handoff, wait or complete with a concrete explanation and progress boolean.", "vibe64_assistant_workflow_outcome_invalid");
  }
  const waitsFor = typeof input.waitsFor === "string" ? input.waitsFor.trim().replace(/\.+$/u, "") : "";
  if (input.decision === "wait" ? !waitsFor || waitsFor.length > WAITS_FOR_MAX || /[\r\n]/u.test(waitsFor) : input.waitsFor !== undefined) {
    throw failure(WAIT_UNNAMED, "vibe64_assistant_workflow_wait_unnamed");
  }
  return waitsFor;
}

/**
 * A final check, the plan's or a pass's, left Checking with no check running and recorded before this editor started
 * (reconcile's E81 case below): after an orderly restart the host's runner runs it again from the start (checkAgain);
 * after a crash, or without a host runner, whichever is Checking waits for the person (waitCheckForPerson).
 * @returns {Promise<object | null>} what checkAgain answered, for reconcile to start
 */
async function checkLeftChecking({ planChecks, serverRun, checkRunner }, context, state) {
  if (!await checkingBefore(context, serverRun.startedAt)) return null;
  const ended = await serverRun.previousEnd();
  if (checkRunner && (!ended || restartResumes(ended.cause))) return planChecks.checkAgain(context, state);
  await planChecks.waitCheckForPerson(context, planWaiting({
    kind: "interrupted",
    why: CHECK_INTERRUPTED,
    message: "The final check stopped when Vibe64 restarted: your next message runs it again."
  }));
  return null;
}

/**
 * Reconcile's way to the lock. It reads the saved request without the lock first and takes none when nothing is left
 * to settle: no request, one this server runs, or one that ended with no helper to clean up, no delivery in flight and
 * no plan check left Checking (what reconcile acts on in an ended request). `options.skipWhenBusy` (the page's
 * preparation, heldAgentSessionPreparation.js) waits at most `SKIPPING_LOCK_WAIT_MS` for the lock and, while another
 * operation holds it, leaves the settling to a later reconcile; turn recovery's waits for it.
 * @param {{ routingState: object, records: object, serverRun: object, open: Function, exclusive: Function }} owners
 * @param {string} sessionId
 * @param {object} options
 * @param {(context: object) => Promise<void>} operation reconcile's settling, under the lock
 */
async function settleUnlessIdle({ routingState, records, serverRun, open, exclusive }, sessionId, options, operation) {
  const unlocked = await open(sessionId, options);
  const state = await read(unlocked.runtime.store, sessionId);
  if (!state || routingState.running.has(records.keyFor(sessionId, unlocked))) return;
  if (state.status === REQUEST_ENDED && !state.helper && !(["sending", "uncertain"].includes(state.delivery) &&
      state.attemptedMessageId) && !(await checkingBefore(unlocked, serverRun.startedAt))) return;
  if (options.skipWhenBusy !== true) {
    await exclusive(sessionId, options, operation);
    return;
  }
  try {
    await exclusive(sessionId, { ...options, lockWaitMs: SKIPPING_LOCK_WAIT_MS }, operation);
  } catch (error) {
    if (error?.code !== "vibe64_agent_write_mode_busy") throw error;
  }
}

/**
 * A pass that waited for fix checks is carried on once they have ended, and a check an editor no longer running left
 * behind runs again or ends as interrupted (passCheckWake.js): after a restart, its recovery reconciles the chat for
 * it, also after a turn the restart cut, whose resume may keep running, so a left check runs again now, never only at
 * the resumed turn's end. Under the chat's lock, given up like reconcile's own when busy.
 */
async function wakeWaitingPass({ routingState, admission, open, exclusive, passCheckWake }, sessionId, options) {
  if (!routingState.allowAuto || admission.isClosing()) return;
  const unlocked = await open(sessionId, options);
  if (!await passCheckWake.waiting(unlocked.runtime.store, sessionId)) return;
  const lockOptions = options.skipWhenBusy === true ? { ...options, lockWaitMs: SKIPPING_LOCK_WAIT_MS } : options;
  try {
    await exclusive(sessionId, lockOptions, (context) => passCheckWake.owedAtTurnEnd(context));
  } catch (error) {
    if (error?.code !== "vibe64_agent_write_mode_busy") throw error;
  }
}

/**
 * A pass request's next step held back from a conversation at the zap's size: the request ends, and the turn's end zaps
 * the conversation and carries the pass on in a fresh one (passConversationZap.js). Answers whether it held the step.
 */
async function heldForPassZap({ records, passConversationZap }, context, state) {
  if (!isPassRequest(state) || !await passConversationZap.dueBeforeNextStep(context)) return false;
  moveRequest(state, "finish");
  await records.save(context, state);
  return true;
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
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open the chat's context without the
 *   lock, from which reconcile reads whether anything is left to settle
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
 * @param {(context: object) => Promise<void>} dependencies.masterPassOwedAtTurnEnd the start of a Master pass's next
 *   pass that a request under way owed to its end (masterPassNextPass.js's owedAtTurnEnd)
 * @param {{ waitAtTurnEnd: Function, owedAtTurnEnd: Function, staleAtCheckEnd: Function, followStale: Function,
 *   waiting: Function }} [dependencies.passCheckWake] a pass's wait for the fix checks Vibe64 runs, recorded as its turn
 *   ends with wait and carried on once they have ended, and a pass's final check that went stale, run again once the
 *   tree is quiet (passCheckWake.js)
 * @param {{ dueBeforeNextStep: Function, claimAtTurnEnd: Function, zapClaimed: Function, resumeAfterRestart: Function }}
 *   [dependencies.passConversationZap] Vibe64's own zap of a pass's full conversation at a turn's end, after the turn-end
 *   lock (the zap takes its own), the brief that carries the pass on, and, at reconcile, the finish after a restart of
 *   a zap an earlier editor left (passConversationZap.js)
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js), which a pass request drives
 *   (passRunSteps.js), or NO_PASS_RUNS
 * @param {ReturnType<typeof import("./assistantRoutingInterruptions.js").createAssistantRoutingInterruptions>}
 *   dependencies.interruptions what follows a turn an interruption ended: its red entry, then its resume after an orderly
 *   restart, a usage limit's account change or reset, or its end with the reason, a plan waiting for the person
 */
function createAssistantRoutingOutcomes({
  routingState,
  records,
  decisions,
  delivery,
  admission,
  agent,
  exclusive,
  exclusiveAfterWrites, open,
  planFinish,
  serverRun,
  logger,
  turnShellRuns,
  checkRunner = NO_CHECK_RUNNER,
  continueQueuedStart,
  masterPassOwedAtTurnEnd,
  passCheckWake = NO_PASS_CHECK_WAKE,
  passConversationZap = NO_PASS_CONVERSATION_ZAP,
  passRun,
  interruptions: { interruptionOf, afterInterruption, resumeAfterLimit, resumeUnsent, stopUnrecovered }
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
  // A turn's request handed on to the queued plan it made current, and plan start (assistantRoutingHandoffs.js).
  const handoffs = createAssistantRoutingHandoffs({ records, agent, exclusiveAfterWrites, continueQueuedStart });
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
    routingState,
    passRun,
    passCheckWake
  });
  // A pass request's steps after its AI reports the run finished (passRunSteps.js).
  const zapDue = passConversationZap.dueBeforeNextStep;
  const passSteps = createPassRunSteps({ passRun, records, delivery, planChecks, routingState, zapDue });

  /**
   * The active agent declares an outcome; this does not dispatch while its turn runs. Its identity is the workflow a
   * plan read returns (messageId, turnId, stage and, when given, status), under the same names. Reported in the turn
   * whose numbered question ended its request (its engine started it again), it is the AI's word after that question,
   * which then no longer counts (movePastQuestion).
   */
  async function recordOutcome(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      // The status the AI read, before a report after its question opens the request again (reportAfterQuestion).
      const status = state?.status;
      await reportAfterQuestion({ agent, records }, context, state, input);
      if (!state || !state.workflow || state.stopped ||
          state.status !== REQUEST_OPEN || state.delivery !== "accepted" || input.messageId !== state.messageId ||
          input.turnId !== state.turnId || input.stage !== state.stage || (input.status !== undefined && input.status !== status)) {
        throw failure(outcomeMismatch(state), "vibe64_assistant_workflow_outcome_mismatch");
      }
      await decisions.validateDecision(context, state, Boolean(state.followup));
      const native = await agent.sessionState(sessionId, context);
      if (!native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the active workflow turn can report its outcome.", "vibe64_assistant_workflow_turn_inactive");
      }
      const waitsFor = reportedWaitsFor(input);
      refuseQueuedStartComplete(state, input);
      // An ordinary request of the person's own, admitted beside an open run read and fixed-pending, was that run's: its
      // complete is the pass's report, checked and driven as one (strayPassRun, F30, 26 Dec 2026). Kept only once the
      // report goes through: a refusal changes nothing.
      const stray = input.decision === "complete" && routingState.allowAuto && state.stage === "implementation" &&
        !isPassRequest(state) && !await readPlanState(context).catch(() => null) ? await strayPassRun(passRun, context, state) : null;
      if (stray) Object.assign(state, { task: stray.pass, passRun: stray, reason: "review", reviewsPlan: false, review: false, workPlan: null });
      // A pass request runs no plan (passes out of plans, 26 Dec 2026): its report is checked against Genesis's status
      // of its run, and no plan's rules apply to it.
      const pass = isPassRequest(state);
      const held = !pass && await refuseHeldReport(context, state, input);
      const involvesPlan = !pass && !held && (input.expectedRevision !== undefined || state.planInvolved);
      // The plan's rules for its turns hold only once the plan has started (Implement plan, Resume or plan start made its
      // record, which a pause keeps): on a plan nothing started, a report is the request's own, a change of the plan or
      // work beside it, checked for a plan it read but never as the plan's build (23 Dec 2026, live proof 7c: a Senior chat
      // asked only to add an item reported complete, was refused as an unfinished plan, and the continue it could still
      // report was sent on as "Continue implementation.", which built the plan).
      const building = involvesPlan && Boolean(await readPlanState(context).catch(() => null));
      // The AI's turn that runs the plan's final check, without a host runner: complete is its pass, any other its failure.
      const checks = assistantRunsWholeChecks(state);
      if (input.decision === "wait" && await fixTurn(context, state, checks)) throw failure(FIX_RECHECKS, "vibe64_assistant_workflow_fix_rechecks");
      if (pass && !checks) await passSteps.refuseReport(context, state, input.decision);
      // The plan's Review and Deslop: the one turn that completes a plan.
      const planReview = assistantRunsPlanReview(state);
      // A pass request's report reads no plan (it has none), which only made its answer later.
      const plan = pass ? null : await readWorkPlan(context);
      if (involvesPlan && (!plan || input.expectedRevision !== plan.revision ||
          (input.expectedProgressRevision || null) !== plan.progressRevision)) {
        throw failure("Read the complete current Plan and Progress before reporting this outcome.", "vibe64_assistant_workflow_plan_unread");
      }
      // A plan is finished only when its implementing turn says so: complete from an implementation turn on the
      // active plan is that report, as handoff is, and starts the plan's Review and Deslop, which alone completes it.
      // Any turn reports any outcome, Senior's or Junior's alike (the owner, 22 Dec 2026: a level is only a choice of
      // model); only the plan's Review and Deslop completes the plan itself (vibe64_work_plan_review_completes).
      const finishReport = !checks && building && reportsPlanFinished(state) && plan?.status === "active" &&
        ["handoff", "complete"].includes(input.decision);
      const decision = finishReport ? "handoff" : input.decision;
      // The server, not the marks alone, decides that a plan is finished: every item proven.
      const open = finishReport ? workPlanStep(plan) : null;
      if (open?.step === "implementation") throw unfinishedPlanRefusal(open);
      if (finishReport) await refuseStaleChecks(context, plan);
      await refuseUnmovedPlan(context, state, { involvesPlan: building, planReview, decision, plan });
      await refuseWholeSuiteRun(context, state, { involvesPlan: building, planReview, plan, pass }, { turnShellRuns, records });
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
      // plan or Resume starts it, or the turn they asked in chat: plan start, whose absence refuses its first built tick.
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
    await records.save(context, moveRequest(state, "nextStep"));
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
  async function afterTurn(sessionId, payload, routingOptions, limited = { waiting: false }) { // limited: a cut turn waited
    await planChecks.runPlanCheck(sessionId, await endOfTurn(sessionId, payload, routingOptions, limited));
    if (limited.waiting) await resumeAfterLimit(sessionId, routingOptions);
  }

  /**
   * What a turn's end decides, and all that follows it but the plan's final check that end began, which it answers for
   * its caller to run: a turn's end (afterTurn) runs it to its end, and reconcile starts it and never waits for it.
   * @returns {Promise<object | null>} what beginPlanCheck answered, or null
   */
  async function endOfTurn(sessionId, payload, routingOptions, limited = { waiting: false }) {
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
      limited.waiting = Boolean(limitWaitOf(state)); // a usage limit's cut turn waits as another turn ends
      joined = Boolean(state?.steering?.some((entry) => entry.unanswered));
      const pending = await sendPendingStep({ records, delivery, planChecks }, context, state);
      if (pending.sent) {
        checking = pending.checking ?? checking;
        return;
      }
      await wordsAfterQuestion(records, context, state, run.providerTurnId || run.turnId);
      // Nothing is decided again at a turn's end but that turn's own request: a request another turn came before, or
      // one the person stopped, has already ended.
      if (!state || state.status !== REQUEST_OPEN || state.delivery !== "accepted") return;
      if (!routingState.allowAuto && state.mode === "auto") {
        moveRequest(state, "refuse");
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
        moveRequest(state, "refuse");
        state.error = "The AI's turn for this request could not be confirmed. Send a message to go on.";
        await records.save(context, state);
        return;
      }
      if (state.turnId !== (run.providerTurnId || run.turnId)) return;
      // A turn that queued a plan which became current at once makes the request that plan's first turn, unless the
      // person stopped it or the turn did not complete.
      if (await handoffs.continueHandedOn(context, state, run)) return;
      // A step of a plan this turn ended (it archived the plan, as the person asked, say) ends with it: nothing resumes it.
      if (await planFinish.endedWithPlan(context, state)) return;
      const interruption = await interruptionOf(state, run);
      if (interruption && await afterInterruption(sessionId, context, state, interruption)) return;
      // Whether this request works the chat's plan, as the plan's state says (worksPlan): read once, as the turn ended.
      const works = await worksPlan(context, state);
      // Decision point 2 (15 Dec 2026): Vibe64 goes on with a plan only while the person has it on (endPlanRequest); a
      // question the AI asked is still recorded.
      const paused = works && (await readPlanState(context).catch(() => null))?.on === false;
      // What the AI reported for this turn, once the turn completed: its one word on where the request got.
      const reported = !state.stopped && run.state === "completed" && state.outcome?.turnId === state.turnId ? state.outcome : null;
      // A request that asks only for a reply ends with the AI's final reply (REQUEST_MOVES.reply).
      if (!state.workflow && !works) {
        moveRequest(state, "reply");
        await records.save(context, state);
        return;
      }
      // A turn that ends asking the person something ends its request, whatever outcome was reported: their reply is
      // the next request. It asks only while nothing the AI wrote follows its questions (questionAtEnd). A plan this turn
      // worked waits for the person's answer, which carries it on; any later word of the AI's closes the question.
      const conversation = !state.stopped && run.state === "completed"
        ? await context.runtime.store.readConversationTail(sessionId, { userLimit: 1 }) : null;
      if (conversation && questionAtEnd(conversation)) {
        if (works) {
          await planChecks.waitWithRequest(context, state, planWaiting({ kind: "question", message: NEEDS_ANSWER }));
          return;
        }
        // Ended, its AI's question is the person's to answer: the session needs them (sessionWaitsForPerson).
        Object.assign(moveRequest(state, "ask"), { awaitingAnswer: true });
        await records.save(context, state);
        return;
      }
      // The answer before the plan's final check: its turn's end runs the check, once that turn completed.
      if (state.checkAfterAnswer === true && works && !state.stopped) {
        if (run.state === "completed") checking = await checkAfterAnswer({ planChecks, records }, context, state, paused);
        return;
      }
      // The AI's turn that ran the plan's final check, without a host runner: its report is the check's result.
      if (assistantRunsWholeChecks(state) && works) {
        completed = await planChecks.checkTurnEnded(context, state, reported);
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
      const outcome = await outcomeToActOn(records, context, state, { run, reported, plan, works, passSteps });
      if (!outcome) return;
      // A report beside a plan that waits outside the chat is the AI's latest word on that wait (outsideWaitAfter).
      if (!works) await records.replaceOutsideWait(context, outsideWaitAfter(outcome));
      if (outcome.decision === "complete") {
        if (!await finalReplyConfirmed(context.runtime.store, sessionId, state)) {
          moveRequest(state, "finish");
          state.error = "The work finished, but its final explanation was not confirmed.";
          await records.save(context, state);
          return;
        }
      }
      // A pass request whose AI reported its run finished goes on to the run's next step (passRunSteps.js): its Review
      // and Deslop, then its final check. A review's handoff is rework, which goes back to the implementation below.
      if (isPassRequest(state) && ["complete", "handoff"].includes(outcome.decision) &&
          !(outcome.decision === "handoff" && assistantRunsPlanReview(state))) {
        checking = await passSteps.afterFinishedReport(context, state);
        return;
      }
      if (outcome.decision === "complete") {
        // A plan found completed but not archived (an earlier archive failed) is archived at once, and the request ends
        // with it: only the plan's Review and Deslop completes a plan (vibe64_work_plan_review_completes).
        const archives = plan?.status === "completed";
        if (archives && !await planFinish.archiveCompletedPlan(context, state, plan)) return;
        if (archives) endWithPlan(state);
        moveRequest(state, "finish");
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
      // A pass's wait for fix checks Vibe64 runs is recorded, and carried on once they have ended (passCheckWake.js).
      if (outcome.decision === "wait") {
        const notice = assistantRoutingOutcomeNotice(state);
        moveRequest(state, "finish");
        await records.save(context, state);
        await records.writeNotice(context, state, notice);
        await passCheckWake.waitAtTurnEnd(context, state);
        return;
      }
      state.stalledTurns = outcome.progress ? 0 : (state.stalledTurns || 0) + 1;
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
        moveRequest(state, "finish");
        state.error = stalled;
        await records.save(context, state);
        return;
      }
      let nextStage = state.stage;
      if (outcome.decision === "handoff" && state.stage === QUEUED_START_STAGE) {
        // The queued plan's first turn compared it with the code: it is built as Implement plan builds a plan.
        nextStage = "implementation";
        Object.assign(state, queuedPlanBuilds(state));
      } else if (outcome.decision === "handoff" && assistantRunsPlanReview(state)) {
        // The plan's Review and Deslop, a plan phase on Senior, is the one review that sends rework back: to the
        // request's own implementation, on its own model (the owner, 22 Dec 2026: no switching within a request).
        nextStage = "implementation";
        state.reason = "implementation";
      } else if (outcome.decision === "handoff") {
        // Any other handoff reports the request finished, a review's as an implementation's (16 Dec 2026: a fix request
        // Router read as a review was fixed and reported, then bounced to "Returning to Junior for rework" and a second
        // turn), saved when Automatically save changes is on.
        moveRequest(state, "finish");
        await records.save(context, state);
        await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
        completed = saveAfter(context, state);
        return;
      }
      // A pass's next step never goes into a conversation at the zap's size: this turn's end zaps it (passConversationZap.js).
      if (await heldForPassZap({ records, passConversationZap }, context, state)) return;
      await records.prepareFollowup(context, state, nextStage);
      await records.save(context, moveRequest(state, "nextStep"));
      await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
      try {
        await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      } catch (error) {
        // A plan's next turn that can't start leaves the plan waiting for the person, unless its message may have left.
        if (works) await planChecks.refusedStep(context, state, error);
        else await settleRefusedStep(context, state, error);
      }
    };
    let owedFinish = null;
    let zap = null;
    await exclusiveAtTurnEnd(sessionId, routingOptions, async context => {
      await endTurn(context);
      if (!admission.isClosing() && !routingState.running.has(records.keyFor(sessionId, context))) {
        owedFinish = await planChecks.owedAtTurnEnd(context);
        await masterPassOwedAtTurnEnd(context);
        await passCheckWake.owedAtTurnEnd(context);
        zap = await passConversationZap.claimAtTurnEnd(context);
      }
    });
    // Under the lock, a final check a turn of the person's ran beside starts what it owes (its automatic fix or report
    // turn) once that turn has ended, and so does a Master pass's next pass that request owed (masterPassNextPass.js),
    // and a pass whose check passed beside it is finished (its save follows the turn's own).
    // After the lock: messages that joined the plan and that no turn of it will receive now are answered first
    // (admission's answerJoined), then finished work's automatic save. A turn that began the plan's final check has
    // neither: that check is its caller's to run (`checking`).
    if (joined) await admission.answerJoined(sessionId, routingOptions);
    await planChecks.afterCheck(sessionId, completed);
    await planChecks.afterCheck(sessionId, owedFinish);
    if (zap) await passConversationZap.zapClaimed(sessionId, zap, routingOptions);
    return checking;
  }

  async function reconcile(sessionId, options) {
    let outcome;
    let checking = null;
    await settleUnlessIdle({ routingState, records, serverRun, open, exclusive }, sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || routingState.running.has(records.keyFor(sessionId, context))) return;
      // An earlier server still running (a brief overlap at restart) owns what it sent; a later reconcile settles it.
      if (await serverRun.isRunning(state.serverRunId || "")) return;
      if (state.helper) {
        try {
          await records.cleanupHelper(context, state);
          state.helper = null;
        } catch (error) {
          moveRequest(state, "refuse");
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
      if (state.status === REQUEST_OPEN && state.planVerification?.status === "running" && !assistantRunsWholeChecks(state) && !state.stopped) {
        if (records.checkRunning(context) || (state.serverRunId || "") === serverRun.id) return;
        const ended = await serverRun.endOf(state.serverRunId || "");
        if (!ended || restartResumes(ended.cause)) {
          checking = await (isPassRequest(state) ? planChecks.beginPassCheck : planChecks.beginPlanCheck)(context, state);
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
      if (state.planVerification?.status !== "running" && !records.checkRunning(context)) {
        checking = await checkLeftChecking({ planChecks, serverRun, checkRunner }, context, state) ?? checking;
      }
      if (["sending", "uncertain"].includes(state.delivery) && state.attemptedMessageId &&
          await context.runtime.store.conversationMessageIdExists(sessionId, state.attemptedMessageId)) {
        state.delivery = "accepted";
        moveRequest(state, state.stopped ? "stop" : "continue");
        if (!state.stopped) delete state.error;
        await records.save(context, state);
      }
      // A request left preparing or sending ended with the run that sent it, or (in this run) with an error. A request
      // that ended (a resume that couldn't be sent stopped its plan, say) keeps the delivery its send left, yet has
      // nothing left to send: what ended it decided it, once, and no second path marks its message failed or sends it
      // again (10 Dec 2026).
      const leftSending = state.status !== REQUEST_ENDED && ["routing", "sending"].includes(state.delivery);
      if (leftSending) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        moveRequest(state, "refuse");
        state.error = state.attemptedMessageId
          ? "Delivery was interrupted. Check delivery before sending it again."
          : "Preparation was interrupted. Send a message to go on.";
        await records.save(context, state);
      }
      const savedToSend = state.status === REQUEST_OPEN && state.delivery === "pending" && state.followup && !state.attemptedMessageId;
      if ((leftSending || savedToSend) && !state.stopped && (state.serverRunId || "") !== serverRun.id &&
          await resumeUnsent(sessionId, context, state)) {
        return;
      }
      // A plan's step left pending in this run, whose engine is idle now (sendPendingStepWhenIdle).
      if (savedToSend && !state.stopped && (state.serverRunId || "") === serverRun.id) {
        checking = (await sendPendingStepWhenIdle({ agent, records, delivery, planChecks }, context, state)).checking ?? checking;
        return;
      }
      if (state.status === REQUEST_OPEN && state.delivery === "accepted") {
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
        // The background items the stored run last showed, which a turn cut off still had running: the resumed turn's
        // note names its helpers (assistantRoutingInterruptions.js interruptionOf).
        const running = run?.backgroundItems?.length ? { backgroundItems: run.backgroundItems } : {};
        if (state.turnId && turn?.id === state.turnId) {
          outcome = { active: false, state: turn.runState || turn.state || turn.status, providerTurnId: turn.id, ...running };
        } else if (state.turnId && (state.serverRunId || "") !== serverRun.id) {
          // A turn an earlier run sent that nothing runs now ended with that run, without reporting its end.
          outcome = { active: false, state: "interrupted", providerTurnId: state.turnId, ...running };
        } else if (state.turnId && decidedStep(state)) {
          // A step its turn reported that no turn's end will act on: this run sent the turn, the engine runs none now
          // and names no turn or another, so its end never arrived. Its engine stopped it unresumed, as an account
          // change does (turnEnding's engine stop): a plan waits for the person as their Stop leaves it, and so does a
          // running Master pass. Review of item 17, 24 Dec 2026: the request stayed "reported", the plan between its
          // turns with no turn running and nothing on its way.
          outcome = { active: false, state: "interrupted", providerTurnId: state.turnId, error: LOST_TURN_END, ...running };
        } else if (!requestReports(state, await worksPlan(context, state))) {
          // A reply nothing runs for ended; a request that reports stays open, for Continue (requestView).
          moveRequest(state, "reply");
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
    await wakeWaitingPass({ routingState, admission, open, exclusive, passCheckWake }, sessionId, options);
    await passConversationZap.resumeAfterRestart(sessionId, options);
  }

  return Object.freeze({
    recordOutcome,
    startPlan: handoffs.startPlan,
    afterTurn,
    reconcile,
    resumeAfterLimit,
    stopUnrecovered,
    beginPlanCheck: planChecks.beginPlanCheck,
    startPlanCheck: planChecks.startPlanCheck,
    recheckStalePass: planChecks.recheckStalePass,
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
