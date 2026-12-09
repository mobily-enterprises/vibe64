import { randomUUID } from "node:crypto";
import path from "node:path";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { PLAN_STATE_CHANGED, readPlanState, readWorkPlan, writePlanState } from "./assistantWorkPlan.js";
import { planStopRecord } from "../shared/planState.js";
import {
  assistantModeLabel,
  assistantRoutingGoalFromMetadata,
  assistantRunsPlanReview,
  assistantWorkflowMessageIds
} from "@local/vibe64-runtime/shared/assistantRouting";
import {
  ASSISTANT_SENIOR_VERIFICATION_MESSAGE,
  PLAN_ITEMS_TOGETHER,
  assistantPlanReviewMessage
} from "@local/vibe64-runtime/shared/assistantFinishing";
import { STATE_KEY, failure, usesWorkPlan, followupConversation, runsFullTestSuite, steeringLine } from "./assistantRoutingRequests.js";
import { ACCOUNT_REFUSALS } from "./turnInterruptions.js";
import { planReviewRequests } from "./planPasses.js";
import { ASSISTANT_PLAN_CHANGE_MESSAGE, ASSISTANT_PLAN_HANDOFF_MESSAGE } from "./assistantPlanHandoff.js";
import { ASSISTANT_ACT_HANDOFF_MESSAGE } from "./assistantActHandoff.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { conversationActorMetadata } from "./conversationActor.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */

/**
 * A routing request's records: its key, its saved state and change notices, the chat notices it
 * writes, the current goal, the routing helper's cleanup, its send timing marks and its next follow-up.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {SessionAgentManager} dependencies.agent
 * @param {PublishSessionChanged} dependencies.publish
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses The passes Genesis
 *   offers for the session's source, read when the plan's Review and Deslop is prepared, for Genesis's two requests.
 */
function createAssistantRoutingRecords({
  routingState,
  agent,
  publish,
  listPasses
}) {
  function mark(messageId, stage) {
    const timing = routingState.timings.get(messageId);
    if (timing) timing.stages[stage] = Math.round(performance.now() - timing.started);
  }

  const keyFor = (sessionId, context) => `${context.runtime.stateRoot}\0${sessionId}\0${context.routingConversationId || ""}`;

  const cancelKey = (sessionId, context, messageId) => `${keyFor(sessionId, context)}\0${messageId}`;
  const isCancelling = (sessionId, context, messageId) => routingState.cancelling.has(cancelKey(sessionId, context, messageId));
  async function save(context, state) {
    const sessionId = context.session.sessionId;
    if (assistantWorkflowMessageIds(state).some(id => isCancelling(sessionId, context, id) ||
        routingState.stopping.has(cancelKey(sessionId, context, id)))) {
      state.stopped = true;
      state.status = "waiting";
    }
    const written = await context.runtime.store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(state));
    await announce(context, state, written?.revision);
  }
  /**
   * A save changes only the request, which its change carries. In the main chat, with the session revision that
   * holds it, the chat shows the request from the change (useVibe64MountedSessionData), and nothing else its viewers
   * read (the session, its renewal, AI access) changed; the delivery's switch of the session's assistant announces
   * itself (announceSelection). A temporary chat's request is its conversation's, and a change no revision orders
   * reads the session again.
   * @param {number} [revision] The session revision that holds the saved request.
   */
  function announce(context, state, revision) {
    const sessionId = context.session.sessionId;
    const ordered = !context.routingConversationId && Number.isSafeInteger(revision);
    return publish(sessionId, {
      reason: "assistant-routing-changed",
      ...(ordered ? { session: { sessionId, revision } } : {}),
      payload: {
        assistantRoutingRequest: state,
        clientRefresh: ordered ? { includeAccess: false, includeList: false } : { includeList: false },
        ...(context.routingConversationId ? { conversationId: context.routingConversationId } : {})
      }
    });
  }
  /** The delivery's switch of the main chat's assistant: its viewers read the session and its AI access again. */
  function announceSelection(context) {
    return publish(context.session.sessionId, { reason: "assistant-routing-changed", payload: { clientRefresh: { includeList: false } } });
  }
  // The final checks running now, by the session's routing key: a plan that stops while its check runs stops it.
  const runningChecks = new Map();
  /**
   * The plan's state (shared/planState.js) is now `planState` (`{ state, part? }`, or null: not running); the plan
   * view reads it again (work-plan-changed). A change of state, not a running check's part, also refreshes the session
   * list (plan-state-changed), which shows whether the plan is Checking.
   */
  async function recordPlanState(context, planState) {
    await writePlanState(context, planState ? { ...planState, at: new Date().toISOString() } : null);
    await publish(context.session.sessionId, { reason: "work-plan-changed" });
    if (!planState?.part) await publish(context.session.sessionId, { reason: PLAN_STATE_CHANGED });
  }
  /**
   * Stops the plan with one reason (planStopRecord): the state Retry re-enters is the one it stopped in, unless
   * `stoppedIn` says it. A final check still running stops (its runner's signal aborts) and its answer changes
   * nothing. A plan not running stays as it is, and a plan already stopped keeps its first reason.
   * @param {object} context under the session's lock, or a Stop without it
   * @param {{ reason: string, message: string, stoppedIn?: "building" | "checking", summary?: string, part?: string,
   *   firstLines?: string[], checkId?: string }} stop
   * @returns {Promise<boolean>} whether this stopped it
   */
  async function stopPlan(context, stop) {
    const current = await readPlanState(context).catch(() => null);
    if (!["building", "checking"].includes(current?.state)) return false;
    const key = keyFor(context.session.sessionId, context);
    runningChecks.get(key)?.abort();
    runningChecks.delete(key);
    await recordPlanState(context, { state: "stopped", stopped: planStopRecord({ ...stop, stoppedIn: stop.stoppedIn || current.state }) });
    return true;
  }
  /** Whether this server runs the session's final check now. */
  const checkRunning = (context) => runningChecks.has(keyFor(context.session.sessionId, context));
  /**
   * A final check now running for the session: its signal aborts when the plan stops; `end` forgets it, answering
   * whether it was still the session's check (false once Stop forgot it or a newer check took its place).
   */
  function startCheck(context) {
    const key = keyFor(context.session.sessionId, context);
    const controller = new AbortController();
    runningChecks.set(key, controller);
    return { signal: controller.signal, end: () => runningChecks.get(key) === controller && runningChecks.delete(key) };
  }
  async function writeNotice(context, state, notice) {
    if (!notice) return;
    const sessionId = context.session.sessionId;
    const conversationId = context.routingConversationId;
    const scope = conversationId ? { sessionId, conversationId } : sessionId;
    const turn = await context.runtime.store.writeConversationSystemMessage(scope, notice);
    if (turn) {
      await publish(sessionId, {
        reason: "assistant-routing-changed",
        payload: {
          assistantRoutingRequest: state,
          clientRefresh: { includeList: false },
          conversationLogPatch: {
            type: "upsert-turn",
            turn
          },
          ...(conversationId ? { conversationId } : {})
        }
      });
    }
  }
  /**
   * The person's message as the chat shows it, where no delivery of its own writes it: one that joins the plan's next
   * turn as accepted steering (assistantRoutingAdmission.js).
   * @param {object} context
   * @param {object} state the saved routing request it joins
   * @param {{ messageId: string, message: string, displayMessage?: string, displayAttachments?: object[] }} input
   */
  async function writeMessage(context, state, input) {
    const sessionId = context.session.sessionId;
    const turn = await context.runtime.store.writeConversationUserMessage(sessionId, {
      messageId: input.messageId,
      text: input.displayMessage || input.message,
      attachments: input.displayAttachments,
      turnMetadata: await conversationActorMetadata({ vibe64User: context.vibe64User })
    });
    if (turn) {
      await publish(sessionId, {
        reason: "assistant-routing-changed",
        payload: { assistantRoutingRequest: state, clientRefresh: { includeList: false }, conversationLogPatch: { type: "upsert-turn", turn } }
      });
    }
  }
  /**
   * The session's goal, and routing's pin of it. While the AI account can't be used (signed out, say) Claude's goal
   * can't be read: the pin, which the goal keeps in step with its status, stands for it, so what follows a turn's end
   * (above all, one the sign-out ended) is still decided.
   */
  async function currentGoal(sessionId, context) {
    const native = await agent.readGoal(sessionId, context).catch((error) => {
      if (ACCOUNT_REFUSALS.includes(error?.code)) return null;
      throw error;
    });
    const pinned = assistantRoutingGoalFromMetadata(context.session.metadata);
    return { pinned, goal: native?.status === "available" ? native.goal : native?.goal || pinned };
  }
  async function cleanupHelper(context, state) {
    const helper = state.helper;
    if (!helper) return;
    const result = await agent.deleteEphemeralConversation(helper.scope, {
      conversationId: helper.conversationId,
      ...(helper.executionProfile ? { executionProfile: helper.executionProfile } : {}),
      cleanupExecutionId: helper.executionId || ""
    }, { assistantSelection: helper.selection, vibe64User: state.submittedBy });
    if (result?.ok !== true) throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
    // The id comes from the saved request: only a routing helper's own (router_<uuid>, assistantRoutingDecisions.js)
    // names a folder of assistant-helpers, where "..", a path or nothing would name one outside it.
    const id = String(helper.scope?.id || "");
    const root = path.join(context.runtime.stateRoot, "assistant-helpers", id);
    if (!/^router_[a-f0-9-]+$/u.test(id) ||
        helper.scope.runtimeRoot !== path.join(root, "runtime") || helper.scope.workdir !== path.join(root, "workdir")) {
      throw failure("The routing helper directory does not match its request.", "vibe64_assistant_routing_helper_directory_mismatch");
    }
    await removeTree(root);
  }
  /**
   * Closes the routing helper and saves the request without it.
   */
  async function releaseHelper(context, state) {
    await cleanupHelper(context, state);
    state.helper = null;
    delete state.error;
    await save(context, state);
  }
  /**
   * The saved routing settings: their revision and the owner's and non-owners' assignments.
   */
  function readRoutingSettings() {
    return createAssistantRoutingStore({ systemRoot: routingState.systemRoot }).read();
  }

  /**
   * The request's next automatic turn: the plan's Review and Deslop sends Genesis's requests for Review and Deslop over
   * the plan's changes as the message's last paragraphs (planReviewMessage); Senior's planning turn after a plan
   * handoff writes the plan from the request and the conversation; the acting turn after an act handoff does what the
   * person asked, from the request and the conversation; every other stage continues the request's own work.
   */
  async function prepareFollowup(context, state, stage, { resumeNote = "" } = {}) {
    state.stage = stage;
    const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
    const handoff = stage === "planning" ? state.planHandoff : null;
    const acting = stage === "implementation" ? state.actHandoff : null;
    const reviewer = state.mode === "auto" ? "Senior" : assistantModeLabel(state.resolvedMode);
    const planReview = assistantRunsPlanReview(state);
    let displayMessage = stage === "planning" ? "Continue planning." : "Continue implementation.";
    if (handoff) displayMessage = handoff.implementing ? "Senior changes the plan." : "Senior makes the plan.";
    if (acting) displayMessage = `${assistantModeLabel(state.resolvedMode)} does what you asked.`;
    if (stage === "review") displayMessage = planReview ? "Senior reviews and deslops the plan's changes." : `Continue ${reviewer} review.`;
    let lead = "Continue the authorised work from its current state; preserve completed work and do not reduce scope.";
    // Senior changed the plan being implemented: the implementation goes on from the plan as it now is.
    if (stage === "implementation" && state.resumeImplementation) {
      lead = `Continue implementing the current plan: Senior has changed it, so read it again and work its remaining items. ${PLAN_ITEMS_TOGETHER} Preserve completed work and do not reduce scope.`;
    }
    if (handoff) lead = handoff.implementing ? ASSISTANT_PLAN_CHANGE_MESSAGE : ASSISTANT_PLAN_HANDOFF_MESSAGE;
    if (acting) lead = ASSISTANT_ACT_HANDOFF_MESSAGE;
    if (stage === "review" && !planReview) lead = ASSISTANT_SENIOR_VERIFICATION_MESSAGE;
    let previous = `Previous outcome: ${state.outcome?.explanation || "The previous turn was interrupted or ended without a valid outcome."}`;
    if (handoff) previous = `The previous turn (${assistantModeLabel(handoff.role)}) handed this request to Senior and wrote no plan.`;
    if (acting) {
      previous = `The previous turn (${assistantModeLabel(acting.role)}) could only ${acting.reason === "planning" ? "plan" : "answer"} ` +
        "and handed this request on without acting.";
    }
    const told = [`Original request: ${state.input.message}`, steeringLine(state.steering), previous];
    // The plan's Review and Deslop ends with Genesis's two requests, where Genesis recognises each run.
    const message = planReview ? [...told, await planReviewMessage(context)].join("\n\n") : [lead, ...told].join("\n\n");
    state.followup = {
      messageId: randomUUID(),
      planRevision: plan?.revision || null,
      ...await followupConversation(context.runtime.store, context.session.sessionId),
      // A turn resumed after an interruption leads with Vibe64's note of what interrupted it.
      displayMessage: resumeNote ? "Continue after the interruption." : displayMessage,
      message: resumeNote ? `${resumeNote}\n\n${message}` : message,
      ...(resumeNote ? { resume: true } : {})
    };
    state.delivery = "pending";
    delete state.attemptedMessageId;
  }

  /**
   * The plan's Review and Deslop message: its instructions, then Genesis's requests for Review and Deslop over the
   * plan's changes as its last paragraphs. A pass Genesis can't run here is named, and the turn does that part itself.
   * It promises the plan's final check only while the chat's "Run full test suite after plan" switch is on.
   * @param {object} context
   */
  async function planReviewMessage(context) {
    let requests;
    try {
      requests = await planReviewRequests(context.session, listPasses);
    } catch (error) {
      requests = { review: "", deslop: "", problems: [`Genesis's passes could not be read: ${error.message}`] };
    }
    const problems = requests.problems.length
      ? `[Vibe64: ${requests.problems.join(" ")} Review and deslop the plan's changes yourself as this message says.]\n\n` : "";
    return problems + assistantPlanReviewMessage({ ...requests, fullTestSuite: runsFullTestSuite(context.session.metadata) });
  }

  /**
   * The request's prepared step, unsent, decided again from the conversation and plan as they are now: what its
   * delivery compares with them. Its message, and so the step itself, stays as it was prepared, but for the steering
   * accepted since (a message that joined the step while it waited, item 32): its line names every entry now.
   * @param {object} context
   * @param {object} state the saved routing request, with its prepared follow-up
   * @param {{ revision: string } | null} plan the current plan, when the request involves one
   */
  async function refreshFollowup(context, state, plan) {
    // The step's own line follows its original request, which may quote a line of its own (an answer's request).
    const original = `Original request: ${state.input.message}`;
    const message = state.followup.message;
    const after = message.includes(original) ? message.indexOf(original) + original.length : 0;
    Object.assign(state.followup, await followupConversation(context.runtime.store, context.session.sessionId), {
      planRevision: plan?.revision || null,
      message: message.slice(0, after) + message.slice(after).replace(/^Accepted steering: .*$/mu, () => steeringLine(state.steering))
    });
  }

  return Object.freeze({
    mark,
    keyFor,
    cancelKey,
    isCancelling,
    save,
    announce,
    announceSelection,
    writeNotice,
    writeMessage,
    recordPlanState,
    stopPlan,
    startCheck,
    checkRunning,
    currentGoal,
    cleanupHelper,
    releaseHelper,
    readRoutingSettings,
    prepareFollowup,
    planReviewMessage,
    refreshFollowup
  });
}

export {
  createAssistantRoutingRecords
};
