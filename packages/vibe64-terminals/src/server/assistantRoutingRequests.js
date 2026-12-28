import { AppError } from "@jskit-ai/kernel/server/runtime";
import { VIBE64_ASSISTANT_SELECTION_METADATA, serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import {
  assistantRoutingFromMetadata,
  assistantRoutingGoalFromMetadata,
  assistantWorkflowStateIsSupported,
  assistantWorkflowMessageIds,
  assistantRunsPlanReview,
  assistantWorkflowInstructions,
  assistantWorkflowRole,
  assistantModeLabel
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { ASSISTANT_FINISHING_DEFAULTS } from "@local/vibe64-runtime/shared/assistantFinishing";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { REQUEST_OPEN, decidedStep, moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { readPlanState } from "./assistantWorkPlan.js";
import { isPassRequest } from "./passRequests.js";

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
 * (10 and 12 Dec 2026), and then it stops nothing of a plan (assistantRoutingInterruptions.js, stepWaitsForIdle).
 */
const CONVERSATION_BUSY = Object.freeze(["conversation_busy", "vibe64_assistant_routing_turn_active"]);
/**
 * The turn an engine's receipt for a message names: the turn it started, or the running turn it joined. A request's
 * turn (`turnId`) is the turn the receipt of the latest message routing delivered under it names: its own message, a
 * follow-up or resume, or a steer its engine started as a turn of its own (`joinSteering`). Whether a turn is the
 * request's (its end, its reported outcome, its act handoff and check, its interruption) is always a comparison with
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
 * A steer the AI received joins the request it was sent under; the AI's report stands until it reports again, and the
 * turn's end acts on it as long as the plan is as the report found it (assistantRoutingOutcomes.js). A steer its engine
 * started as a turn of its own, because the request's turn it was sent into ended as it went (the engine stopped that
 * turn to change the signed-in account, say), is the request's turn from then on: the request takes its id and goes on
 * (REQUEST_MOVES.steer), so its agent can report the step's outcome and the step is decided when that turn ends. The
 * turn names the run that sent the steer, as a delivered turn names its run, so its end is read against this run, never
 * against a restart that ended the turn it replaced. Only a request that is open, or ended asking the person or with a
 * refused step, takes it: one the person stopped stays stopped, and one whose turn already decided its step keeps that
 * step, which the replaced turn's end goes on with (12 Dec 2026, a Claude chat: Senior had reported its change to the
 * building plan, the person's message 9 s later started its own turn, and Junior's implementation, refused beside it,
 * stopped the plan; that refused step waits for the person's turn instead, stepWaitsForIdle).
 * The person's own steer that started a turn of its own (never another session's message) names that turn in its
 * entry.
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
  // Its turn ended unfinished (why in its error, or asking the person) as the steer started its own turn: a resume a
  // restart refused because this message was starting (assistantRoutingInterruptions.js), a refused step.
  const unfinished = request.status !== REQUEST_OPEN && ["accepted", "pending"].includes(request.delivery) &&
    Boolean(request.error || request.awaitingAnswer);
  if (!ownTurn || !steeredTurnId || request.turnId !== steeredTurnId || request.stopped || request.cancelled ||
      decidedStep(request) || !(request.status === REQUEST_OPEN && request.delivery === "accepted" || unfinished)) return;
  Object.assign(moveRequest(request, "steer"), { turnId, delivery: "accepted", serverRunId });
  // What the replaced turn's end prepared for Continue belongs to that turn.
  for (const field of ["error", "followup", "awaitingAnswer"]) delete request[field];
}

/**
 * A plan's step its delivery refused (CONVERSATION_BUSY), never sent, because another turn runs in this chat, as its
 * engine says: a steer of the person's that its engine started as a turn of its own (its steering entry names that
 * turn), or the plan's own turn its engine started again by itself (Claude Code answering a background task's notice).
 * The step is Vibe64's act on the AI's report, so it stands: it stays prepared (delivery pending), the plan as it is,
 * and goes once the engine is idle again, when that turn ends (assistantRoutingOutcomes.js), prepared afresh from the
 * conversation as it is then (item 31; the owner: "A plan continues when a person speaks"). Any other refusal or running
 * turn (a goal's, another session's message's), or a request that works no plan, is left to its caller to settle as
 * before: the plan waits for the person. Called under the session's lock.
 * @param {{ agent: { sessionState: Function }, records: { save: Function } }} owners
 * @param {object} context the routing context
 * @param {object} request the saved routing request whose step was refused, changed and saved in place
 * @param {{ code?: string }} error the refusal
 * @returns {Promise<boolean>} whether the step waits for the engine
 */
async function stepWaitsForIdle({ agent, records }, context, request, error) {
  if (!CONVERSATION_BUSY.includes(error?.code) || request.stopped || request.attemptedMessageId || !await worksPlan(context, request)) {
    return false;
  }
  const turn = (await agent.sessionState(context.session.sessionId, context).catch(() => null))?.turn;
  const turnId = turn?.active === true ? String(turn.id || "") : "";
  if (!turnId || turnId !== request.turnId && !(request.steering || []).some((entry) => entry.turnId === turnId)) return false;
  request.delivery = "pending";
  delete request.error;
  await records.save(context, request);
  return true;
}

/**
 * Whether the request runs Deslop or the UI pass the person typed on its own ("Deslop", a typed UI pass), outside the
 * plan. Run by name (`genesisTask`: Run in Passes, or a suggestion's Run), Genesis runs it as a deep run whose checklist
 * is the host's plan, as any pass's (the catch-up review, 23 Dec 2026: such a run was refused its plan, so it could never
 * finish).
 * @param {object | null} request the saved routing request
 */
function typedOutsidePlan(request) {
  return ["deslop", "ui_pass"].includes(assistantTaskPurpose(request?.task)) && !request.input?.genesisTask;
}
/**
 * The role the plan command acts as for the request's running turn: "" (read only) for a typed Deslop or UI pass
 * (typedOutsidePlan) or no working request; "review" for the plan's Review and Deslop, the one turn that completes a
 * plan; Senior for a Genesis pass the person started (the Master pass, and Deslop or the UI pass run by name, among
 * them), which makes and builds its own plan as Genesis's deep run says; otherwise the turn's own role
 * (assistantWorkflowRole), also in a turn that only answers: a person asking "Are you going to do it?" gets their plan
 * ticked. Senior and Junior change a plan alike (the owner, 22 Dec 2026: a level is only a choice of model), and a
 * Custom chat's other turns (a typed Deslop or UI pass is read only there too) change it as Senior (the owner, 23 Dec
 * 2026).
 * @param {object | null} request the saved routing request
 */
function assistantPlanRole(request) {
  const purpose = assistantTaskPurpose(request?.task);
  if (typedOutsidePlan(request) || request?.status !== REQUEST_OPEN || request.delivery !== "accepted") return "";
  if (assistantRunsPlanReview(request)) return "review";
  const role = purpose ? "senior" : assistantWorkflowRole(request);
  return role === "custom" ? "senior" : role;
}
/**
 * What a turn whose role may only tick hears when it makes, reopens or archives a plan or changes its scope (its ticks,
 * State lines and Progress are saved): which turn it is, and how the person gets the rest.
 * @param {object | null} request the saved routing request
 */
function readOnlyPlanRefusal(request) {
  const role = assistantPlanRole(request);
  const only = ", so it can update ticks, State lines and Progress but can't make, reopen or archive a plan or change its " +
    "scope: that was not saved.";
  // A Genesis pass makes its own plan (assistantPlanRole): only a typed Deslop or UI pass is outside the plan.
  const task = typedOutsidePlan(request) ? { deslop: "Deslop", ui_pass: "the UI pass" }[assistantTaskPurpose(request.task)] : "";
  const next = task
    ? `This turn runs ${task}, which the person started on its own, outside the plan${only} Say in your reply what the ` +
      "plan should record; the person gets it on the plan by asking for it in a new message once this turn ends."
    : role === "fix"
      ? `This is a ${assistantModeLabel("fix")} chat${only} Tell the person to ask for the plan change in Main chat ` +
        "once this repair is done."
      : `This turn belongs to no running request of this chat${only} Tell the person what the plan should record; ` +
        "they get it by asking for it in a new message in this chat.";
  return failure(`${next} Do not repeat the plan command.`, "vibe64_work_plan_read_only");
}
const usesWorkPlan = state => state.planInvolved === true;
/**
 * Whether the chat's request works the chat's plan now, as the plan's own record says (plans/state.json), never the
 * request's fields alone (11 Dec 2026: Stop left a plan the AI had started Building with nothing running, the request's
 * fields saying it wasn't the plan's). Building and on, the chat's one request of the person's own (never another
 * session's or Colleague's, the owner, 15 Dec 2026) is the plan's, however the plan started:
 * the person's message joins it, and a turn that ends unfinished, asks or waits leaves the plan waiting for the person,
 * whose next message carries it on. Paused (15 Dec 2026), only the request that was the plan's as the person paused it
 * (`planInvolved`) still is, so its turn ends as the plan's and starts nothing: a message while paused is a request of
 * its own. A plan
 * waiting for the person has no request working it. Checking, the request that runs the check is (an AI
 * turn's, or the one the host's check started under); a message beside the host's check is a request of its own, and
 * Stop stops the check (records.checkRunning). A pass request never works the plan.
 * @param {object} context the chat's context: its plan is the chat's
 * @param {object | null} request the saved routing request
 */
async function worksPlan(context, request) {
  // A pass request runs no plan (passes out of plans, 26 Dec 2026), whatever the plan's record says.
  if (!request || isPassRequest(request)) return false;
  const record = await readPlanState(context).catch(() => null);
  if (!record || record.waiting) return false;
  if (record.phase === "checking") return assistantRunsWholeChecks(request) || request.planVerification?.status === "running";
  // A request that isn't the person's own (another session's, Colleague's) is its own, never the plan's by the flag.
  return request.planInvolved === true || record.on && !fromAnotherSession(request.input) && !fromColleague(request.input);
}
/**
 * Whether the request was a step of a plan: its Review and Deslop, an implementation from it, or Senior's start of it
 * from the queue. Read only once the plan is gone (archived, by the person, a turn or Vibe64), when no plan state is
 * left to say so: such a request ends with its plan (endWithPlan). While a plan exists its state decides (worksPlan).
 * @param {object | null} request the saved routing request
 */
const wasPlanStep = (request) => Boolean(request) && usesWorkPlan(request) &&
  ["review", "implementation", QUEUED_START_STAGE].includes(request.stage);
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
  moveRequest(request, "planEnd");
  for (const field of STEP_FIELDS) delete request[field];
}
function failure(message, code) {
  return new AppError(409, message, { code });
}
/** A refusal before the message reached the AI: the chat shows it as not sent, with Edit and Cancel. */
const notSent = (message, code) => Object.assign(failure(message, code), { delivery: "not-sent" });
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
 * Why a report is refused as not the active request's and turn's, naming the open request's identity once its turn is
 * accepted, so the turn reports with it at once (F95, 27 Dec 2026: a turn started from the person's answer to a numbered
 * question reported with the question's turn's identity, read in that earlier turn and still in its conversation, and
 * was refused with nothing to say which one counts). With no turn of an open request accepted, there is none to name.
 * @param {object | null} state the session's request
 */
function outcomeMismatch(state) {
  const words = "The workflow outcome does not match the active request and turn.";
  if (!state || state.status !== REQUEST_OPEN || state.stopped || state.delivery !== "accepted" || !state.turnId) return words;
  const identity = JSON.stringify({ messageId: state.messageId, turnId: state.turnId, stage: state.stage });
  return `${words} This turn's workflow identity is ${identity}: an identity read in an earlier turn no longer counts. ` +
    "Report again with this one.";
}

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
// How a pass request's run finishes (passes out of plans, 26 Dec 2026), after the workflow's own outcome rules, which it
// overrides where they speak of a plan: a Save during the run would rebase the commits its steps are recorded at.
const PASS_OUTCOME = "This request runs a Genesis pass, with no plan: its run's steps are Genesis's (vibe64-helper pass status). " +
  "Read every ledger file, fix and record each finding (vibe64-helper pass finding), run the focused tests of what you " +
  "changed together, commit everything and end your turn: at every turn's end Vibe64 reads the run's state and moves " +
  "it on once those hold, whatever you report. Where you would ask the person, take your recommended option and go " +
  "on. Vibe64 then runs the run's Review and Deslop as its own turn, has Genesis record the pass and saves the work; " +
  "a pass has no final check, and the whole Verification runs only when the person asks: never run " +
  "vibe64-helper session save during the pass, nor a check per finding.";
/**
 * The workflow outcome instructions a routed turn opens with (assistantRoutingDelivery.js), or "" for a turn that gets
 * none: a request that asks only for a reply, and the plan's final check run by the AI, whose request carries its own.
 * The chat's "Save changes" switch shapes the text. A pass request's end with them how its run finishes (PASS_OUTCOME).
 * @param {object} request the routing request
 * @param {Record<string, string>} metadata the chat's metadata
 */
function routingOutcomeInstructions(request, metadata) {
  if (assistantRunsWholeChecks(request) || !request.workflow) return "";
  const instructions = assistantWorkflowInstructions(request, { autoSave: savesAutomatically(metadata) });
  return isPassRequest(request) ? `${instructions}\n${PASS_OUTCOME}` : instructions;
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
  return request?.status === REQUEST_OPEN && request.delivery === "accepted" && !request.stopped
    ? routingOutcomeInstructions(request, metadata) : "";
}
function parseRequest(value) {
  const request = value ? JSON.parse(value) : null;
  if (request && request.schemaVersion !== ASSISTANT_ROUTING_REQUEST_SCHEMA) {
    throw failure("This chat's saved work was made by an older version, and this workspace has not finished its pending update. Ask the workspace owner to finish the update, then send your message again.", "vibe64_assistant_workflow_upgrade_required");
  }
  if (request && !assistantWorkflowStateIsSupported(request)) {
    throw failure("This chat's saved work is in a state this version cannot read. Ask the workspace owner to look at it before you go on; nothing was changed.", "vibe64_assistant_workflow_invalid");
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
    if (request.status === REQUEST_OPEN) {
      Object.assign(moveRequest(request, "stop"), {
        stopped: true,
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
  automaticTurn,
  CANCELLED_KEY,
  CONVERSATION_BUSY,
  MAX_CANCELLED_MESSAGES,
  QUEUED_START_STAGE,
  STATE_KEY,
  activeMessage,
  assistantCancelledMessageIds,
  assistantPlanRole,
  assistantRoutingRequestForMessage,
  compactionOutcomeInstructions,
  endWithPlan,
  failure,
  fromAnotherSession,
  fromColleague,
  noticeKey,
  notSent,
  readOnlyPlanRefusal,
  followupConversation,
  joinSteering,
  stepWaitsForIdle,
  steeringLine,
  wasPlanStep,
  worksPlan,
  prepareCopiedAssistantRouting,
  read,
  readCancelled,
  outcomeMismatch,
  receiptTurnId,
  recentVisibleMessages,
  routingOutcomeInstructions,
  runsFullTestSuite,
  savesAutomatically,
  typedOutsidePlan,
  worksInParallel,
  usesWorkPlan,
  withSelection
};
