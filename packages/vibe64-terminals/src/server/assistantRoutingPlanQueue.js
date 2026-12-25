// The session's plan queue at work: the next queued plan becomes the current plan and starts by itself once the plan
// before it is completed and saved (or archived, with Automatically save changes off). Its first turn is Senior's
// (stage queued-start), which compares the plan with the code as it is now before anything is built; its handoff then
// builds the plan as Implement plan does, as the person who queued it. The queue's records are workPlanQueue.js's,
// under the plan's own lock (assistantWorkPlan.js); who queued each plan, and from where, is Vibe64's trusted record of
// its queueing (planQueueQueuers.js), never its file; this module decides when one starts.
import { REQUEST_MOVES, REQUEST_OPEN, moveRequest, requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { currentActorUser } from "@local/vibe64-execution/server";
import { actsAsWorkspaceOwner } from "@local/vibe64-core/server/actionContext";
import { currentRequestIsPracticeProject } from "@local/vibe64-core/server/projectRequestContext";
import { readWorkspaceTeam } from "@local/vibe64-core/server/workspaceTeam";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import {
  assistantGoalIsActive,
  assistantRoutingFromMetadata,
  assistantRoutingRequestIsUnresolved
} from "@local/vibe64-runtime/shared/assistantRouting";
import { PLAN_PROOF_HOW, workPlanItemList, workPlanItems, workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { isPracticeProjectRuntime } from "./practiceAgentGuidance.js";
import {
  manageWorkPlan, queueHead, queueList, queuePause, queueRemove, queueResume, readPlanState, readQueuedOrigin, readWorkPlan
} from "./assistantWorkPlan.js";
import { forgetQueuer, forgetWaitingQueuers, queuePlanEntry, recordQueuedStart, trustedQueueEntry } from "./planQueueQueuers.js";
import { planWaiting } from "../shared/planState.js";
import { trimSentenceEnd } from "../shared/turnInterruptionText.js";
import {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  QUEUED_START_STAGE,
  assistantPlanRole,
  endWithPlan,
  failure,
  fromAnotherSession,
  fromColleague,
  read
} from "./assistantRoutingRequests.js";
import { runningMasterPass } from "./masterPassRecord.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./workPlanQueue.js").QueueEntry} QueueEntry */
/**
 * @typedef {{ started: boolean, entry?: QueueEntry, reason?: string, afterTurn?: boolean, busy?: boolean,
 *   masterPass?: boolean }} QueuedStart
 *   busy: a request of the chat was under way, so nothing started and the queue is as it was; masterPass: a running
 *   Master pass holds the queue, so nothing started and the queue is as it was until it ends (startNext)
 */
/**
 * The note to the session a plan was queued from (projectPlanQueue.js's noteQueuedPlanToSender), when it starts,
 * completes, pauses, is removed or is archived by hand here: nothing for a plan queued in this session. It never fails
 * its caller.
 * @typedef {(context: object, entry: { id: string, title: string, from: object | null },
 *   event: "started" | "completed" | "paused" | "removed" | "archived", detail?: object) => Promise<unknown>} NoteSender
 */

const MAIN_CHAT_ONLY = "Queued plans start in the main chat only.";
// The chat modes Vibe64 starts a plan's building turn in, as Implement plan's: Vibe64 starts no building turn in a
// Custom chat (a turn asked there to build a plan still builds it, plan start).
const BUILDING_MODES = Object.freeze(["auto", "senior", "junior"]);
// The person's fields a routing request acts as (its submittedBy), as admission records them.
const SUBMITTER_FIELDS = Object.freeze(["username", "id", "role", "email", "preferredName"]);
// The role a queue entry's queuer has when nobody was signed in (local Studio, whose requests have no submittedBy): no
// workspace role a person has, so submitterOf knows the queuer is local Studio's owner, not a person.
const LOCAL_QUEUER_ROLE = "local";

/**
 * The name a person goes by in the chat, as their messages show it (conversationActor.js): their preferred name, else
 * their name, username or email.
 * @param {{ preferredName?: string, displayName?: string, name?: string, username?: string, email?: string } | null} person
 */
function personName(person) {
  const named = [person?.preferredName, person?.displayName, person?.name, person?.username, person?.email]
    .map((value) => String(value || "").replace(/\s+/gu, " ").trim()).find(Boolean);
  return named || "Someone";
}

/**
 * Who queues a plan, as its queue entry keeps them: the request's person (its submittedBy), with their id and the name
 * they go by (personName). A person with no id of their own is known by their username, as their messages are. With
 * nobody signed in (local Studio: no submittedBy and no vibe64User), it is local Studio's owner, named as the chat names
 * them (conversationActorMetadata: the computer's user, by display name, else username), with LOCAL_QUEUER_ROLE, which
 * submitterOf maps back to no person.
 * @param {object | null} person the routing request's submittedBy
 * @returns {import("./workPlanQueue.js").Queuer}
 */
function queuerOf(person) {
  if (!person) {
    const local = currentActorUser();
    const username = local.username || "local";
    return { id: username, name: local.displayName || username, username, role: LOCAL_QUEUER_ROLE };
  }
  const known = Object.fromEntries(SUBMITTER_FIELDS.filter((key) => typeof person?.[key] === "string").map((key) => [key, person[key]]));
  return { ...known, id: person?.id ?? person?.username ?? person?.email ?? "", name: personName(person) };
}

/**
 * The person a queued plan's requests act as: who queued it, as their own requests record them.
 * KEEP (R3, local Studio): a queuer with LOCAL_QUEUER_ROLE (queuerOf's, when nobody was signed in) maps back to null,
 * the submittedBy local Studio's own requests have, so its plan starts and builds as local Studio's owner, never as a
 * person nobody signed in as. Every start of a queued plan takes its submittedBy from here.
 * @param {import("./workPlanQueue.js").Queuer} queuedBy
 * @returns {object | null}
 */
function submitterOf(queuedBy) {
  if (queuedBy.role === LOCAL_QUEUER_ROLE) return null;
  return Object.fromEntries(SUBMITTER_FIELDS.filter((key) => queuedBy[key] !== undefined).map((key) => [key, queuedBy[key]]));
}

/**
 * Refuses a plan queued in a session's main chat by anyone but who may start work there without approval: its owner
 * (a member's main-chat messages wait for the owner's approval, and a queued plan starts work without it), local
 * Studio's owner (no person, only on the standalone editor: actsAsWorkspaceOwner; on a host with people no person is
 * nobody), or a learner in their own practice project. Both plan queue in this session and with session
 * (projectPlanQueue.js) refuse with these words.
 * @param {object | null} actor who the queueing request acts for
 * @param {string} sessionName the session the plan would be queued in, as its chat names it
 * @param {object} [runtime] that session's project runtime
 */
async function refuseQueueingForOthers(actor, sessionName, runtime) {
  if (actsAsWorkspaceOwner(actor) || currentRequestIsPracticeProject() || isPracticeProjectRuntime(runtime)) return;
  const owner = (await readWorkspaceTeam()).ownerName || "the owner";
  throw new AppError(403, `Only ${owner} can queue plans in ${sessionName}: a queued plan starts work there without ` +
    `${owner}'s approval, so nothing changed. Say the plan was not queued.`, { code: "vibe64_plan_queue_owner_only" });
}

/**
 * Refuses a queued plan's text that plan new refuses on the AI's plan: a queued plan was built and proven nowhere yet,
 * so no item is ticked (- [~] or - [x]: vibe64_work_plan_tick_unproven) and no Checked line claims a pass, by hand or
 * not (vibe64_work_plan_check_unrecorded). A pass's plan queues like any other: its files are its ledger's, which the
 * pass's start makes (24 Dec 2026: a deep run's plan, whose parts only its own turns' reads proved, was refused). Vibe64's
 * start of a queued plan makes it current without those checks (manageWorkPlan's "queue" role), so they run here, before
 * anything is queued.
 * @param {string} text the plan's Markdown
 */
function refuseUnqueueablePlan(text) {
  const { items } = workPlanItems(String(text || ""));
  const ticked = items.filter((entry) => entry.built);
  if (ticked.length) {
    throw new AppError(409, `Not queued: ${workPlanItemList(ticked)} ${ticked.length === 1 ? "is" : "are"} ticked, and a ` +
      "queued plan is built and proven only once it starts. Queue it with every item - [ ]: once it is current, " +
      `${PLAN_PROOF_HOW} Nothing was queued.`, { code: "vibe64_work_plan_tick_unproven", params: { items: ticked.map((entry) => entry.item) } });
  }
  const claimed = items.find((entry) => entry.checkedBy);
  if (claimed) {
    throw new AppError(409, `Item ${claimed.item} has a Checked line, a pass on code the plan has not changed yet. Queue it ` +
      `without Checked lines: once it is current, ${PLAN_PROOF_HOW} Nothing was queued.`, { code: "vibe64_work_plan_check_unrecorded" });
  }
}

/** A queued plan's time as Progress and the chat show it: "2026-12-22 01:09 UTC". */
const shownTime = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
/** Where a queued plan came from, as Progress and the chat name it: " (from <session>)", or "" for this session. */
const shownOrigin = (from) => from ? ` (from ${from.sessionName || from.sessionId})` : "";

/**
 * The first line of a queued plan's Progress once it is current: who queued it, when and from where, which the Senior
 * turn that starts it keeps (QUEUED_START_INSTRUCTIONS).
 * @param {QueueEntry} entry
 */
function queuedProgress(entry) {
  return `# Progress\n\nQueued by ${entry.queuedBy.name} at ${shownTime(entry.queuedAt)}${shownOrigin(entry.from)}.\n`;
}

/**
 * What the current plan keeps of a queued plan another session queued (assistantWorkPlan.js's queued origin), so that
 * session is told when it pauses or completes: null for a plan queued in this session.
 * @param {QueueEntry} entry
 */
function originRecord({ id, title, from }) {
  return from ? { id, title, from } : null;
}

// The refusals that say the person who queued a plan may no longer start work here: their workspace access (the host's
// resolver), a personal AI connection only the owner may use, or a main chat whose work waits for the owner's approval.
const ACCESS_REFUSALS = Object.freeze([
  "vibe64_assistant_actor_unavailable",
  "vibe64_assistant_owner_required",
  "vibe64_main_chat_approval_required"
]);

/**
 * Why a queued plan with no trusted record of its queueing (planQueueQueuers.js) doesn't start, as the queue's pause
 * names it: its file alone says who queued it, which any session can write, so it waits to be queued again.
 * @param {{ title: string }} entry
 */
function unrecordedStart(entry) {
  return `${workPlanTitleInText(entry.title)} has no record of being queued through Vibe64 here (it was queued before an ` +
    "update, or written outside Vibe64), so it doesn't start: remove it and queue it again";
}

/**
 * Why a queued plan's start was refused, as the queue's pause names it: "<name> no longer has access: …" for an access
 * refusal (ACCESS_REFUSALS), "<title> couldn't start: …" for any other.
 * @param {QueueEntry} entry
 * @param {Error & { code?: string }} error
 */
function startRefusal(entry, error) {
  return ACCESS_REFUSALS.includes(error?.code) ? `${entry.queuedBy.name} no longer has access: ${trimSentenceEnd(error.message)}`
    : `${workPlanTitleInText(entry.title)} couldn't start: ${trimSentenceEnd(error.message)}`;
}

/**
 * The sender's reason for a refused start (startRefusal), the plan named as "it" where the reason names it by title.
 * @param {QueueEntry} entry
 * @param {string} reason
 */
const senderReason = (entry, reason) => {
  const title = workPlanTitleInText(entry.title);
  return reason.startsWith(`${title} `) ? `it ${reason.slice(title.length + 1)}` : reason;
};

/**
 * Tells the session the current plan was queued from that it is paused, and why (`reason`): nothing for a plan queued
 * in this session or none. Never fails its caller: the note is the sender's to read, and the pause stands.
 * @param {object} context the chat's context
 * @param {string} reason
 * @param {NoteSender} noteSender
 */
async function notePlanPaused(context, reason, noteSender) {
  const origin = await readQueuedOrigin(context).catch(() => null);
  if (origin) await noteSender(context, origin, "paused", { reason: trimSentenceEnd(reason) });
}

/**
 * Pauses the session's queue with its reason, when a plan waits in it (queuePause checks, in the same step): an empty
 * queue has nothing to hold back. The plan view reads it again.
 * @param {object} context the chat's context
 * @param {string} reason why, as the plan shows it
 * @param {PublishSessionChanged} publish
 * @returns {Promise<boolean>} whether the queue was paused
 */
async function pauseQueue(context, reason, publish) {
  if (!(await queuePause(context, reason))) return false;
  await publish(context.session.sessionId, { reason: "work-plan-changed" });
  return true;
}

/**
 * Pauses the queue for what was done to the current plan, "<who did it> <its title>" ("Ana stopped Registers"), when a
 * plan waits in the queue (pauseQueue): the person's Stop or Pause of the plan holds back what is queued after it. A
 * current plan another session queued tells that session it is paused: "<who did it> it" ("Ana stopped it").
 * @param {object} context the chat's context
 * @param {string} doing who did what, as the reason begins: "Ana stopped", "Ana paused"
 * @param {PublishSessionChanged} publish
 * @param {NoteSender} [noteSender] the note to the session the current plan was queued from
 */
async function pauseQueueForPlan(context, doing, publish, noteSender = doNothing) {
  const plan = await readWorkPlan(context).catch(() => null);
  const paused = await pauseQueue(context, `${doing} ${plan ? workPlanTitleInText(plan.title) : "the plan"}`, publish);
  if (plan?.status === "active") await notePlanPaused(context, `${doing} it`, noteSender);
  return paused;
}

/**
 * Whether nothing is current, so a queued plan may start: no plan, or a completed one that no record still holds
 * (Checking, waiting or paused); a completed plan its archive left current is archived as the next plan starts.
 * @param {object} context
 * @returns {Promise<{ plan: object | null, record: object | null, free: boolean }>} record: the plan's state record
 */
async function nothingCurrent(context) {
  const plan = await readWorkPlan(context);
  const record = await readPlanState(context).catch(() => null);
  return { plan, record, free: (!plan || plan.status === "completed") && !record };
}

// What stopped a plan when no person did, as the queue's pause names it (shared/turnStopText.js's kinds).
const STOPPED_BY = Object.freeze({
  application: "The application stopped",
  shutdown: "The application's shutdown stopped",
  timeLimit: "The time limit stopped"
});

/**
 * Who stopped a plan, as the queue's pause begins: "<name> stopped", by the stop's fields (conversationStopFields); a
 * person with no name is "Someone".
 * @param {{ by: string, name?: string } | undefined} stoppedBy
 */
function stoppedPlanDoing(stoppedBy) {
  return STOPPED_BY[stoppedBy?.by] || `${stoppedBy?.name || "Someone"} stopped`;
}

/**
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {SessionAgentManager} dependencies.agent
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<any>}
 *   dependencies.exclusiveAfterWrites the session's routing lock, which waits out a Save or Update
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<any>}
 *   dependencies.exclusiveAtTurnEnd Main chat's lock for what follows a turn, which queues again while anything holds
 *   it (assistantRoutingOutcomes.js): the start that follows a finished plan takes it
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.refusedStep a plan's automatic
 *   step its delivery refused (assistantRoutingPlanChecks.js): it waits for the person, or for Check delivery
 * @param {NoteSender} [dependencies.noteSender] the note to the session a plan was queued from: when it starts, when its
 *   first turn can't start, and when it is removed from the queue
 */
function createAssistantRoutingPlanQueue({
  routingState,
  records,
  decisions,
  delivery,
  agent,
  publish,
  exclusiveAfterWrites,
  exclusiveAtTurnEnd,
  refusedStep,
  noteSender = doNothing
}) {
  /**
   * Why the queue may not start its next plan now, as its pause names it, or "": a goal holds the chat, or the chat's
   * mode builds no plan. A paused plan holds it too, as any plan with a record does (nothingCurrent).
   * @param {object} context
   * @param {string} mode the chat's mode
   */
  async function holdsQueue(context, mode) {
    if (assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) {
      return "A goal is running in this chat: queued plans start once it ends and you resume the queue";
    }
    if (!BUILDING_MODES.includes(mode)) return "Queued plans build in Auto, Senior or Junior: choose one in Chat mode, then resume the queue";
    return "";
  }

  /**
   * A request of Vibe64's own in the chat (no message of the person's), on Senior, admitted with the routing the chat
   * has now: the queue's start of a queued plan (queuedStartRequest), and a Master pass's start of its next pass
   * (masterPassNextPass.js). `fields` are what the request is: its input, reason, stage, task, planInvolved and the
   * person it acts as (submittedBy). Resolving its AI checks again that this person may start work here (their workspace
   * access and AI), as every automatic step's delivery does: it throws when they no longer may.
   * @param {object} context
   * @param {string} mode the chat's mode
   * @param {{ input: object, reason: string, stage: string, planInvolved: boolean, submittedBy: object | null,
   *   task?: string }} fields
   */
  async function ownRequest(context, mode, fields) {
    const preferences = assistantRoutingFromMetadata(context.session.metadata);
    const saved = await records.readRoutingSettings();
    const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
    const state = {
      messageId: randomUUID(),
      mode,
      resolvedMode: "senior",
      // Its implementation, reported finished, goes on to the plan's Review and Deslop, as Main chat's own requests do.
      reviewsPlan: !context.runtime?.learningScope,
      workPlan: null,
      schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA,
      observedSelection: selection,
      deliverySelection: selection,
      configuration: { revision: saved.revision, owner: saved.owner, nonOwner: saved.nonOwner },
      override: preferences?.override ? { role: mode, selection: preferences.override } : undefined,
      settingsRevision: saved.revision,
      status: REQUEST_MOVES.admit.to,
      delivery: "pending",
      createdAt: new Date().toISOString(),
      review: mode === "auto",
      workflow: true,
      stalledTurns: 0,
      steering: [],
      ...fields
    };
    // Senior's turn in every chat mode that builds a plan: Auto's own purpose holds Senior (and the Junior and Router
    // its handoff needs); a Senior or Junior chat resolves Senior's, never the chat's own Junior.
    state.decision = await decisions.resolve(context, { ...state, mode: mode === "auto" ? "auto" : "senior" });
    state.workflowEngineId = state.decision.engineId;
    state.assignments = Object.fromEntries(Object.entries(decisions.destinations(state.decision))
      .map(([role, destination]) => [role, destination.effectiveSelection]));
    return state;
  }

  /**
   * The request that starts a queued plan, as the person who queued it (ownRequest), at stage queued-start: it throws
   * when the queuer may no longer start work here.
   * @param {object} context
   * @param {QueueEntry} entry the queued plan as Vibe64 queued it (trustedQueueEntry), never as its file names its queuer
   * @param {string} mode the chat's mode
   */
  function queuedStartRequest(context, entry, mode) {
    const title = workPlanTitleInText(entry.title);
    return ownRequest(context, mode, {
      input: {
        message: `Build the queued plan “${title}”, queued by ${entry.queuedBy.name} at ${shownTime(entry.queuedAt)}` +
          `${shownOrigin(entry.from)}. It is the current plan now.`,
        displayMessage: `Start the queued plan: ${title}.`
      },
      reason: QUEUED_START_STAGE,
      stage: QUEUED_START_STAGE,
      planInvolved: true,
      // The queue is the queuer's authorization: every turn of this plan acts as them.
      submittedBy: submitterOf(entry.queuedBy)
    });
  }

  /**
   * A queued plan's start refused (its queuer's access, its first turn, or the plan that couldn't become current): the
   * queue pauses with why while plans wait in it (pauseQueue), and the session the plan was queued from is told.
   * @param {object} context
   * @param {QueueEntry} entry
   * @param {string} reason startRefusal's, or why the plan couldn't become current
   * @returns {Promise<QueuedStart>}
   */
  async function refuseStart(context, entry, reason) {
    await pauseQueue(context, reason, publish);
    await noteSender(context, entry, "paused", { reason: senderReason(entry, reason) });
    return { started: false, reason };
  }

  /**
   * The queued plan's first turn, Senior's, with no message of the person's: the automatic turns' sequence, as the plan's
   * Review and Deslop starts (assistantRoutingOutcomes.js startPlanReview). A delivery refused leaves the plan current,
   * waiting for the person (refusedStep), and pauses the queue with the refusal while plans wait in it.
   * @param {object} context under the session's lock
   * @param {object} state the request queuedStartRequest made, for the plan now current
   * @param {QueueEntry} entry
   */
  async function startTurn(context, state, entry) {
    await records.prepareFollowup(context, state, QUEUED_START_STAGE);
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await records.writeNotice(context, state, {
      messageId: `assistant-queued-plan-started:${entry.id}:${state.messageId}`,
      text: `Starting the next queued plan: ${workPlanTitleInText(entry.title)} (queued by ${entry.queuedBy.name}).`
    });
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
      await refuseStart(context, entry, startRefusal(entry, error));
    }
  }

  /**
   * A temporary chat's queue never starts: its chat says so, once per plan waiting at the queue's head.
   * @param {object} context
   * @param {object | null} request the chat's request, which the notice goes with
   * @param {QueueEntry} head
   * @returns {Promise<QueuedStart>}
   */
  async function sayMainChatOnly(context, request, head) {
    await records.writeNotice(context, request, { messageId: `assistant-queue-main-chat-only:${head.id}`, text: MAIN_CHAT_ONLY });
    return { started: false, reason: MAIN_CHAT_ONLY };
  }

  /**
   * Whether a request of the chat being prepared, under way or unsettled keeps a queued plan from starting now (`busy`),
   * and whether that request is the running turn's own that asked for the start (`ownTurn`, only with `duringTurn`),
   * which doesn't.
   * @param {object} context
   * @param {object | null} current the chat's request
   * @param {boolean} [duringTurn]
   * @returns {Promise<{ busy: boolean, ownTurn: boolean }>}
   */
  async function requestUnderWay(context, current, duringTurn = false) {
    const sessionId = context.session.sessionId;
    const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
    const turn = (await agent.sessionState(sessionId, context).catch(() => null))?.turn;
    const running = turn?.active === true;
    const ownTurn = duringTurn && running && current?.status === REQUEST_OPEN && current.delivery === "accepted" && !current.stopped &&
      Boolean(current.turnId) && (!turn.id || turn.id === current.turnId);
    const busy = routingState.running.has(records.keyFor(sessionId, context)) || (running || requestInFlight(current)) && !ownTurn ||
      !running && Boolean(current) && assistantRoutingRequestIsUnresolved(current, selection);
    return { busy, ownTurn };
  }

  /**
   * Starts the next queued plan, under the session's lock, when nothing holds the queue: it is not paused or empty,
   * nothing is current (no plan, or a completed one, and no plan record: nothingCurrent), no request of the chat is
   * under way, and this is the main chat. A goal or a chat mode that builds no plan pauses the queue, saying why; a
   * temporary chat leaves its queue as it is and says queued plans start in the main chat only. The head is read, never
   * taken: its request is made as its queuer, whose access is checked again (refused, the queue pauses and the plan
   * stays at the head), and saved before the plan becomes current, so a restart between the two leaves a request that
   * says its preparation was interrupted, never a plan Building with no request; the plan is made current (a completed
   * plan still current, its archive having failed, is archived with it), Building and on, and only then leaves the
   * queue; then its first turn starts (startTurn). `duringTurn`: the running turn's own request asked for it (plan
   * queue, when nothing is current): that request records the start, the plan is current and Building at once, and its
   * first turn starts once that turn ends (continueQueuedStart), as a turn's handoff does. A running Master pass holds
   * the queue (`masterPass`): a plan queued during it waits behind it and starts once it ends (planFinish's followQueue),
   * since a running Master pass ends only when Genesis's Master pass reports its end or the person stops it (a Master
   * pass's review, 23 Dec 2026, F4: a Master pass turn that queued a plan with nothing current made it the request's
   * queued start, and that turn's end ended the Master pass with it). The head starts as the person, and notes the
   * session, that Vibe64's record of its queueing names (trustedQueueEntry), never its file: a head with no record pauses
   * the queue, asking for it to be queued again (unrecordedStart), and nothing starts.
   * @param {object} context under the session's lock
   * @param {{ duringTurn?: boolean }} [options]
   * @returns {Promise<QueuedStart>}
   */
  async function startNext(context, { duringTurn = false } = {}) {
    const sessionId = context.session.sessionId;
    const { head, paused } = await queueHead(context);
    if (!head) await forgetWaitingQueuers(context);
    if (!head || paused) return { started: false };
    const current = await read(context.runtime.store, sessionId);
    if (!routingState.allowAuto) return sayMainChatOnly(context, current, head);
    if (runningMasterPass(current) && !current.stopped) return { started: false, masterPass: true };
    const { plan, free } = await nothingCurrent(context);
    if (!free) return { started: false };
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    const held = await holdsQueue(context, mode);
    if (held) {
      await pauseQueue(context, held, publish);
      return { started: false, reason: held };
    }
    // A request still being prepared, under way or unsettled is the chat's own: the queue waits for it, unless its
    // running turn asked for the start itself (`duringTurn`).
    const { busy, ownTurn } = await requestUnderWay(context, current, duringTurn);
    if (busy) return { started: false, busy: true };
    const entry = await trustedQueueEntry(context, head);
    if (!entry) return refuseStart(context, head, unrecordedStart(head));
    let state;
    try {
      state = await queuedStartRequest(context, entry, mode);
    } catch (error) {
      return refuseStart(context, entry, startRefusal(entry, error));
    }
    // The request that starts it is saved first: the running turn's, which starts it as it ends, or its own, still
    // being prepared ("routing") until its first turn is sent.
    const { id, title, queuedBy, queuedAt, from } = entry;
    if (ownTurn) current.queuedStart = { turnId: current.turnId, entry: { id, title, queuedBy, queuedAt, from } };
    else state.delivery = "routing";
    await records.save(context, ownTurn ? current : state);
    try {
      await manageWorkPlan(context, {
        operation: "new",
        text: entry.text,
        ...(plan ? { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "", archiveCurrent: true } : {})
      }, "queue", { queuedProgress: queuedProgress(entry), queuedOrigin: originRecord(entry) });
    } catch (error) {
      const reason = `${workPlanTitleInText(entry.title)} couldn't become the current plan: ${trimSentenceEnd(error.message)}`;
      if (ownTurn) delete current.queuedStart;
      else Object.assign(moveRequest(state, "refuse"), { delivery: "pending", error: reason });
      await records.save(context, ownTurn ? current : state);
      return refuseStart(context, entry, reason);
    }
    await queueRemove(context, entry.id);
    await recordQueuedStart(context, entry.id);
    // The new plan's changes start at the session's HEAD now, as a plan Senior makes does.
    await rememberAfterPlanBase(context.runtime.store, context.session);
    // Building and on, as Implement plan's admission makes it; this also tells the plan view and the session list.
    await records.recordPlanState(context, { on: true, phase: "building" });
    await noteSender(context, entry, "started");
    if (ownTurn) return { started: true, entry, afterTurn: true };
    state.workPlan = await readWorkPlan(context);
    await startTurn(context, state, entry);
    return { started: true, entry };
  }

  /**
   * The turn that queued a plan which started at once ended, completed: the plan's first turn starts now, as its queuer
   * (who that turn's person is), with their access checked again; refused, or held by a goal or a chat mode that builds
   * no plan (holdsQueue), the plan stays current, waiting for the person's message, the queue pauses while plans wait in
   * it, and the session it was queued from is told. A plan that turn archived, or the person paused, meanwhile starts
   * nothing: the paused plan waits for its own Resume. Called under the session's lock at the turn's end, before
   * anything else of it (handoffs' continueHandedOn).
   * @param {object} context
   * @param {object} ended the ended turn's request, with its `queuedStart`
   */
  async function continueQueuedStart(context, ended) {
    const { entry } = ended.queuedStart;
    delete ended.queuedStart;
    endWithPlan(ended);
    await records.save(context, ended);
    const plan = await readWorkPlan(context).catch(() => null);
    if (plan?.status !== "active" || (await readPlanState(context).catch(() => null))?.on === false) return;
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    let reason = await holdsQueue(context, mode);
    let state;
    try {
      if (!reason) state = await queuedStartRequest(context, entry, mode);
    } catch (error) {
      reason = startRefusal(entry, error);
    }
    if (reason) {
      const why = "the queued plan's first turn couldn't start";
      await records.waitForPerson(context, planWaiting({ kind: "ended", why, message: `${reason}.` }));
      await refuseStart(context, entry, reason);
      return;
    }
    state.workPlan = plan;
    await startTurn(context, state, entry);
  }

  /**
   * Where a plan just queued stands, and the line Vibe64 writes for it: started now when it is the only queued plan and
   * nothing is current or running (startNext, from the running turn); otherwise its place, counting the current plan as
   * the first, after the plan just ahead of it, or after the current plan that waits for Implement plan; and why the
   * queue is paused, if it is. Only the running turn that queued it (`state`) starts it at once beside itself: a plan
   * another session queued here while a request of this chat is under way starts nothing, and the queue pauses, since
   * nothing would start it after that request (as followQueue does after a finished plan). Plans already waiting with
   * nothing current (the plan before them was archived by hand) wait for Resume queue: queueing another starts none.
   * Beside a running Master pass in the main chat nothing starts (startNext): the line says the plan waits for the Master
   * pass's end; in a temporary chat startNext runs as ever and says queued plans start in the main chat only.
   * @param {object} context under the session's lock
   * @param {Awaited<ReturnType<typeof queueAdd>>} added
   * @param {object | null} state the running turn's request that queued it; null for a plan another session queued
   */
  async function placement(context, added, state) {
    const { plan, record, free } = await nothingCurrent(context);
    let { paused, reason } = added;
    let position = plan && !free ? added.ordinal + 1 : added.ordinal;
    let ahead = added.ahead ?? (plan && !free ? plan.title : null);
    const current = state ?? await read(context.runtime.store, context.session.sessionId);
    // Only the main chat's queue waits for a Master pass: a temporary chat's starts nothing whatever a Master pass does,
    // so its plan gets startNext's main-chat-only line, never a wait for an end that wouldn't start it (a Review reread,
    // 23 Dec 2026: the hold skipped startNext, the only writer of that line).
    const masterPass = routingState.allowAuto && runningMasterPass(current) && !current.stopped;
    if (free && !paused && added.ordinal === 1 && !masterPass) {
      const start = await startNext(context, { duringTurn: Boolean(state) });
      if (start.entry?.id === added.entry.id) {
        return { position: 1, ahead: null, startsNow: true, paused: false, reason: "", line: `Queued: ${workPlanTitleInText(added.entry.title)} starts now.` };
      }
      if (start.busy) await pauseQueue(context, `A turn was running when ${workPlanTitleInText(added.entry.title)} was queued`, publish);
      const queue = await queueList(context);
      const index = queue.entries.findIndex((entry) => entry.id === added.entry.id);
      ({ paused, reason } = queue);
      position = index + (start.started ? 2 : 1);
      ahead = queue.entries[index - 1]?.title ?? (start.started ? start.entry.title : null);
    }
    const waitsForImplement = plan?.status === "active" && !record;
    const after = waitsForImplement ? `, after ${workPlanTitleInText(plan.title)} (it waits for Implement plan or for that plan to be archived)`
      : ahead ? `, after ${workPlanTitleInText(ahead)}` : "";
    const held = paused ? ` The queue is paused: ${trimSentenceEnd(reason)}. Resume queue starts it.` : "";
    const behind = masterPass ? " It waits for the Master pass to end." : "";
    return {
      position,
      ahead: waitsForImplement ? plan.title : ahead,
      startsNow: false,
      paused,
      reason,
      line: `Queued ${ordinal(position)}${after}.${behind}${held}`
    };
  }

  /**
   * The running turn of the session's routing request that runs plan queue, which may queue a plan: refused, saying why,
   * when it is not that turn (refuseQueueing says which turns may).
   * @param {object} context under the session's lock
   * @param {string} sessionId
   * @param {{ messageId?: string, turnId?: string }} input the running turn's identity
   */
  async function queueingRequest(context, sessionId, input) {
    const state = await read(context.runtime.store, sessionId);
    const native = await agent.sessionState(sessionId, context);
    if (!state || state.stopped || state.status !== REQUEST_OPEN || state.delivery !== "accepted" || !state.turnId ||
        input.messageId !== state.messageId || input.turnId !== state.turnId ||
        !native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
      throw failure("Only the running request's turn queues a plan: nothing changed.", "vibe64_assistant_plan_queue_turn_inactive");
    }
    refuseQueueing(state);
    return state;
  }

  /**
   * Puts a plan in the session's queue, and writes in its chat where it stands (placement), as Vibe64's own line.
   * @param {object} context under the session's lock
   * @param {object | null} state the running turn's request that queues it; none for a plan another session queued
   *   here, whose line goes with this chat's request as it is once the plan is placed (it may have started it)
   * @param {{ text: string, queuedBy: import("./workPlanQueue.js").Queuer, from?: object | null }} entry
   */
  async function queueHere(context, state, entry) {
    refuseUnqueueablePlan(entry.text);
    const added = await queuePlanEntry(context, entry);
    const { line, ...queued } = await placement(context, added, state);
    const request = state ?? await read(context.runtime.store, context.session.sessionId);
    await records.writeNotice(context, request, { messageId: `assistant-plan-queued:${added.entry.id}`, text: line });
    await publish(context.session.sessionId, { reason: "work-plan-changed" });
    return { ok: true, queued: { id: added.entry.id, ...queued }, line };
  }

  /**
   * `vibe64-helper plan queue`: the running turn of the person's own request (Senior's, or a planning turn) puts a plan
   * in this session's queue, and Vibe64 says where it stands in a line of its own in the chat (placement), which the
   * AI repeats. A turn that may not (Junior's, one that only answers, another session's or Colleague's) is refused,
   * saying why (refuseQueueing), and so is a person who may not start work in this main chat (refuseQueueingForOthers).
   * @param {string} sessionId
   * @param {{ messageId?: string, turnId?: string, text: string }} input the running turn's identity and the plan's text
   * @param {object} options the routing lock's options
   */
  function queuePlan(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async (context) => {
      const state = await queueingRequest(context, sessionId, input);
      const actor = state.submittedBy || context.vibe64User || null;
      await refuseQueueingForOthers(actor, context.session.sessionName || context.session.sessionId, context.runtime);
      return queueHere(context, state, { text: input.text, queuedBy: queuerOf(actor) });
    });
  }

  /**
   * `vibe64-helper plan queue` with a session: whether the running turn may queue a plan at all (queueingRequest), and
   * the person its request acts for, before another session is looked for (projectPlanQueue.js).
   * @param {string} sessionId the sending session
   * @param {{ messageId?: string, turnId?: string }} input the running turn's identity
   * @param {object} options the routing lock's options
   * @returns {Promise<{ submittedBy: object | null }>}
   */
  function queueingTurn(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async (context) => {
      const state = await queueingRequest(context, sessionId, input);
      return { submittedBy: state.submittedBy || context.vibe64User || null };
    });
  }

  /**
   * A plan another session of the project queued here (projectPlanQueue.js, once it checked who may): in this session's
   * queue, from that session, with Vibe64's line in this chat; it starts now when nothing is current or building here.
   * No message reaches this chat's AI: the queue carries the plan.
   * @param {string} sessionId the session it is queued in
   * @param {{ text: string, queuedBy: import("./workPlanQueue.js").Queuer, from: object }} entry
   * @param {object} options the routing lock's options, in that session's project
   */
  function queueFrom(sessionId, { text, queuedBy, from }, options) {
    return exclusiveAfterWrites(sessionId, options, (context) => queueHere(context, null, { text, queuedBy, from }));
  }

  /**
   * Starts the session's next queued plan, if it may start now (startNext): what a plan completed and saved (or
   * archived, with automatic save off) calls once the lock is free, and what Resume queue calls (item 5).
   * @param {string} sessionId
   * @param {object} [options] the routing lock's options (the main chat's: none)
   * @returns {Promise<QueuedStart>}
   */
  function startQueuedPlan(sessionId, options = {}) {
    return exclusiveAfterWrites(sessionId, options, (context) => startNext(context));
  }

  /**
   * The queue followed once a finished plan's save ended (assistantRoutingPlanFinish.js's followQueue), outside the
   * lock. Main chat's start takes the lock as a turn's end does, queueing again while anything else holds it
   * (exclusiveAtTurnEnd), so a busy lock never leaves the queue stuck; a temporary chat's queue never starts, and its chat
   * says so once per plan waiting at its head, without the lock its own routing would need its chat's id for.
   * @param {string} sessionId
   * @param {object} context the finished plan's chat's context
   * @returns {Promise<QueuedStart>}
   */
  async function startAfterFinish(sessionId, context) {
    if (routingState.allowAuto) return exclusiveAtTurnEnd(sessionId, {}, (locked) => startNext(locked));
    const { head } = await queueHead(context);
    if (!head) return { started: false, reason: MAIN_CHAT_ONLY };
    return sayMainChatOnly(context, await read(context.runtime.store, sessionId), head);
  }

  /**
   * Resume queue, the person's (item 7's route and action call it): the queue's pause ends and, with nothing current,
   * its first plan starts now (startNext, which pauses it again, saying why, while a goal, the chat's mode or a refused
   * start holds it). Beside a current plan (active, or completed and still Checking, waiting or paused) it only
   * unpauses, never archiving that plan, and the queue starts once that plan is finished. It never resumes a paused
   * plan: that is the plan's own Resume (admission's controlPlan). Only Main chat's queue starts plans. With a plan
   * queued, nothing current and a request of the chat under way, it is refused before anything changes: nothing would
   * start the queue after that request.
   * @param {string} sessionId
   * @param {object} [options] the routing lock's options
   * @returns {Promise<{ ok: true, started: boolean, entry?: { id: string, title: string }, paused: boolean, reason: string }>}
   */
  function resumeQueue(sessionId, options = {}) {
    return exclusiveAfterWrites(sessionId, options, async (context) => {
      if (!routingState.allowAuto) {
        throw failure(`Only Main chat's queue is resumed: nothing changed. ${MAIN_CHAT_ONLY}`, "vibe64_assistant_plan_queue_resume_main_chat_only");
      }
      const waiting = (await queueHead(context)).head && (await nothingCurrent(context)).free;
      if (waiting && (await requestUnderWay(context, await read(context.runtime.store, sessionId))).busy) {
        throw failure("A request of this chat is under way: choose Resume queue once it ends. Nothing changed.", "vibe64_assistant_plan_queue_resume_busy");
      }
      await queueResume(context);
      const start = await startNext(context);
      await publish(sessionId, { reason: "work-plan-changed" });
      const { paused, reason } = await queueHead(context);
      const entry = start.entry ? { entry: { id: start.entry.id, title: start.entry.title } } : {};
      return { ok: true, started: start.started, ...entry, paused, reason };
    });
  }

  /**
   * The person's Remove of a queued plan (item 7's route and action call it): it leaves the queue, the plan view reads
   * it again, and the session it was queued from, if another, is told who removed it. Refused, changing nothing, when
   * the plan is no longer queued (it started, or was removed already).
   * @param {string} sessionId
   * @param {string} entryId the queued plan's id
   * @param {object} [options] the routing lock's options, whose vibe64User is the person who removes it
   * @returns {Promise<{ ok: true, removed: { id: string, title: string } }>}
   */
  function removeQueued(sessionId, entryId, options = {}) {
    return exclusiveAfterWrites(sessionId, options, async (context) => {
      const removed = await queueRemove(context, entryId);
      await publish(sessionId, { reason: "work-plan-changed" });
      await noteSender(context, removed, "removed", { by: personName(context.vibe64User || null) });
      await forgetQueuer(context, entryId);
      return { ok: true, removed: { id: removed.id, title: removed.title } };
    });
  }

  return Object.freeze({
    ownRequest,
    requestUnderWay,
    startQueuedPlan,
    startAfterFinish,
    resumeQueue,
    removeQueued,
    startNext,
    continueQueuedStart,
    queuePlan,
    queueingTurn,
    queueFrom
  });
}

/** A place in the queue in words: 1st, 2nd, 3rd, 4th, 11th, 21st. */
function ordinal(place) {
  const teens = place % 100 >= 11 && place % 100 <= 13;
  return `${place}${teens ? "th" : ["th", "st", "nd", "rd"][place % 10] || "th"}`;
}

/**
 * Refuses plan queue to a turn that may not queue a plan, saying why: only the person's own request queues one (never
 * another session's message or Colleague's), in a Senior or Junior turn alike (the owner, 22 Dec 2026: a level is only
 * a choice of model), a Custom chat's as Senior's, never Deslop or the UI pass started on its own, a repair chat or the
 * plan's Review and Deslop.
 * @param {object} state the running request
 */
function refuseQueueing(state) {
  if (fromAnotherSession(state.input)) {
    throw failure("This turn answers another session's message: only the person's own request queues a plan here, so nothing " +
      "changed. Say the plan was not queued.", "vibe64_assistant_plan_queue_project_message");
  }
  if (fromColleague(state.input)) {
    throw failure("This turn runs Colleague's message: only the person's own request queues a plan, so nothing changed. Say " +
      "the plan was not queued.", "vibe64_assistant_plan_queue_colleague");
  }
  if (!["senior", "junior"].includes(assistantPlanRole(state))) {
    throw failure("Deslop or the UI pass started on its own, a repair chat and the plan's Review and Deslop queue no plan: nothing " +
      "changed.", "vibe64_assistant_plan_queue_task");
  }
}

/**
 * The implementation a queued plan's first turn hands on to once it compared the plan with the code: as Implement plan
 * starts it, Junior's in Auto (admission's `{ mode: "junior", reason: "implementation" }`), the chat's own role in a
 * Senior or Junior chat.
 * @param {{ mode: string }} state the queued-start request
 */
function queuedPlanBuilds(state) {
  const auto = state.mode === "auto";
  return { resolvedMode: auto ? "junior" : state.mode, reason: "implementation", workflow: true, review: auto, planInvolved: true };
}

export {
  createAssistantRoutingPlanQueue,
  pauseQueue,
  pauseQueueForPlan,
  personName,
  queuedPlanBuilds,
  queuerOf,
  refuseQueueingForOthers,
  stoppedPlanDoing
};
