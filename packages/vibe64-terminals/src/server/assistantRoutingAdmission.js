import { randomUUID } from "node:crypto";
import { currentPlanStep, manageWorkPlan, planChecking, readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { workPlanWork } from "../shared/assistantWorkPlan.js";
import { planRunState, workPlanState } from "../shared/planState.js";
import { carriedPassInput, carriedPassRun, requestedPasses, resumesPassRun, startPassRequest } from "./passRequestAdmission.js";
import { laterAnswer } from "./passLater.js";
import {
  VIBE64_ASSISTANT_SELECTION_METADATA,
  sameVibe64AssistantSelection,
  serializeVibe64AssistantSelection,
  vibe64AssistantSelectionFromMetadata
} from "@local/vibe64-runtime/shared";
import {
  assistantRoutingRequestCanBeReplaced,
  assistantRoutingRequestIsUnresolved,
  assistantRoutingFromMetadata,
  assistantGoalIsActive
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantExplicitTask } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import {
  REQUEST_MOVES,
  decidedStep,
  moveRequest,
  requestInFlight,
  requestIsOpen,
  requestView
} from "@local/vibe64-runtime/shared/assistantRequestState";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import { ASSISTANT_FULL_TEST_SUITE_MESSAGE, CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { wholeCheckRefusal } from "./planItemChecks.js";
import {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  STATE_KEY,
  endWithPlan,
  failure,
  fromAnotherSession,
  fromColleague,
  joinSteering,
  notSent,
  worksPlan,
  read,
  readCancelled,
  runsFullTestSuite
} from "./assistantRoutingRequests.js";
import { continuable, createAssistantRoutingContinue } from "./assistantRoutingContinue.js";
import { refuseContinuingForOthers } from "./assistantRoutingCancellation.js";
import { personName } from "./assistantRoutingPlanQueue.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { MAIN_CHAT_NOTE_TURN_METADATA_KEY } from "./mainChatNote.js";
import { stopFinishedTurnBackground } from "./backgroundItemStop.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {ReturnType<typeof import("./assistantRoutingCancellation.js").createAssistantRoutingCancellation>} AssistantRoutingCancellation */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * A delivery that threw a refusal proving its message never reached the AI (a missing attachment, found while its
 * input was prepared) ends its request unsent, as a rejected prompt does: failed with Retry, never uncertain, so it
 * holds neither its chat nor Zap (16 Dec 2026).
 */
const provedNotSent = (error) => error?.delivery === "not-sent" || error?.details?.delivery?.status === "not-sent";
function settleNotSent(state) {
  delete state.attemptedMessageId;
  state.delivery = state.followup ? "pending" : "failed";
  moveRequest(state, "refuse");
}
// A retried message the conversation already holds reached the AI: its request goes on, accepted.
function settleDuplicate(state) {
  moveRequest(state, "continue");
  state.delivery = "accepted";
  delete state.error;
}
// How a refusal names the plan's running full test suite, in the one wording for background work.
const PLAN_SUITE_RUNNING = "The plan is waiting on background commands (its full test suite)";

/**
 * What Run the full test suite asks (the reminder's Run, `fullTestSuite`): the project's whole Verification once, in a
 * Senior request of its own, as ticked passes run. Refused while the plan's own suite runs, and wherever a plan's rules
 * refuse a whole run (planItemChecks.js wholeCheckRefusal), with that rule's reason.
 * @param {object} context the session's context
 */
async function fullTestSuiteRequest(context) {
  // Paused during its final check, the plan still runs it (planChecking).
  if (await planChecking(context).catch(() => false)) {
    throw notSent(`${PLAN_SUITE_RUNNING}: run the full test suite once it stops.`, "vibe64_assistant_routing_plan_running");
  }
  // The plan's rules refuse a whole run while it is built; the refusal goes to the person who pressed Run, so it says
  // when they can run it rather than the AI's own instruction (wholeCheckRefusal's words).
  if (await wholeCheckRefusal(context)) {
    const words = "This chat's plan is still being built: run the full test suite once its items are built, or after it ends.";
    throw notSent(words, "vibe64_assistant_routing_full_test_suite_refused");
  }
  return ASSISTANT_FULL_TEST_SUITE_MESSAGE;
}

// How long a message sent while a stopped turn is still ending waits for it to end, and how often it looks.
const STOPPED_TURN_WAIT_MS = 10_000;
const STOPPED_TURN_POLL_MS = 100;

/** Whether the person stopped the saved request after its turn was accepted. */
const isStoppedRequest = request => request?.stopped === true && request.delivery === "accepted" && Boolean(request.turnId);

// What the person's message that carries the plan on (or Resume) tells the plan's next turn first (15 Dec 2026).
const PERSONS_MESSAGE_FIRST = "The person's message comes first: answer it or do what it asks, then carry on with the plan.";
// The same where the plan's next step is its final check: the turn answers, and Vibe64 runs the check once it ends.
const PERSONS_MESSAGE_BEFORE_CHECK = "The person's message comes first: answer it or do what it asks. When your turn ends, " +
  "Vibe64 runs the plan's final check again by itself: don't run it, and report no outcome of the plan.";
// A failed final check's waiting kind: the person's message there is one more fix and check, and gives back the plan's
// one automatic fix.
const CHECK_FAILED = "check-failed";
// What the person's message at a failed final check tells its fix turn first (15 Dec 2026).
const PERSONS_MESSAGE_BEFORE_FIX = "The person's message comes first: answer it or do what it asks, then fix what failed in " +
  "the plan's final check, as below.";

/**
 * What the person's Resume or their message that carries a plan on starts (shared/planState.js), by one rule: the
 * person's message at a failed final check (its `waiting` kind check-failed) is one more fix and check (15 Dec 2026):
 * the plan's implementation told what failed, as the automatic fix is (`fix`), a plan its Review and Deslop completed
 * opening again for it, except in a Custom chat, whose one model only reads a plan; otherwise a plan its Review and
 * Deslop completed goes to its final check (E75, 8 Dec 2026: a
 * message paused Katie's plan in its Review and Deslop, which then completed it; Resume reopened it as "Continue
 * implementing", and each report started another Review and Deslop); every item proven is its Review and Deslop; and
 * otherwise it builds and proves (the owner, 9 Dec 2026: only proven things go to Review and Deslop; a plan an earlier
 * editor sent to its Review and Deslop with items only built comes back to it). Refused only where nothing can go on:
 * no plan, one done, one not approved yet (Implement plan starts it), or a Custom chat's implementation (its one model
 * only reads a plan). A lesson's plan goes on at every level, as Main chat's does (the owner, 23 Dec 2026).
 * @param {object} context the routing context
 * @param {string} mode the chat's mode
 * @returns {Promise<{ kind: "implement", step: object, fix?: object } | { kind: "review" | "check" }>}
 */
async function planActionStep(context, mode) {
  let plan = await readWorkPlan(context);
  const step = plan ? await currentPlanStep(context, plan) : null;
  const planState = step ? await readPlanState(context) : null;
  const current = workPlanState(step && (planState ? { ...step, planState } : step));
  if (!current || current.state === "done") throw notSent("There is no plan to go on with.", "vibe64_assistant_routing_plan_missing");
  if (current.state === "ready" && step.step === "implementation" && step.built === 0) {
    throw notSent("This plan hasn't started: Implement plan starts it.", "vibe64_assistant_routing_plan_not_approved");
  }
  const failed = planState?.waiting?.kind === CHECK_FAILED && !["custom", "fix"].includes(mode) ? planState.waiting : null;
  if (!failed && plan.status === "completed") return { kind: "check" };
  if (!failed && step.step === "review") return { kind: "review" };
  if (["custom", "fix"].includes(mode)) {
    throw notSent("A Custom chat's model only reads a plan: choose Auto, Senior or Junior to go on with it.", "vibe64_assistant_routing_plan_requires_role");
  }
  // The fix sends a completed plan back to building.
  if (plan.status === "completed") {
    await manageWorkPlan(context, { operation: "reopen", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "senior");
    plan = await readWorkPlan(context);
  }
  return { kind: "implement", step: await currentPlanStep(context, plan), ...(failed ? { fix: failed } : {}) };
}

/**
 * What a fix of a failed final check must know of how the check runs again (the owner, 10 Dec 2026: "The sharding only
 * makes sense if then only the failing tests are fixed"): the parts that failed; that, with nothing changed or only the
 * failing test files, only what failed reruns, and any other change reruns every part (checkRecords.js consultWhole);
 * that a failure the machine caused gets no change, and the check runs again (a wait would leave it to the person); and that
 * the Verification's split into parts is the person's (10 Dec 2026: an AI "fixed" a test machine's overload by undoing a
 * project's seven-part split, and the check ran the whole suite as one part). The rerun rule only for a host's run of
 * named parts, whose records Vibe64 keeps. "" for any other stop.
 * @param {{ kind: string, part?: string }} stopped why the plan waits (its `waiting`)
 */
function finalCheckRules({ kind, part }) {
  if (kind !== CHECK_FAILED) return "";
  const rerun = part ? `The final check's parts that failed: ${part}. Run again with nothing changed, or with only the ` +
    "failing test files changed, it reruns only what failed, and every other part keeps its pass; any other change (the " +
    "app's code, a shared test helper, configuration, dependencies) reruns every part. " : "";
  return `\n\n${rerun}A failure the machine caused (load, a time limit, a broken download, a part cut off) gets no change ` +
    "to the code: change nothing, say why in your reply and report the plan finished: the check runs again. Never change how " +
    "the Stack's Verification is split into parts, or what a part runs, to make the check pass: that is the person's decision.";
}

/**
 * What a fix of a failed final check asks, Vibe64's one automatic fix (assistantRoutingPlanChecks.js fixOnce) or the
 * person's message at the failed check (`persons`, their words first): the plan's implementation, told what failed
 * (its message, first error lines and log), to look at the environment first (CHECK_ENVIRONMENT_FIRST) and how the check
 * runs again (finalCheckRules), fix it and report the plan finished, at its revision in Auto as Implement plan sends it;
 * or, where it can't, to say why in its reply. Its final check runs again only while the chat's "Run full test suite
 * after plan" is on. The automatic fix never waits: its check runs again once it is through
 * (assistantRoutingOutcomes.js FIX_RECHECKS).
 * @param {{ message: string, firstLines?: string[], log?: string }} failed why the plan waits (its `waiting`)
 * @param {string} mode the chat's mode
 * @param {{ revision: string }} plan the current plan
 * @param {boolean} fullTestSuite the chat's "Run full test suite after plan" switch
 * @param {{ message: string, displayMessage?: string } | null} [persons] the person's message, which the fix answers first
 */
function fixRequest(failed, mode, plan, fullTestSuite, persons = null) {
  const lines = failed.firstLines?.length ? `\n\nIts first error lines:\n${failed.firstLines.join("\n")}` : "";
  const log = failed.log ? `\n\nThe full log: ${failed.log}` : "";
  const first = persons ? `[Vibe64: ${PERSONS_MESSAGE_BEFORE_FIX}]\n\n${persons.message}\n\n` : "";
  const end = persons ? "The check runs again once you report the plan finished."
    : "This is the plan's one automatic fix: never report wait; the check runs again once you report the plan finished.";
  return {
    message: `${first}The plan's final check failed: ${failed.message}${lines}${log}\n\n${CHECK_ENVIRONMENT_FIRST}${finalCheckRules(failed)}\n\n` +
      "Fix what failed, keep the plan's marks as they are, then report the plan " +
      `finished: its Review and Deslop${fullTestSuite ? ", then its final check, run" : " runs"} again. Preserve completed work and do not reduce scope. ` +
      "If you can't fix it, your reply tells the person in plain words what failed (the part and the test files it named), why " +
      "you think so and what you tried. Anything you need from the person (an answer, an OK, a choice, a fix outside the code) " +
      `must be a numbered question in your reply. ${end}`,
    displayMessage: persons ? persons.displayMessage || persons.message : "Fix what failed in the plan's final check.",
    ...(mode === "auto" ? { planRevision: plan.revision } : {})
  };
}

/**
 * What a request keeps of the message it was admitted with: its words, attachments, presentation and plan revision,
 * and where it came from (another session, a lesson, an orchestrator), never any other field the input carries.
 * @param {object} input the message as sent
 */
function requestInput(input) {
  return {
    ...Object.fromEntries(Object.entries(input).filter(([name]) => [
      "message", "displayMessage", "attachmentIds", "displayAttachments", "genesisTask",
      "originId", "presentation", "promptLabel", "outputSchema", "planRevision"
    ].includes(name))),
    ...(input.turnMetadata?.projectMessage || input.turnMetadata?.source || input.turnMetadata?.sender ? {
      turnMetadata: Object.fromEntries(
        ["projectMessage", "source", "sender", "orchestrator"].filter(name => input.turnMetadata[name])
          .map(name => [name, input.turnMetadata[name]])
      )
    } : {})
  };
}

/**
 * Where Implement plan can't start the plan, refused, saying how to go on. It starts it in Main chat on its own role too,
 * Senior or Junior, as Resume and the person's message carry it on there (21 Dec 2026, mobilynet: a Senior chat's new
 * plan read "Plan ready: approve it" with no way to approve it), and in a lesson at every level (the owner, 23 Dec
 * 2026). A Custom chat's model only reads a plan, and a request that works no plan of the chat's own (a task, generated
 * work, a goal's) is told to choose Auto, as before.
 * @param {string} mode the chat's mode
 * @param {boolean} ownWork the request is the chat's own work, which works its plan (Main chat's, a lesson's too)
 */
function refuseImplementPlan(mode, ownWork) {
  if (mode === "custom") throw notSent("A Custom chat's model only reads a plan: choose Auto, Senior or Junior to implement it.", "vibe64_assistant_routing_plan_requires_role");
  if (mode !== "auto" && !ownWork) throw failure("Choose Auto to implement its plan. Direct roles work from your message.", "vibe64_assistant_routing_plan_requires_auto");
}

/**
 * What the plan's next turn at its unfinished implementation asks, when the person's message carries the plan on, or
 * their Resume: the plan's own implementation, at its revision in Auto as Implement plan sends it, led by the person's
 * words (PERSONS_MESSAGE_FIRST), which the chat shows as theirs. Resume has no words to answer.
 * @param {import("./types.js").WorkPlanStep} step the plan's implementation: its progress and the items it is on
 * @param {string} mode the chat's mode
 * @param {{ revision: string }} plan the current plan
 * @param {{ message: string, displayMessage?: string }} input the person's message, or their Resume
 * @param {boolean} answers whether the person's words come first (a message, not Resume)
 */
function implementationContinued(step, mode, plan, input, answers) {
  const first = answers ? `[Vibe64: ${PERSONS_MESSAGE_FIRST}]\n\n${input.message}\n\n` : "";
  return {
    message: first +
      `Continue implementing the plan${step?.step === "implementation" ? ` (${workPlanWork(step)})` : ""}: read Plan and ` +
      `Progress again and work its remaining items. ${PLAN_ITEMS_TOGETHER} Preserve completed work and do not reduce scope.`,
    displayMessage: input.displayMessage || input.message,
    ...(mode === "auto" ? { planRevision: plan.revision } : {})
  };
}

/** Who sent a request, as it keeps them: the person's name, id, role, email and preferred name, or null. */
const submitter = (user) => user ? Object.fromEntries(["username", "id", "role", "email", "preferredName"]
  .filter((name) => user[name] !== undefined).map((name) => [name, user[name]])) : null;

/**
 * Whether the running native turn is the one the person stopped: the saved request was stopped after its turn was
 * accepted, and the turn running is that turn (or reports no id of its own).
 */
function isStoppedTurn(request, native) {
  return Boolean(native?.turn?.active) && isStoppedRequest(request) && (!native.turn.id || native.turn.id === request.turnId);
}

/**
 * The person's message between the plan's turns (item 32): it joins the plan's request as accepted steering, which
 * the plan's next turn carries (prepareFollowup), and the chat shows it at once; it stays `unanswered` until a turn
 * receives it (delivery), or answerJoined answers it. Where that step's delivery is unconfirmed (continuable), the message
 * checks it (continueRequest), so the step goes on once; a refusal there leaves the message joined, for answerJoined.
 * Called under the session's lock.
 * @param {{ records: AssistantRoutingRecords, continueRequest: Function }} routing
 * @returns {Promise<object>} the message's receipt
 */
async function joinPlan({ records, continueRequest }, sessionId, context, state, input) {
  state.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message, unanswered: true });
  await records.save(context, state);
  await records.writeMessage(context, state, input);
  const receipt = { ok: true, delivered: true, messageId: input.messageId };
  if (!continuable(state)) return receipt;
  // The message answers what the waiting turn asked (a question about a plan change, say): it no longer waits for one.
  delete state.awaitingAnswer;
  return continueRequest(sessionId, context, state).then(() => receipt, () => receipt);
}

/**
 * The request's `unanswered` steering (joinPlan, or an answer that carried the plan on), taken once no turn of the plan
 * will receive it: its request ended or its turn ended without saying where it got, its host check runs, or the plan
 * waits for the person or is paused. A plan's turn still takes it while one runs or Vibe64 sends its next step, or while
 * a step whose delivery is unconfirmed may still be that turn as the plan builds; a request the person stopped keeps it
 * (Stop stops).
 * Called under the session's lock.
 * @returns {Promise<{ input: object, user: object | null } | null>} the request of the person's own that answers it
 */
async function takeUnanswered({ records, agent }, context) {
  const sessionId = context.session.sessionId;
  const state = await read(context.runtime.store, sessionId);
  const waiting = (state?.steering || []).filter((entry) => entry.unanswered);
  if (!waiting.length || state.stopped) return null;
  const building = planRunState(await readPlanState(context).catch(() => null)) === "working";
  const busy = (await agent.sessionState(sessionId, context).catch(() => null))?.turn?.active === true;
  // A plan's step whose message may have left (Check delivery) may still be the turn that takes it.
  if (!records.checkRunning(context) && (busy || requestInFlight(state) || state.delivery === "uncertain" && building)) return null;
  for (const entry of waiting) delete entry.unanswered;
  await records.save(context, state);
  const input = {
    messageId: randomUUID(),
    message: waiting.map(({ text }) => text).join("\n\n"),
    displayMessage: `Answer my ${waiting.length === 1 ? "message" : "messages"} above.`,
    submissionKind: "send"
  };
  return { input, user: state.submittedBy || null };
}

/**
 * The person's messages that joined the plan and that no turn of it will receive (takeUnanswered) go to the AI as one
 * request of the person's own, as a message to a paused or checking plan does. Never throws: a refusal (the person's
 * own newer message being prepared, say) is logged, and the message stays in the chat for them to send again.
 * @param {{ exclusive: Function, records: AssistantRoutingRecords, send: Function, logger: RuntimeLogger,
 *   isClosing: () => boolean }} routing
 * @param {string} sessionId
 * @param {object} options the routing options of the caller
 */
async function answerJoined({ exclusive, records, agent, send, logger, isClosing }, sessionId, options) {
  try {
    if (isClosing()) return;
    const taken = await exclusive(sessionId, options, (context) => takeUnanswered({ records, agent }, context));
    if (taken) await send(sessionId, taken.input, { ...options, ...(taken.user ? { vibe64User: taken.user } : {}) });
  } catch (error) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.joined_answer_failed",
      sessionId,
      code: error?.code,
      error: error?.message
    }, "Messages that joined the plan could not be answered as a request of their own.");
  }
}

/**
 * Whether a steer joins the saved request (joinSteering): a workflow's, as always, and the person's own into any request
 * that works the chat's plan (worksPlan) while the plan is on, Senior's change to a building plan included (12 Dec 2026:
 * its steer joined nothing, so the turn the engine started for it was nobody's, and the plan's next step, refused beside
 * it, stopped the plan). Another session's message joins only a workflow's, as before.
 * @param {object} context the session's context
 * @param {object | null} request the saved request, whose turn runs
 * @param {object} input the steer
 */
const joinsRequest = async (context, request, input) => request?.workflow === true ||
  !fromAnotherSession(input) && (await readPlanState(context).catch(() => null))?.on === true && await worksPlan(context, request);

function logInterruptFailure(logger, sessionId, error) {
  logOperationalEvent(logger, "warn", {
    component: "vibe64.assistant_routing",
    event: "vibe64.assistant_routing.interrupt_failed",
    sessionId: sessionId,
    code: error?.code,
    error: error?.message
  }, "Stopping a cancelled message's turn failed; the cancel stays recorded.");
}

/**
 * Whether the engine runs a turn for a request that has ended, in Main chat with no goal holding it: its engine woken
 * again by a background task's notice (22 Dec 2026, big mesh: the person's messages joined such a turn as steering of
 * a request Vibe64 had closed, the AI's plan writes there were judged on that request's Junior role while the chat
 * said Senior, and its replies were refused). A stopped request's turn is Stop's (isStoppedTurn); a turn with no saved
 * request, or an open one's, takes the steer as before. A message never joins such a turn: it ends it, with the
 * background tasks it left running, and goes as a new request of its own. Vibe64's own (generated work, `purpose`,
 * and its notes to the chat's AI, which never start a turn) are left as they were.
 * @param {{ records: AssistantRoutingRecords, routingState: AssistantRoutingState }} routing
 * @param {{ message: { turnMetadata?: object }, options: { purpose?: string } }} sent the message and its options
 */
async function orphanTurn({ records, routingState }, sessionId, context, state, native, { message, options }) {
  if (!routingState.allowAuto || native?.turn?.active !== true || !state || requestIsOpen(state) ||
      isStoppedTurn(state, native) || options?.purpose || message?.turnMetadata?.[MAIN_CHAT_NOTE_TURN_METADATA_KEY]) return false;
  return !assistantGoalIsActive((await records.currentGoal(sessionId, context)).goal);
}

// The wait for an ended request's turn to end, once the message interrupted it (orphanTurn).
const ORPHAN_TURN_ENDING = Object.freeze({
  ending: (_state, native) => Boolean(native?.turn?.active),
  words: "The AI's earlier turn is still ending. Send your message again once it has stopped."
});

// The wait for a turn the person stopped to end (afterStoppedTurn's default).
const STOPPED_TURN_ENDING = Object.freeze({
  ending: isStoppedTurn,
  words: "The turn you stopped is still ending. Send your message again once it has stopped."
});

/**
 * Stop ends the turn: the next message is a new request, which Router routes afresh. Sent while the stopped turn is
 * still ending, it waits for that turn to end rather than join it, and is refused, unsent, if it outlasts the wait.
 * @param {SessionAgentManager} agent
 */
async function afterStoppedTurn(agent, sessionId, context, state, native, { ending, words } = STOPPED_TURN_ENDING) {
  const deadline = Date.now() + STOPPED_TURN_WAIT_MS;
  let current = native;
  while (ending(state, current)) {
    if (Date.now() >= deadline) {
      throw Object.assign(failure(words, "vibe64_assistant_routing_stopped_turn_ending"), { delivery: "not-sent" });
    }
    await new Promise(resolve => setTimeout(resolve, STOPPED_TURN_POLL_MS));
    current = await agent.sessionState(sessionId, context);
  }
  return current;
}

/**
 * The person's Pause or Resume of the chat's plan (`planAction`, 15 Dec 2026): only the person turns the plan off and
 * on, never Colleague or another session, and only where Main chat may go on with its plan, as its card offers them
 * (shared/assistantNextStep.js planControls): never in a temporary chat, or while a goal holds the chat. Pause turns it
 * off and interrupts nothing: a running turn, or a running final check, finishes and records its result, and nothing
 * starts after it (assistantRoutingOutcomes.js, decision point 2). Resume turns it on; where the plan's own turn or check
 * still runs, or Vibe64 sends its next step (or the plan waits for the person, whose next message carries it on), that
 * is all, and that turn's end goes on. Beside any other turn, or a message still being prepared, Resume is refused: its
 * turn would end as the plan's without working it, and nothing would carry the plan on. Whether a turn runs is the
 * engine's, read now, never the request's state (assistantRequestState.js). Neither writes a message to the chat.
 * Pause also pauses the chat's plan queue, "<name> paused <title>", which Resume leaves paused: only Resume queue
 * resumes it. With no plan, Resume carries on a pass run Genesis shows open (resumesPassRun). Called under the
 * session's lock.
 * @param {{ records: AssistantRoutingRecords, agent: SessionAgentManager, allowAuto: boolean, preparing: boolean,
 *   pausePlanQueue: (context: object, doing: string) => Promise<unknown>, passRun: object }} routing
 * @param {string} sessionId
 * @param {object} context
 * @param {{ planAction: string, messageId: string }} input
 * @returns {Promise<object | null>} the answer; null where Resume starts the plan's next step, as a request of the
 *   person's own (planActionStep), which turns the plan on once it is admitted
 */
async function controlPlan({ records, agent, allowAuto, preparing, pausePlanQueue, passRun }, sessionId, context, input) {
  if (!["pause", "resume"].includes(input.planAction)) {
    throw notSent("Choose Pause or Resume.", "vibe64_assistant_routing_plan_action_invalid");
  }
  if (fromColleague(input) || fromAnotherSession(input)) {
    throw notSent("Only the person pauses or resumes this chat's plan.", "vibe64_assistant_routing_plan_action_not_person");
  }
  if (!allowAuto) throw notSent("Only Main chat pauses or resumes a plan.", "vibe64_assistant_routing_plan_action_main_chat_only");
  if (assistantGoalIsActive((await records.currentGoal(sessionId, context)).goal)) {
    throw notSent("A goal holds this chat: finish or cancel it, then pause or resume its plan.", "vibe64_assistant_routing_plan_action_goal");
  }
  const record = await readPlanState(context).catch(() => null);
  const answer = { ok: true, delivered: false, messageId: input.messageId, planAction: input.planAction };
  if (input.planAction === "pause") {
    if (!record) throw notSent("There's no running plan to pause.", "vibe64_assistant_routing_plan_not_running");
    await records.setPlanOn(context, false);
    await pausePlanQueue(context, `${personName(context.vibe64User)} paused`);
    return answer;
  }
  if (!record) {
    // A pass runs with no plan (passes out of plans, 26 Dec 2026): Resume of a pass run Genesis shows open, Stop having
    // left it say, goes on as the person's message would, carrying the pass on (carriedPassRun), once no turn runs.
    if (!await resumesPassRun(passRun, context)) throw notSent("There's no paused plan to resume.", "vibe64_assistant_routing_plan_not_running");
    if (preparing || (await agent.sessionState(sessionId, context))?.turn?.active === true) {
      throw notSent("The AI's turn is still running: choose Resume once it ends.", "vibe64_assistant_routing_plan_resume_turn_active");
    }
    return null;
  }
  const request = await read(context.runtime.store, sessionId);
  const turn = (await agent.sessionState(sessionId, context))?.turn;
  const busy = turn?.active === true;
  // Retry: Resume of a plan that is on and waits for the person goes on with its next step now, as their message would
  // (its final check again, its fix, its next turn), once nothing else runs (the owner, 21 Dec 2026: every stop shows
  // its reason and Retry). A paused plan's Resume only turns it on and shows why it waited again.
  if (record.waiting && record.on !== false) {
    if (records.checkRunning(context) || requestInFlight(request) || preparing || busy) {
      throw notSent("The AI's turn is still running: choose Retry once it ends.", "vibe64_assistant_routing_plan_resume_turn_active");
    }
    return null;
  }
  // The plan's own turn runs (the engine's, on the plan's request), or Vibe64 sends its next step.
  const ownTurn = busy && requestIsOpen(request) && (!turn.id || turn.id === request.turnId);
  if (!record.waiting && !records.checkRunning(context) && !((ownTurn || requestInFlight(request)) && await worksPlan(context, request))) {
    if (preparing || busy) {
      throw notSent("The AI's turn is still running: choose Resume once it ends.", "vibe64_assistant_routing_plan_resume_turn_active");
    }
    return null;
  }
  await records.setPlanOn(context, true);
  return answer;
}

/**
 * A session with no AI chosen (one restored from an archive made before its choice became a trusted record, or copied
 * without its private records) chooses it with its first message, as a new session does: the sessions owner's
 * resolveSessionStart, for the session's own chat mode and the workspace's routing, as the person sending. The choice is
 * recorded (the store keeps it in its trusted place) before the message goes on; a routing that can't give one refuses
 * the message with its own reason. Returns the context, carrying the recorded choice.
 * @param {(input: object, options: object) => Promise<{ assistantSelection: object } | null>} resolveSessionStart
 * @param {string} sessionId
 * @param {object} context
 */
async function withSessionSelection(resolveSessionStart, sessionId, context) {
  if (vibe64AssistantSelectionFromMetadata(context.session.metadata, { required: false })) return context;
  const start = await resolveSessionStart({}, { session: context.session, vibe64User: context.vibe64User || null });
  if (!start) return context;
  const value = serializeVibe64AssistantSelection(start.assistantSelection);
  await context.runtime.store.writeMetadataValue(sessionId, VIBE64_ASSISTANT_SELECTION_METADATA, value);
  const metadata = { ...context.session.metadata, [VIBE64_ASSISTANT_SELECTION_METADATA]: value };
  return { ...context, session: { ...context.session, metadata } };
}

/**
 * What a person's message sends when it is a pass's: the open pass it carries on (carriedPassInput), or, as a plain
 * message, its answer to a finished pass's open question about its later items (passLater.js laterAnswer); otherwise
 * nothing changes.
 * @param {object | null} carried the pass it carries on (carriedPassRun)
 * @param {boolean} plain the message starts no pass and runs no suite
 */
async function passMessageInput(context, input, carried, plain) {
  if (carried) return carriedPassInput(carried, input);
  const answer = plain ? await laterAnswer(context, input) : null;
  return answer?.message ? answer : {};
}

/**
 * "Not now" to a finished pass's question about its later items (passLater.js) makes no AI turn: the person's answer
 * is recorded, and nothing more. Null for any other message.
 * @param {boolean} plain the message starts no pass and runs no suite
 */
async function notNowRecorded(records, context, state, input, plain) {
  if (!plain || !(await laterAnswer(context, input))?.notNow) return null;
  await records.writeMessage(context, state, input);
  return { ok: true, delivered: true, messageId: input.messageId };
}

/**
 * Sending: a message's admission into a new or resumed request, its routing and delivery, and the
 * shutdown that closes the requests still being prepared.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingCancellation} dependencies.cancellation
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open
 * @param {(sessionId: string, input: object, context: object) => Promise<object>} dependencies.dispatch
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {import("./types.js").WritesWhileAssistantWorks} dependencies.writesWhileAssistantWorks
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses
 * @param {(timing: object) => void} dependencies.onTiming
 * @param {Parameters<typeof withSessionSelection>[0]} dependencies.resolveSessionStart the sessions owner's choice of a
 *   new session's AI, which the first message of a session with none records
 * @param {{ begin: Function, start: Function, refusedStep: Function }} dependencies.planChecker the plan's final check
 *   (outcomes' beginPlanCheck and startPlanCheck), which the person's Resume runs again at a plan held in it, and the
 *   wait a plan's refused step leaves (refusedStep), which a refused Continue of a plan's step leaves too
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, which a steer's own turn
 *   names once its request takes it (joinSteering)
 * @param {(context: object, doing: string) => Promise<unknown>} [dependencies.pausePlanQueue] pauses the chat's plan
 *   queue for what the person did to its plan ("Ana paused"), when a plan waits in it (assistantRoutingPlanQueue.js)
 * @param {{ start: Function, status: Function, queueAdd: Function, queueNext: Function }} dependencies.passRun
 *   Genesis's pass runs (genesisPassRun.js), which each pass request starts before its first prompt and whose status
 *   says whether the person's next message carries an open pass on; NO_PASS_RUNS refuses every pass request
 */
function createAssistantRoutingAdmission({
  routingState,
  records,
  decisions,
  delivery,
  cancellation,
  agent,
  exclusive,
  open,
  dispatch,
  interrupt,
  writesWhileAssistantWorks,
  listPasses,
  onTiming,
  resolveSessionStart,
  logger,
  planChecker,
  serverRun,
  pausePlanQueue = doNothing,
  passRun
}) {
  let closing = false;
  const { continueRequest } = createAssistantRoutingContinue({ records, decisions, delivery, planChecker });

  /**
   * A steer joins the running turn, so while a Save or Update holds the agent-write lock it goes straight to that turn
   * instead of waiting for the lock, with the locked path's own checks: none while routing closes, and a message being
   * cancelled is not sent, or its turn is stopped once sent. Its entry in a workflow's steering list joins the
   * request's latest record unless the request was stopped or replaced. Null leaves every other case (no running
   * turn, a cancelled or repeated message) to the ordinary admission.
   */
  async function steerWithoutLock(sessionId, input, options) {
    if (closing) throw notSent("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
    const context = await open(sessionId, options);
    const store = context.runtime.store;
    if ((await readCancelled(store, sessionId)).some(entry => entry.messageId === input.messageId) ||
        await store.conversationMessageIdExists(sessionId, input.messageId)) return null;
    const native = await agent.sessionState(sessionId, context);
    if (!native?.turn?.active) return null;
    if (records.isCancelling(sessionId, context, input.messageId)) {
      throw notSent("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
    }
    const steered = await read(store, sessionId);
    const sent = { message: input, options };
    // A turn the person stopped, or an ended request's, takes no steering; the ordinary admission routes it.
    if (isStoppedTurn(steered, native)) return null;
    if (await orphanTurn({ records, routingState }, sessionId, context, steered, native, sent)) return null;
    const result = await dispatch(sessionId, input, context);
    if (result?.delivered === true && records.isCancelling(sessionId, context, input.messageId)) {
      await interrupt(sessionId, context).catch((error) => logInterruptFailure(logger, sessionId, error));
    }
    let persisted = null;
    if (result?.delivered === true && await joinsRequest(context, steered, input)) {
      await store.mutateSession(sessionId, async () => {
        const latest = await read(store, sessionId);
        if (!latest || latest.stopped || latest.messageId !== steered.messageId ||
            latest.steering.some(({ messageId }) => messageId === input.messageId)) return;
        joinSteering(latest, input, native.turn.id, result, serverRun.id);
        await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(latest));
        persisted = latest;
      });
    }
    if (persisted) await records.announce(context, persisted);
    return result;
  }

  async function send(sessionId, input, options) {
    const owned = Boolean(input?.messageId) && !routingState.timings.has(input.messageId);
    if (owned) routingState.timings.set(input.messageId, { started: performance.now(), stages: {} });
    try {
      return await route(sessionId, input, options);
    } finally {
      const timing = owned && routingState.timings.get(input.messageId);
      if (timing) {
        routingState.timings.delete(input.messageId);
        onTiming({
          sessionId,
          messageId: input.messageId,
          stages: timing.stages,
          elapsedMs: Math.round(performance.now() - timing.started)
        });
      }
    }
  }


  async function route(sessionId, input, options) {
    if (options.purpose && options.purpose !== "junior") throw new TypeError("Generated main-chat work must declare Junior.");
    // Each pass, Deslop and the UI pass among them, runs in its own Senior turn.
    const explicitTask = options.purpose ? "" : assistantExplicitTask(input);
    let explicit = null;
    let context;
    let state;
    let direct;
    // The person's Resume at a plan whose next step is its final check: the check runs (planChecks.beginPlanCheck).
    let checks = false;
    const task = { cancelled: false, finished: Promise.withResolvers() };
    let key;
    // A new message refused here, including while the lock is busy, has not reached the AI. Saying so lets the chat show
    // it as not sent, with Edit and Cancel, instead of an unconfirmed receipt that no delivery check can settle.
    // A retry of an existing request keeps that request's own delivery state, and the person's No to the whole-project
    // checks is no message at all.
    let refusedBeforeAdmission = !input.reviewAction;
    // The person's Pause or Resume is decided under the lock (controlPlan), never a bare steer.
    if (input.submissionKind === "steer" && !explicitTask && !input.planAction) {
      const steered = await writesWhileAssistantWorks.withoutLock(sessionId, () => steerWithoutLock(sessionId, input, options));
      if (steered) return steered;
    }
    await exclusive(sessionId, options, async (current) => {
      records.mark(input.messageId, "lock-acquired");
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      context = current;
      key = records.keyFor(sessionId, context);
      // Finish earlier cancels' cleanup first; it never blocks this admission.
      await cancellation.settle(sessionId, context).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.assistant_routing",
        event: "vibe64.assistant_routing.settle_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "Earlier cancels' cleanup failed; this message is still admitted."));
      if ((await readCancelled(context.runtime.store, sessionId)).some(entry => entry.messageId === input.messageId)) {
        throw Object.assign(
          failure("This message was cancelled. Send it again as a new message.", "vibe64_assistant_message_cancelled"),
          { delivery: "not-sent" }
        );
      }
      context = await withSessionSelection(resolveSessionStart, sessionId, context);
      if (input.planAction !== undefined) {
        const preparing = routingState.running.has(key);
        const routing = { records, agent, allowAuto: routingState.allowAuto, preparing, pausePlanQueue, passRun };
        direct = await controlPlan(routing, sessionId, context, input);
        if (direct) return;
      }
      const preferences = assistantRoutingFromMetadata(context.session.metadata) ||
        (options.purpose || explicitTask ? { mode: options.purpose || "senior" } : null);
      if (!routingState.allowAuto && preferences?.mode === "auto") {
        throw failure("Auto is available in Main chat only. Choose Senior or Junior.", "vibe64_assistant_routing_auto_main_chat_only");
      }
      // A plan has no Retry or Fix it (15 Dec 2026): a page from before that sends one is told what carries a plan on now.
      if (input.passAction !== undefined) {
        throw notSent("That plan action is gone: send a message to carry the plan on, or choose Resume.", "vibe64_assistant_routing_pass_action_invalid");
      }
      const passesRun = input.passes !== undefined;
      // A pass, passes ticked in Passes (requestedPasses) and Run the full test suite: each a Senior request of its own.
      const suiteRun = input.fullTestSuite === true && !passesRun ? await fullTestSuiteRequest(context) : "";
      explicit = suiteRun ? { name: "The full test suite", code: "full_test_suite" }
        : await requestedPasses(input, explicitTask, context, listPasses);
      if (input.reviewAction === "retry") {
        if (routingState.running.has(key)) throw failure("Wait for request preparation to finish, or stop it.", "vibe64_assistant_routing_preparation_running");
        state = await read(context.runtime.store, sessionId);
        if (!routingState.allowAuto && state?.mode === "auto") {
          throw failure("Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.", "vibe64_assistant_routing_auto_retry_unavailable");
        }
        // Check delivery, or Continue of a turn that ended without saying where it got, its engine idle.
        const busy = (await agent.sessionState(sessionId, context).catch(() => null))?.turn?.active === true;
        if (state?.messageId !== input.messageId || !continuable(state) && requestView(state, { busy }) !== "unreported") {
          throw failure("There is no pending workflow to resume.", "vibe64_assistant_routing_nothing_to_resume");
        }
        refuseContinuingForOthers(state, context.vibe64User);
        direct = await continueRequest(sessionId, context, state);
        return;
      }
      if (!preferences) {
        direct = true;
        return;
      }
      const store = context.runtime.store;
      state = await read(store, sessionId);
      if (state?.messageId === input.messageId) refusedBeforeAdmission = false;
      const duplicate = await store.conversationMessageIdExists(sessionId, input.messageId);
      records.mark(input.messageId, "duplicate-checked");
      if (duplicate) {
        if (state?.messageId === input.messageId && ["uncertain", "sending"].includes(state.delivery)) {
          settleDuplicate(state);
          await records.save(context, state);
        }
        direct = { ok: true, delivered: true, duplicate: true, messageId: input.messageId };
        return;
      }
      direct = await notNowRecorded(records, context, state, input, !explicit && !suiteRun);
      if (direct) return;
      if (state?.messageId === input.messageId &&
          (state.delivery === "uncertain" || state.delivery === "sending" && state.attemptedMessageId === input.messageId)) {
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        refuseContinuingForOthers(state, context.vibe64User);
        try {
          direct = await delivery.deliver(sessionId, context, state);
        } catch (error) {
          if (provedNotSent(error)) settleNotSent(state);
          state.error = error.message;
          await records.save(context, state);
          throw error;
        }
        return;
      }
      let native = await agent.sessionState(sessionId, context);
      records.mark(input.messageId, "native-state");
      // Stop ends the turn: the next message is a new request, also when the composer sent it as a steer of the
      // stopped turn, which it never joins. An ended request's turn the message ends the same way (orphanTurn).
      const orphan = await orphanTurn({ records, routingState }, sessionId, context, state, native, { message: input, options });
      const afterStop = orphan || isStoppedRequest(state) && (!native?.turn?.active || isStoppedTurn(state, native));
      if (isStoppedTurn(state, native)) native = await afterStoppedTurn(agent, sessionId, context, state, native);
      if (orphan) {
        // Its background tasks go with it: the engine keeps a turn open while any runs, so one it left (live, 23 Dec
        // 2026: a re-armed Monitor) would hold the new request's own turn open long after its reply.
        await stopFinishedTurnBackground(agent, sessionId, native.turn, context);
        await interrupt(sessionId, context).catch((error) => logInterruptFailure(logger, sessionId, error));
        native = await afterStoppedTurn(agent, sessionId, context, state, native, ORPHAN_TURN_ENDING);
      }
      // Steering keeps the running model and its instructions. It never goes through the classifier, even in a review turn.
      if (native?.turn?.active) {
        if (explicit) {
          throw failure(
            `${explicit.name} uses the Senior model in its own turn. Finish or stop the current turn, then send ${explicit.name} again.`,
            `vibe64_assistant_routing_${explicit.code}_turn_active`
          );
        }
        if (input.submissionKind === "send") throw failure("The assistant started another turn. Review it before sending.", "vibe64_assistant_routing_turn_started");
        // A steered message joins the running turn on that turn's mode and model,
        // even after the saved Chat mode (or Custom model) changed.
        // Steered into the plan's running turn, a message joins it and the plan goes on (item 31, 8 Dec 2026, the owner:
        // "A plan continues when a person speaks"): the turn's report goes stale, and its next one moves the plan on.
        if (await joinsRequest(context, state, input)) {
          Object.assign(task, { steeringRequestId: state.messageId, steeredTurnId: native.turn.id });
        }
        direct = true;
        return;
      }
      if (input.submissionKind === "steer" && !afterStop) {
        const completed = ["complete", "completed"].includes(native?.turn?.runState || native?.turn?.state || native?.turn?.status);
        throw Object.assign(failure(
          "That turn has finished. Send this as a new request.",
          completed ? "conversation_steer_turn_finished" : "conversation_not_steerable"
        ), { delivery: "not-sent" });
      }
      if (routingState.running.has(key)) {
        throw failure("This conversation is preparing a request. Cancel it or wait before sending another.", "vibe64_assistant_routing_request_preparing");
      }
      // The plan's record as this message found it: whether it is on decides what the message is (decision point 1, 15 Dec 2026).
      const planRecord = await readPlanState(context).catch(() => null);
      // A message never stops a plan (item 32, the owner: "A plan continues when a person speaks"): between its turns (or
      // while Senior changes it) it joins the plan's next turn (joinPlan). While the host runs the final check, it goes to
      // the AI and the check runs on, its end the plan's (E81: "unless the user presses STOP, tests must continue"); the
      // request that worked the plan ends. A message that isn't the person's own (another session's, Colleague's) never
      // joins it, and between the plan's turns starts no turn of its own, which would leave the plan nothing to go on.
      if (state?.messageId !== input.messageId && await worksPlan(context, state)) {
        const checkRuns = records.checkRunning(context);
        const sender = fromAnotherSession(input) ? { name: "another session's", code: "project" }
          : fromColleague(input) ? { name: "Colleague's", code: "colleague" } : null;
        const planNow = planRunState(planRecord);
        if (!checkRuns && sender && ["working", "checking"].includes(planNow)) {
          const words = `This chat's plan is between two of its turns, so ${sender.name} message can't start a turn now. ` +
            "Send it again once the plan's next turn runs or the plan waits for the person.";
          throw notSent(words, `vibe64_assistant_routing_${sender.code}_message_plan_between_turns`);
        }
        // Only a request whose next turn will run (Vibe64 sends it or acts on its reported step) or is unconfirmed takes it.
        if (!sender && planNow === "working" && (requestInFlight(state) || continuable(state))) {
          // A follow-up turn carries no attachments: such a message waits for the plan's running turn (a steer) or its end.
          if (input.attachmentIds?.length) {
            throw notSent("A message with attachments can't join the plan between its turns: send it while the plan's turn " +
              "runs, or once the plan waits for you, is paused or ends.", "vibe64_assistant_routing_attachments_plan_between_turns");
          }
          if (explicit) {
            const words = `${explicit.name} runs in a turn of its own: send it once the plan is paused or ends.`;
            throw notSent(words, `vibe64_assistant_routing_${explicit.code}_plan_building`);
          }
          direct = await joinPlan({ records, continueRequest }, sessionId, context, state, input);
          return;
        }
        if (checkRuns) {
          endWithPlan(state);
          await records.save(context, state);
        } else if (planNow === "checking") {
          // The AI's own check turn, between its deliveries: the message waits for it rather than end the check.
          throw notSent("The plan's final check is running: send your message again once it ends.", "vibe64_assistant_routing_plan_running");
        }
      }
      // It replaces one it can (an unsent step), and one whose turn, no longer running, ended without saying where it got.
      if (state?.messageId !== input.messageId && (assistantRoutingRequestCanBeReplaced(state) ||
          requestIsOpen(state) && state.delivery === "accepted" && !decidedStep(state))) {
        Object.assign(moveRequest(state, "stop"), { stopped: true, review: false });
        delete state.error;
        await records.save(context, state);
      }
      if (state?.messageId !== input.messageId &&
          assistantRoutingRequestIsUnresolved(state, vibe64AssistantSelectionFromMetadata(context.session.metadata))) {
        throw failure("Resolve or cancel the pending request before sending another.", "vibe64_assistant_routing_request_unresolved");
      }
      if (state?.helper && state.messageId !== input.messageId) {
        throw failure("Retry cleanup of the previous routing helper before sending another request.", "vibe64_assistant_routing_helper_cleanup_required");
      }
      // A workflow waits only once its agent has reported, while its next step is prepared.
      if (state?.messageId !== input.messageId && state?.delivery === "accepted" && state.workflow === true && requestInFlight(state)) {
        throw failure("The coding turn is preparing its next step. Wait for it to finish before sending another request.", "vibe64_assistant_routing_review_preparing");
      }
      if (state?.messageId === input.messageId) {
        if (!routingState.allowAuto && state.mode === "auto") {
          throw failure("Auto is available in Main chat only. Cancel this request and send a new one to Senior or Junior.", "vibe64_assistant_routing_auto_resend_unavailable");
        }
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        if (state.stopped) throw failure("This request was cancelled. Send your draft as a new request.", "vibe64_assistant_routing_request_stopped");
        await decisions.admitMigratedRequest(context, state);
        if (!state.attemptedMessageId) {
          moveRequest(state, "admit");
          state.delivery = state.resolvedMode ? "sending" : "routing";
          delete state.error;
          await records.save(context, state);
        }
      } else {
        const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
        const { goal, pinned: savedGoal } = await records.currentGoal(sessionId, context);
        records.mark(input.messageId, "goal-read");
        if (explicit && assistantGoalIsActive(goal)) {
          throw failure(
            `${explicit.name} can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send ${explicit.name} again.`,
            `vibe64_assistant_goal_${explicit.code}_blocked`
          );
        }
        if (!options.purpose && preferences.mode === "auto" && assistantGoalIsActive(goal) && !savedGoal) {
          throw failure("Choose Senior or Junior before working on a goal.", "vibe64_assistant_goal_auto_unsupported");
        }
        const saved = await records.readRoutingSettings();
        const pinnedGoal = assistantGoalIsActive(goal) && savedGoal;
        if (options.purpose && assistantGoalIsActive(goal) && pinnedGoal?.mode !== options.purpose) {
          throw failure("Finish or cancel the current goal before starting this Junior task.", "vibe64_assistant_goal_junior_task_blocked");
        }
        const mode = pinnedGoal?.mode || options.purpose || preferences.mode;
        const hasPlanRevision = Boolean(input.planRevision);
        // Main chat's own requests may report their plan finished, which starts its Review and Deslop, and so does a
        // Genesis pass the person started, which builds its own plan; Deslop, the UI pass, generated work, a goal,
        // temporary chats and lessons never do (a lesson's still works its plan at every level, ownWork: the owner, 23 Dec
        // 2026). Deslop must never rewrite a learner's code, and a lesson teaches Save.
        // The person's message that carries their open pass on is its next request; a pass request never has a plan.
        const carried = !explicit && !suiteRun && !options.purpose && await carriedPassRun(passRun, context, state, input);
        const previous = state; // the request before, whose unsent run a pass start may take (startPassRequest)
        const ownWork = routingState.allowAuto && mode !== "fix" && !explicitTask && !passesRun && !carried &&
          !suiteRun && !options.purpose && !assistantGoalIsActive(goal);
        const ownFinishes = ownWork && !context.runtime?.learningScope;
        // Decision point 1 (15 Dec 2026): while the plan is on, the person's own message with nothing of the plan running
        // is its next turn, answering them first (planActionStep), waiting for them or not; never Colleague's or another
        // session's (the owner), a task, generated work or a goal's, which go as ordinary messages. A step that can't go on
        // (a Custom chat's) is refused with why. Resume starts the same step with no words; paused, a message is ordinary.
        const resumes = input.planAction === "resume";
        const carries = !resumes && !hasPlanRevision && planRecord?.on === true &&
          !fromAnotherSession(input) && !fromColleague(input) && !records.checkRunning(context);
        const planStep = routingState.allowAuto && (resumes || carries) && !explicitTask && !passesRun && !carried && !suiteRun &&
          !options.purpose && !assistantGoalIsActive(goal) ? await planActionStep(context, mode) : null;
        // The person's words that a plan whose next step is its final check answers first: that turn's end runs the
        // check (`checkAfterAnswer`); Resume runs it at once.
        const answersFirst = carries && planStep?.kind === "check";
        // Another session's message is a request of its own, which never reports a plan finished, unless it carries on
        // the plan that waited.
        const finishes = ownFinishes && (!fromAnotherSession(input) || Boolean(planStep));
        // The plan as this request found it. An unreadable one refuses every Main chat request, those that never report it
        // finished too (a lesson's, a pass's, another session's: the owner, 23 Dec 2026); never a Fix chat's or Vibe64's own.
        const plan = routingState.allowAuto && mode !== "fix" && !options.purpose || planStep || hasPlanRevision ? await readWorkPlan(context) : null;
        if (hasPlanRevision) refuseImplementPlan(mode, ownWork);
        if (hasPlanRevision && (!plan || plan.status !== "active" || plan.revision !== input.planRevision)) {
          throw failure("The active plan changed. Read the current plan before sending your request.", "vibe64_assistant_routing_plan_changed");
        }
        // The plan's Review and Deslop (a built plan), on Senior; its final check, on Senior where an AI turn runs it, and
        // the person's words answered before it on Senior too.
        const reviewing = planStep?.kind === "review";
        checks = planStep?.kind === "check" && !answersFirst;
        const implementing = planStep?.kind === "implement";
        let resolvedMode = mode;
        const onSenior = explicitTask || passesRun || carried || suiteRun || reviewing || checks || answersFirst;
        if (onSenior) resolvedMode = ["custom", "fix"].includes(mode) ? mode : "senior";
        else if (mode === "auto") resolvedMode = "";
        const review = mode === "auto" && finishes;
        // Every chat's request is its agent's work from the start, Auto's too, whose Router only picks the model (the
        // owner, 22 Dec 2026); so is a plan's implementation in a chat whose requests don't review their plan (a
        // lesson's, at every level).
        const directWork = finishes || hasPlanRevision || implementing || Boolean(explicit?.start || carried);
        state = {
          messageId: input.messageId,
          input: requestInput(input),
          mode,
          resolvedMode,
          ...(explicitTask ? { task: explicitTask } : carried ? { task: carried.run.pass, passRun: carried.run } : {}),
          // The plan's Review and Deslop, in a Junior chat too.
          ...(reviewing ? { planReview: true } : {}),
          reason: explicitTask || passesRun || carried || suiteRun || reviewing ? "review" : checks ? "implementation" : answersFirst ? "conversation" : "",
          reviewsPlan: finishes,
          workPlan: !explicit?.start && !carried && (mode === "auto" || planStep || hasPlanRevision) ? plan : null,
          schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA,
          observedSelection: selection,
          configuration: pinnedGoal?.configuration || { revision: saved.revision, owner: saved.owner, nonOwner: saved.nonOwner },
          override: pinnedGoal ? pinnedGoal.override || (!pinnedGoal.configuration ? {
            role: mode,
            selection: pinnedGoal.selection
          } : undefined)
            : !options.purpose && preferences.override ? { role: mode, selection: preferences.override } : undefined,
          settingsRevision: pinnedGoal?.settingsRevision ?? saved.revision,
          status: REQUEST_MOVES.admit.to,
          delivery: resolvedMode ? "sending" : "routing",
          createdAt: new Date().toISOString(),
          review,
          workflow: directWork || reviewing || checks,
          stage: reviewing ? "review" : directWork || checks ? "implementation" : null,
          stalledTurns: 0,
          steering: [],
          planInvolved: hasPlanRevision || Boolean(planStep),
          ...(answersFirst ? { checkAfterAnswer: true } : {}),
          submittedBy: submitter(context.vibe64User)
        };
        if (implementing) {
          // At a failed final check, the person's message is one more fix and check, their words first (Resume has none).
          const fullTestSuite = runsFullTestSuite(context.session.metadata);
          const words = planStep.fix ? fixRequest(planStep.fix, mode, plan, fullTestSuite, carries ? input : null)
            : implementationContinued(planStep.step, mode, plan, input, carries);
          Object.assign(state.input, words);
        }
        // The message that carries on a plan at its Review and Deslop joins that request, whose turn leads with it.
        if (carries && reviewing) {
          state.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message });
          state.input.message = `[Vibe64: ${PERSONS_MESSAGE_FIRST}]\n\n${input.message}`;
        }
        if (answersFirst) state.input.message = `[Vibe64: ${PERSONS_MESSAGE_BEFORE_CHECK}]\n\n${input.message}`;
        Object.assign(state.input, await passMessageInput(context, input, carried, !explicit && !suiteRun));
        // Run the full test suite asks its own words, and the request keeps what it is.
        if (suiteRun) {
          Object.assign(state.input, { message: suiteRun, displayMessage: input.displayMessage || input.message, fullTestSuite: true });
        }
        state.decision = await decisions.resolve(context, state);
        // The tool at admission; main chat's is the owner's Senior and Junior tool.
        state.workflowEngineId = pinnedGoal?.workflowEngineId || state.decision.engineId;
        records.mark(input.messageId, "resolved");
        if (assistantGoalIsActive(goal) &&
            !pinnedGoal &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, selection)) {
          throw failure("Finish or cancel the current goal before changing its AI.", "vibe64_assistant_goal_ai_change_blocked");
        }
        // A goal pins its model, not a login that may have been replaced. This
        // new request captures current access; validateDecision still fences delivery.
        if (pinnedGoal?.selection &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, pinnedGoal.selection)) {
          throw failure("The goal's pinned AI is no longer available. Choose its destination before resuming.", "vibe64_assistant_goal_pinned_ai_unavailable");
        }
        state.assignments = Object.fromEntries(
          Object.entries(decisions.destinations(state.decision)).map(([role, destination]) => [role, destination.effectiveSelection])
        );
        if (explicit?.start) await startPassRequest(passRun, context, state, explicit, input, previous);
        await records.save(context, state);
        records.mark(input.messageId, "route-saved");
        // Implement plan, Resume and the person's message that carries the plan on start it Building, on (the final check
        // marks itself Checking, once Resume has turned the plan on). Why it waited goes with that; so does the plan's one
        // automatic fix after a failed final check (`automaticFix`), which the person's message carrying it on gives back.
        if (hasPlanRevision || planStep) {
          const keepsFix = planRecord?.automaticFix && planRecord.waiting?.kind !== CHECK_FAILED && !hasPlanRevision;
          if (checks) await records.setPlanOn(context, true);
          else await records.recordPlanState(context, { on: true, phase: "building", ...(keepsFix ? { automaticFix: planRecord.automaticFix } : {}) });
        }
      }
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      task.close = async () => {
        // The server's stop is not the person's Stop. A message already in its delivery may have reached the AI, so
        // its request stays as the delivery leaves it, and the next server's recovery resumes its turn, or says why
        // not, as after a crash. A message still being routed is stopped, unsent.
        if (task.delivering) return task.finished.promise;
        await cancellation.cancel(sessionId, options, { waitForCleanup: true });
        const persisted = await read(context.runtime.store, sessionId);
        if (persisted?.messageId === state.messageId && persisted.helper) {
          throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
        }
      };
      task.messageId = state.messageId;
      routingState.running.set(key, task);
    }).catch((error) => {
      if (refusedBeforeAdmission && error && typeof error === "object" && !error.delivery) error.delivery = "not-sent";
      throw error;
    });
    if (direct === true) {
      return exclusive(sessionId, options, async (current) => {
        records.mark(input.messageId, "dispatch-called");
        if (records.isCancelling(sessionId, current, input.messageId)) {
          throw Object.assign(
            failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled"),
            { delivery: "not-sent" }
          );
        }
        const result = await dispatch(sessionId, input, current);
        records.mark(input.messageId, "dispatched");
        // A Cancel that arrived during dispatch stops the turn this message started.
        if (result?.delivered === true && records.isCancelling(sessionId, current, input.messageId)) {
          await interrupt(sessionId, current).catch((error) => logInterruptFailure(logger, sessionId, error));
        }
        if (result?.delivered === true && task.steeringRequestId) {
          const persisted = await read(current.runtime.store, sessionId);
          if (persisted?.messageId === task.steeringRequestId &&
            !persisted.steering.some(({ messageId }) => messageId === input.messageId)) {
            joinSteering(persisted, input, task.steeredTurnId, result, serverRun.id);
            await records.save(current, persisted);
          }
        }
        return result;
      });
    }
    if (direct) return direct;
    // The plan's final check the host's runner runs once this request is admitted, when the person's Resume starts it.
    let checking = null;
    try {
      if (!state.resolvedMode) {
        // Auto picks only the model, once for the whole request (the owner, 22 Dec 2026): Router's choice for a message,
        // Junior for a plan's implementation (Implement plan supplies the exact plan revision, which Router never
        // reinterprets). An addressed role is an instruction, not a classifier suggestion. The request is then the
        // chosen level's own, as admitted above.
        const decision = state.input.planRevision ? { mode: "junior" } : await decisions.classify(sessionId, context, state, task, options);
        const requestedRole = /^\s*(senior|junior)(?:\s+developer)?\s*[:,]\s*\S/iu.exec(state.input.message)?.[1]?.toLowerCase();
        state.resolvedMode = requestedRole || decision.mode;
        if (fromAnotherSession(state.input) && !state.planInvolved) {
          // Another session's message is answered as a request of its own, never a stage of the plan (8 Dec 2026: taken
          // for implementation, it started a plan the owner had not approved).
          state.workPlan = null;
        } else if (!state.workflow) {
          // A lesson's request, which reviews no plan, is a workflow in Auto too: its turn reports where it got.
          Object.assign(state, { workflow: true, review: true, stage: "implementation" });
        }
      }
      if (task.cancelled) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
      return await exclusive(sessionId, options, async (current) => {
        records.mark(state.messageId, "delivery-lock-acquired");
        const persisted = await read(current.runtime.store, sessionId);
        if (task.cancelled || persisted?.stopped) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
        task.delivering = true;
        if (!checks) return delivery.deliver(sessionId, current, state);
        // The plan's final check: the host's runner runs it after the lock, or an AI turn now, the request's follow-up,
        // delivered with the selection this request was admitted with.
        state.deliverySelection ??= state.observedSelection;
        checking = await planChecker.begin(current, state);
        return { ok: true, delivered: !checking, messageId: state.messageId, verification: checking?.skipped ? "skipped" : checking ? "running" : "ai" };
      });
    } catch (error) {
      // A fully persisted cancellation needs no further mutation. Another
      // conversation starting must not turn it into a write-admission error.
      const persisted = await read(context.runtime.store, sessionId);
      if (persisted?.messageId === state.messageId && persisted.stopped &&
          !persisted.helper && !persisted.attemptedMessageId) {
        throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      }
      const cancelled = await exclusive(sessionId, options, async (current) => {
        const latest = await read(current.runtime.store, sessionId);
        if (latest?.messageId !== state.messageId) return;
        if (latest.stopped) {
          if (latest.helper) {
            latest.error = error.message;
            await records.save(current, latest);
          }
          return !latest.helper && !latest.attemptedMessageId;
        }
        if (provedNotSent(error)) delete state.attemptedMessageId;
        state.delivery = state.attemptedMessageId ? "uncertain" : "failed";
        moveRequest(state, "refuse");
        state.error = error.message;
        await records.save(current, state);
      });
      if (cancelled) throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      throw error;
    } finally {
      routingState.running.delete(key);
      task.finished.resolve();
      // The final check a Resume started runs on after its answer, as a turn's end runs it, never inside this request's
      // preparation: that held the chat for the whole check, refusing every message, and the answer waited as long
      // (7 Dec 2026). Routing's close waits for it (planChecker.start).
      if (checking) {
        planChecker.start(sessionId, checking);
      }
    }
  }

  // The person's messages that joined the plan and that no turn of it will receive, answered (answerJoined).
  const answerJoinedMessages = (sessionId, options) =>
    answerJoined({ exclusive, records, agent, send, logger, isClosing: () => closing }, sessionId, options);

  async function close() {
    closing = true;
    const tasks = [...routingState.running.values()];
    for (const task of tasks) task.cancelled = true;
    const results = await Promise.allSettled(tasks.map((task) => task.close()));
    await Promise.allSettled(routingState.settling);
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Assistant routing shutdown did not complete successfully.");
  }

  function isClosing() {
    return closing;
  }

  return Object.freeze({
    send,
    close,
    isClosing,
    answerJoined: answerJoinedMessages
  });
}

export {
  createAssistantRoutingAdmission,
  fixRequest
};
