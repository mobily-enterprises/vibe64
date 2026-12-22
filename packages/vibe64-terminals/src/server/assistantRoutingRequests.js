import { AppError } from "@jskit-ai/kernel/server/runtime";
import { VIBE64_ASSISTANT_SELECTION_METADATA, serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import {
  assistantRoutingFromMetadata,
  assistantRoutingGoalFromMetadata,
  assistantWorkflowStateIsSupported,
  assistantWorkflowMessageIds,
  assistantRunsPlanReview,
  assistantWorkflowInstructions,
  assistantWorkflowRole
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { ASSISTANT_FINISHING_DEFAULTS } from "@local/vibe64-runtime/shared/assistantFinishing";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { readPlanState } from "./assistantWorkPlan.js";

/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

const STATE_KEY = "assistant_routing_request";
// The stage of the Senior turn that starts the next queued plan: it compares the plan with the code before it is built
// (assistantRoutingPlanQueue.js).
const QUEUED_START_STAGE = "queued-start";
// Since 20261205-plan-review-only: a plan has no passes; its Review and Deslop is the review stage's `planReview`.
const ASSISTANT_ROUTING_REQUEST_SCHEMA = 8;
// Messages the person cancelled in this chat, newest last and bounded. A send
// never admits one again, and a snapshot never offers one for recovery.
const CANCELLED_KEY = "assistant_cancelled_messages";
const MAX_CANCELLED_MESSAGES = 50;

const activeMessage = state => state.followup || state.input;
/**
 * A delivery refused because a turn is already starting or running in the conversation: JSKIT's refusal while a
 * message is admitted, and routing's while its turn runs (assistantRoutingDelivery.js). The person's message makes it
 * (10 and 12 Dec 2026), and then it stops nothing of a plan (assistantRoutingInterruptions.js, takePersonsTurn).
 */
const CONVERSATION_BUSY = Object.freeze(["conversation_busy", "vibe64_assistant_routing_turn_active"]);
/**
 * The turn an engine's receipt for a message names: the turn it started, or the running turn it joined. A request's
 * turn (`turnId`) is the turn the receipt of the latest message routing delivered under it names: its own message, a
 * follow-up or resume, or a steer its engine started as a turn of its own (`joinSteering`). Whether a turn is the
 * request's (its end, its reported outcome, its plan handoff and check, its interruption) is always a comparison with
 * that one id, so a turn that replaced another is the request's from its receipt on, and the replaced turn's end is no
 * longer the request's to decide.
 * @param {{ turnId?: string, turn?: { id?: string }, codexAgentTurn?: { turnId?: string } } | null} result
 */
const receiptTurnId = result => result?.turnId || result?.turn?.id || result?.codexAgentTurn?.turnId || "";

/**
 * The line a turn's message names the request's accepted steering with: each entry's id and text, never whether a turn
 * received it yet (`unanswered`, a message that joined between the plan's turns, item 32).
 * @param {{ messageId: string, text: string }[] | undefined} steering the request's accepted steering
 */
const steeringLine = (steering) => `Accepted steering: ${JSON.stringify((steering || []).map(({ messageId, text }) => ({ messageId, text })))}`;

/**
 * Whether the request's turn decided its step before it ended: it reported its outcome, handed the request on to the
 * turn that may do it (a plan change to Senior, an action to an implementation turn), or queued a plan that became
 * current at once, whose first turn starts as it ends (queuedStart).
 * @param {object} request the saved routing request
 */
const decidedStep = (request) => [request.outcome, request.planHandoff, request.actHandoff, request.queuedStart]
  .some((decided) => Boolean(decided) && decided.turnId === request.turnId);

/**
 * A steer the AI received joins the request it was sent under, whose reported outcome it makes stale. A steer its
 * engine started as a turn of its own, because the request's turn it was sent into ended as it went (the engine
 * stopped that turn to change the signed-in account, say), is the request's turn from then on: the request takes its
 * id and works on, as if its own turn had taken the steer, so its agent can report the step's outcome and the step is
 * decided when that turn ends. The end of the turn it replaced then matches no request. The turn names the run that
 * sent the steer, as a delivered turn names its run, so its end is read against this run, never against a restart that
 * ended the turn it replaced. A request the person stopped, one that finished, and one whose next step is being sent or
 * has been sent stay as they are.
 * The person's own steer that started a turn of its own (never another session's message) names that turn in its
 * entry. Where the request's turn had decided its step as it ended (decidedStep), the steer never reached that turn:
 * the step stands, the turn's end goes on with it, and a step refused because the person's turn runs waits for that
 * turn's end (takePersonsTurn; 12 Dec 2026, a Claude chat: Senior had reported its change to the building plan, the
 * person's message 9 s later started its own turn, and Junior's implementation, refused beside it, stopped the plan).
 * @param {object} request the saved routing request, changed in place
 * @param {{ messageId: string, message: string, displayMessage?: string, turnMetadata?: object }} input the steer
 * @param {string} steeredTurnId the running turn the steer was sent into
 * @param {object} result the engine's receipt for the steer
 * @param {string} serverRunId the editor run that sent the steer (turnInterruptions.js)
 */
function joinSteering(request, input, steeredTurnId, result, serverRunId) {
  const turnId = receiptTurnId(result);
  const ownTurn = result?.deliveryMode === "new_turn" && Boolean(turnId) && turnId !== request.turnId;
  const persons = ownTurn && !fromAnotherSession(input);
  request.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message, ...(persons ? { turnId } : {}) });
  const undecided = request.status === "working" && request.delivery === "accepted";
  if (persons && undecided && decidedStep(request)) return;
  // A report the steer made stale: a turn that then ends without another goes on with its step (afterTurn, item 31).
  if (request.outcome) Object.assign(request, { reportSteered: request.outcome.turnId, steeredOutcome: request.outcome });
  delete request.outcome;
  // Its turn ended unfinished (why in its error, or asking the person) as the steer started its own turn: a resume a
  // restart refused because this message was starting (assistantRoutingInterruptions.js), a refused step.
  const unfinished = request.status === "complete" && ["accepted", "pending"].includes(request.delivery) &&
    Boolean(request.error || request.awaitingAnswer);
  if (!ownTurn || !steeredTurnId || request.turnId !== steeredTurnId || request.stopped || request.cancelled ||
      !(undecided || unfinished)) return;
  Object.assign(request, { turnId, status: "working", delivery: "accepted", serverRunId });
  // What the replaced turn's end prepared for Continue belongs to that turn.
  for (const field of ["error", "followup", "awaitingAnswer"]) delete request[field];
}

/**
 * A plan's step its delivery refused (CONVERSATION_BUSY), never sent, while a turn of the person's own runs in this
 * chat: a steer of theirs that its engine started as a turn of its own (joinSteering), or the plan's own turn, which
 * its engine resumed by itself after it ended (Claude Code answering a background task's notice). That turn carries the
 * plan, as a steer the plan's own turn took does (item 31; the owner: "A plan continues when a person speaks"): the request takes
 * it as its turn, and that turn's end without a report goes on with the step (reportSteered), as prepared, its stage
 * included. Nothing else starts, and the plan keeps its state. Any other refusal or running turn (a goal's, another
 * session's message's), or a request that works no plan, is left as it is, for its caller to settle as before.
 * Called under the session's lock.
 * @param {{ agent: { sessionState: Function }, records: { save: Function }, serverRun: { id: string } }} owners
 * @param {object} context the routing context
 * @param {object} request the saved routing request whose step was refused, changed and saved in place
 * @param {{ code?: string }} error the refusal
 * @returns {Promise<boolean>} whether the request took the person's turn
 */
async function takePersonsTurn({ agent, records, serverRun }, context, request, error) {
  if (!CONVERSATION_BUSY.includes(error?.code) || request.stopped || request.attemptedMessageId || !await worksPlan(context, request)) {
    return false;
  }
  const turn = (await agent.sessionState(context.session.sessionId, context).catch(() => null))?.turn;
  const turnId = turn?.active === true ? String(turn.id || "") : "";
  // The person's own turn, or the plan's own turn its engine resumed by itself after it ended (a background task's
  // notice in Claude Code, 19 Dec 2026), never another's.
  if (!turnId || (turnId !== request.turnId && !(request.steering || []).some((entry) => entry.turnId === turnId))) return false;
  Object.assign(request, { turnId, status: "working", delivery: "accepted", serverRunId: serverRun.id, reportSteered: turnId });
  // What the refused step prepared is sent afresh when the person's turn ends, from the conversation as it is then.
  for (const field of ["followup", "outcome", "error"]) delete request[field];
  await records.save(context, request);
  return true;
}

/**
 * The role the plan command acts as for the request's running turn: "" (read only) for a task or no working request;
 * "review" for the plan's Review and Deslop, the one turn that completes a plan; otherwise the turn's own role
 * (assistantWorkflowRole: Senior for Auto's check of a review Junior did, which completes no plan), so a Senior, Junior
 * or Custom chat's agent keeps its own, also in a turn that only answers (reason conversation): a person asking "Are
 * you going to do it?" gets their plan ticked.
 * @param {object | null} request the saved routing request
 */
function assistantPlanRole(request) {
  if (assistantTaskPurpose(request?.task) || request?.status !== "working" || request.delivery !== "accepted") return "";
  return assistantRunsPlanReview(request) ? "review" : assistantWorkflowRole(request);
}
// The plan roles that may change the plan in some way; any other may only read it.
const PLAN_CHANGING_ROLES = Object.freeze(["senior", "review", "junior"]);
/**
 * Whether the request's running turn hands a plan change to Senior's planning turn: in Auto only, for a routed turn
 * whose role may not make it (Junior's) and for a turn Router took for conversation, whose plan request Senior's
 * planning turn makes, never for a task.
 * @param {object | null} request the saved routing request
 */
function assistantPlanHandsOff(request) {
  return request?.mode === "auto" && !request.stopped && Boolean(request.turnId) && !assistantTaskPurpose(request.task) &&
    request.status === "working" && request.delivery === "accepted" &&
    (request.reason === "conversation" || !["senior", "review"].includes(assistantPlanRole(request)));
}
/**
 * Whether the request's running turn hands an action it was asked for on to a turn that may act (`plan act`): a turn
 * that may only answer (reason conversation: Router's) or only plan (Auto's planning), never a task or a turn that may
 * act already.
 * @param {object | null} request the saved routing request
 */
function assistantActHandsOn(request) {
  return Boolean(request) && !request.stopped && Boolean(request.turnId) && !assistantTaskPurpose(request.task) &&
    request.status === "working" && request.delivery === "accepted" &&
    (request.reason === "conversation" && !request.stage || request.mode === "auto" && request.stage === "planning");
}
const usesWorkPlan = state => state.planInvolved === true;
/**
 * Whether the chat's request works the chat's plan now, as the plan's own record says (plans/state.json), never the
 * request's fields alone (11 Dec 2026: Stop left a plan the AI had started Building with nothing running, the request's
 * fields saying it wasn't the plan's). Building and on, the chat's one request of the person's own (never another
 * session's or Colleague's, the owner, 15 Dec 2026) is the plan's, however the plan started:
 * the person's message joins it, and a turn that ends unfinished, asks or waits leaves the plan waiting for the person,
 * whose next message carries it on. Paused (15 Dec 2026), only the request that was the plan's as the person paused it
 * (`planInvolved`, or Senior's change to the building plan, whose implementation then goes on: `resumeImplementation`)
 * still is, so its turn ends as the plan's and starts nothing: a message while paused is a request of its own. A plan
 * waiting for the person has no request working it. Checking, the request that runs the check is (an AI
 * turn's, or the one the host's check started under); a message beside the host's check is a request of its own, and
 * Stop stops the check (records.checkRunning).
 * @param {object} context the chat's context: its plan is the chat's
 * @param {object | null} request the saved routing request
 */
async function worksPlan(context, request) {
  if (!request) return false;
  const record = await readPlanState(context).catch(() => null);
  if (!record || record.waiting) return false;
  if (record.phase === "checking") return assistantRunsWholeChecks(request) || request.planVerification?.status === "running";
  const plans = request.planInvolved === true || request.resumeImplementation === true;
  // A request that isn't the person's own (another session's, Colleague's) is its own, never the plan's by the flag.
  return plans || record.on && !fromAnotherSession(request.input) && !fromColleague(request.input);
}
/**
 * Whether the request was a step of a plan: its Review and Deslop, Senior's review of it, an implementation from it,
 * Senior's start of it from the queue, or Senior's change to it while it is built. Read only once the plan is gone
 * (archived, by the person, a turn or Vibe64), when no plan state is left to say so: such a request ends with its plan
 * (endWithPlan). While a plan exists its state decides (worksPlan).
 * @param {object | null} request the saved routing request
 */
const wasPlanStep = (request) => Boolean(request) && (usesWorkPlan(request) &&
  ["review", "implementation", QUEUED_START_STAGE].includes(request.stage) ||
  request.resumeImplementation === true);
// What a request keeps only while its step can go on: what Continue would send, the reported outcome it would act on,
// and what it waits for.
const STEP_FIELDS = Object.freeze(["followup", "outcome", "error", "awaitingAnswer"]);
/**
 * The key a request's chat notices share: its latest turn's id, or its own messageId for a request that sent nothing
 * (a Continue that ended with its plan, say), so each request's notices are its own.
 * @param {{ turnId?: string, messageId: string }} request the saved routing request
 */
const noticeKey = (request) => request.turnId || request.messageId;
/**
 * A request whose step belongs to a plan ends with that plan, however the plan ends: finished by Vibe64, archived by
 * the person, or archived by a turn. It is complete, with nothing left to continue or wait for, so the next step offers
 * no Continue for a step of a plan that is gone. Changes the request in place; its caller saves it.
 * @param {object} request the saved routing request
 */
function endWithPlan(request) {
  request.status = "complete";
  for (const field of [...STEP_FIELDS, "resumeImplementation"]) delete request[field];
}
function failure(message, code) {
  return new AppError(409, message, { code });
}
/**
 * Whether the chat's requests ask the AI to work in parallel: its Work in parallel switch, on by default (a chat without
 * preferences, as a direct send has, keeps the default). Unreadable preferences leave the default too: the line asks
 * for nothing a check refuses.
 * @param {Record<string, string>} metadata the chat's metadata
 */
function worksInParallel(metadata) {
  try {
    return (assistantRoutingFromMetadata(metadata) || ASSISTANT_FINISHING_DEFAULTS).workInParallel === true;
  } catch {
    return ASSISTANT_FINISHING_DEFAULTS.workInParallel;
  }
}

/**
 * Whether a finished plan runs its full test suite: the chat's Run full test suite after plan switch, on by default (a
 * chat without preferences keeps the default). Unreadable preferences leave the default too, so a check is never
 * skipped by a record nobody can read.
 * @param {Record<string, string>} metadata the chat's metadata
 */
function runsFullTestSuite(metadata) {
  try {
    return (assistantRoutingFromMetadata(metadata) || ASSISTANT_FINISHING_DEFAULTS).fullTestSuite === true;
  } catch {
    return ASSISTANT_FINISHING_DEFAULTS.fullTestSuite;
  }
}

/**
 * Whether a message is another session's (projectMessage.js sets its turnMetadata; no browser or Colleague input can):
 * a request of its own, never a step of this chat's plan, and not the person's message, so it never carries the plan on.
 * @param {{ turnMetadata?: Record<string, unknown> } | undefined} input the message as sent, or a request's input
 */
const fromAnotherSession = (input) => Boolean(input?.turnMetadata?.projectMessage);

/**
 * Whether a message is Colleague's (its MCP door, the sessions owner's sendMainChatMessage, marks it with the
 * orchestrator only server code sets): sent for the person, yet never the person's own, so it never carries a waiting
 * plan on and never pauses or resumes one (the owner, 15 Dec 2026: only the person's own messages carry the plan on).
 * @param {{ turnMetadata?: Record<string, unknown> } | undefined} input the message as sent, or a request's input
 */
const fromColleague = (input) => Boolean(input?.turnMetadata?.orchestrator);

/**
 * Whether finished work is saved automatically now: the chat's Automatically
 * save changes switch. Unreadable preferences save nothing.
 */
function savesAutomatically(metadata) {
  try {
    return assistantRoutingFromMetadata(metadata)?.autoSave === true;
  } catch {
    return false;
  }
}
/** Whether an Auto request's turn reports a workflow outcome: its planning, implementation and review turns do, its
 * conversation turns do not. */
const assistantAutoOutcome = (request) => request.mode === "auto" && (request.workflow || request.stage === "planning");
/**
 * The workflow outcome instructions a routed turn opens with (assistantRoutingDelivery.js), or "" for a turn that gets
 * none: a conversation turn, and the plan's final check run by the AI, whose request carries its own. The chat's
 * "Save changes" and "Run full test suite after plan" switches shape the text.
 * @param {object} request the routing request
 * @param {Record<string, string>} metadata the chat's metadata
 */
function routingOutcomeInstructions(request, metadata) {
  return !assistantRunsWholeChecks(request) && (request.workflow || assistantAutoOutcome(request))
    ? assistantWorkflowInstructions(request, { autoSave: savesAutomatically(metadata), fullTestSuite: runsFullTestSuite(metadata) })
    : "";
}
/**
 * What an engine steers back into a running turn once it has compacted that turn's context (JSKIT's afterCompaction;
 * 16 Dec 2026: a compaction replaced an Auto turn's opening message with the model's summary, and the turn ended
 * without the outcome it was told to report): the outcome instructions of the chat's running request, rebuilt from its
 * saved record as its delivery built them, or "" when no request of this chat runs or it gets none. Never a guess.
 * @param {object | null} request the chat's saved routing request
 * @param {Record<string, string>} metadata the chat's metadata
 */
function compactionOutcomeInstructions(request, metadata) {
  return request?.status === "working" && request.delivery === "accepted" && !request.stopped
    ? routingOutcomeInstructions(request, metadata) : "";
}
function parseRequest(value) {
  const request = value ? JSON.parse(value) : null;
  if (request && request.schemaVersion !== ASSISTANT_ROUTING_REQUEST_SCHEMA) {
    throw failure("Saved workflow needs the candidate stopped-service state upgrade.", "vibe64_assistant_workflow_upgrade_required");
  }
  if (request && !assistantWorkflowStateIsSupported(request)) {
    throw failure("Saved workflow has an unsupported state. Inspect it before continuing.", "vibe64_assistant_workflow_invalid");
  }
  return request;
}
/** The saved request whose routed message or automatic follow-up is the given turn. */
function assistantRoutingRequestForMessage(metadata, isMessage) {
  const request = parseRequest(metadata?.[STATE_KEY]);
  return request && assistantWorkflowMessageIds(request).some(isMessage) ? request : null;
}
/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
function read(store, sessionId) {
  return store.readMetadataValue(sessionId, STATE_KEY).then(parseRequest);
}
function parseCancelled(value) {
  try {
    const list = JSON.parse(value || "[]");
    return Array.isArray(list) ? list.filter(entry => typeof entry?.messageId === "string" && entry.messageId) : [];
  } catch {
    return [];
  }
}
/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
const readCancelled = async (store, sessionId) => parseCancelled(await store.readMetadataValue(sessionId, CANCELLED_KEY));
/** The ids of the messages the person cancelled in this chat. */
function assistantCancelledMessageIds(metadata) {
  return parseCancelled(metadata?.[CANCELLED_KEY]).map(entry => entry.messageId);
}

/** Only the host's stopped disposable copy may drop these process handles. */
function prepareCopiedAssistantRouting(metadata = {}) {
  const patch = {};
  if (metadata.assistant_goal_intent) patch.assistant_goal_intent = "null";
  const request = parseRequest(metadata[STATE_KEY]);
  if (request) {
    if (request.status !== "complete") {
      Object.assign(request, {
        stopped: true,
        status: "complete",
        error: "Copied workflow is stopped. Check delivery before sending its message again."
      });
    }
    if (request.helper) request.helper.executionId = "";
    // Keep uncertain delivery and the original message/turn receipt intact.
    patch[STATE_KEY] = JSON.stringify(request);
  }
  const goal = assistantRoutingGoalFromMetadata(metadata);
  if (goal?.status === "active") patch.assistant_routing_goal = JSON.stringify({ ...goal, status: "paused" });
  return patch;
}
// The visible messages an automatic step is decided on, which its delivery compares with the conversation then.
const FOLLOWUP_SNAPSHOT_MESSAGES = 5;

/** Whether the turn's user message is Vibe64's own (a note to the main chat is the app's) or a request's follow-up. */
const automaticTurn = (turn) => turn.metadata?.actorId === "app" || Boolean(turn.metadata?.assistantRouting?.parentMessageId);

function visibleMessages(turns, limit) {
  return turns.flatMap((turn) => [
    ...(turn.user ? [{ role: "user", text: turn.user.text, ...(automaticTurn(turn) ? { automatic: true } : {}) }] : []),
    ...(turn.messages || []).filter(({ role }) => role === "assistant").map(({ text }) => ({ role: "assistant", text }))
  ]).slice(-limit);
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {number} limit
 */
async function recentVisibleMessages(store, sessionId, limit) {
  return visibleMessages(await store.readConversationTail(sessionId, { userLimit: limit }), limit);
}

/**
 * What an automatic step is decided on in the conversation: its latest visible messages, which its delivery compares
 * with the conversation then.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function followupConversation(store, sessionId) {
  const turns = await store.readConversationTail(sessionId, { userLimit: FOLLOWUP_SNAPSHOT_MESSAGES });
  return { messages: visibleMessages(turns, FOLLOWUP_SNAPSHOT_MESSAGES) };
}

function withSelection(context, selection) {
  return {
    ...context,
    assistantSelection: selection,
    session: {
      ...context.session,
      metadata: {
        ...context.session.metadata,
        [VIBE64_ASSISTANT_SELECTION_METADATA]: serializeVibe64AssistantSelection(selection)
      }
    }
  };
}

export {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  CANCELLED_KEY,
  CONVERSATION_BUSY,
  MAX_CANCELLED_MESSAGES,
  PLAN_CHANGING_ROLES,
  QUEUED_START_STAGE,
  STATE_KEY,
  activeMessage,
  assistantCancelledMessageIds,
  assistantPlanHandsOff,
  assistantActHandsOn,
  assistantAutoOutcome,
  assistantPlanRole,
  assistantRoutingRequestForMessage,
  compactionOutcomeInstructions,
  endWithPlan,
  failure,
  fromAnotherSession,
  fromColleague,
  noticeKey,
  followupConversation,
  joinSteering,
  takePersonsTurn,
  steeringLine,
  wasPlanStep,
  worksPlan,
  prepareCopiedAssistantRouting,
  read,
  readCancelled,
  receiptTurnId,
  recentVisibleMessages,
  routingOutcomeInstructions,
  runsFullTestSuite,
  savesAutomatically,
  worksInParallel,
  usesWorkPlan,
  withSelection
};
