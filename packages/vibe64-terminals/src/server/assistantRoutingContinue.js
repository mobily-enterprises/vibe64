import { readWorkPlan } from "./assistantWorkPlan.js";
import { endWithPlan, failure, followupFitsPlan, planBound, usesWorkPlan } from "./assistantRoutingRequests.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingPlanPasses} AssistantRoutingPlanPasses */

/** Continue's refusal of a step whose plan changed so that it no longer fits. */
const retainedPlanChanged = () => failure(
  "The retained plan changed. Inspect it and send a fresh request.",
  "vibe64_assistant_routing_retained_plan_changed"
);

/**
 * Whether the saved request waits for the person's Continue: its next step prepared, its delivery unconfirmed, or its
 * sent turn ended with its workflow (or its planning) to go on.
 */
const continuable = (state) => state?.status === "waiting" && (Boolean(state.followup) || state.delivery === "uncertain" ||
  state.delivery === "accepted" && (Boolean(state.workflow) || state.stage === "planning"));

/** Continue's answer when it sends nothing: the request finished its plan, or ended with a plan that ended. */
const settled = (state) => ({ ok: true, delivered: false, messageId: state.messageId, status: state.status });

/**
 * The person's Continue of a waiting request, which its own Continue (`reviewAction: "retry"`) and the plan's Continue
 * (`passAction: "continue"`, while one of the plan's steps waits) both take (assistantRoutingAdmission.js).
 * @param {{ records: AssistantRoutingRecords, decisions: AssistantRoutingDecisions, delivery: AssistantRoutingDelivery,
 *   planPasses: AssistantRoutingPlanPasses }} collaborators
 */
function createAssistantRoutingContinue({ records, decisions, delivery, planPasses }) {
  /** Sends the request's step as the person's, under their request; refused, it waits again with the reason. */
  async function sendAsPerson(sessionId, context, state) {
    try {
      await decisions.admitMigratedRequest(context, state);
      // The person's Continue sends the follow-up: it is theirs, under their request.
      return await delivery.deliver(sessionId, { ...context, continuedByPerson: true }, state, Boolean(state.followup));
    } catch (error) {
      state.delivery = state.attemptedMessageId ? "uncertain" : "pending";
      state.status = "waiting";
      state.error = error.message;
      await records.save(context, state);
      throw error;
    }
  }

  /**
   * The person's Continue of the saved request that waits for it (continuable): a delivery left unconfirmed is checked
   * without sending it twice. A step of a plan that has ended ends with it, sending nothing. At the plan's passes, what
   * goes on is decided as at the end of a pass's turn (continuePlanPasses): the plan's next pass, sent as theirs, the
   * plan finished once none is left, or the reason a pass can't run, which refuses it. Any other step is prepared again
   * and sent as theirs. Called under the session's lock.
   * @returns {Promise<{ response: object, finished: object | null }>} Continue's answer, and a finished plan's work to
   *   save once the lock is free (saveFinished)
   */
  async function continueRequest(sessionId, context, state) {
    if (state.delivery === "uncertain") return { response: await sendAsPerson(sessionId, context, state), finished: null };
    const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
    if (planBound(state) && !plan) {
      endWithPlan(state);
      await records.save(context, state);
      return { response: settled(state), finished: null };
    }
    if (state.stage === "pass") {
      // Continuing a plan's passes, after Stop too, goes on from the plan as it now says.
      state.stopped = false;
      const send = () => sendAsPerson(sessionId, context, state);
      const { finished, sent, blocked } = await planPasses.continuePlanPasses(context, state, plan, send);
      // The reason a pass can't run, or the plan could not be finished, refuses it, as the request now shows it.
      if (blocked) throw failure(state.error, "vibe64_assistant_routing_plan_pass_blocked");
      if (state.status === "waiting" && !sent) throw failure(state.error, "vibe64_assistant_routing_plan_not_finished");
      return { response: sent || settled(state), finished };
    }
    if (state.delivery === "accepted" || state.followup && !Array.isArray(state.followup.messages)) {
      // Continue resumes an implementation from the plan as it now is; another stage needs the plan it left.
      if (usesWorkPlan(state) && plan?.revision !== (state.followup?.planRevision || state.workPlan?.revision) &&
          !(state.stage === "implementation" && plan?.status === "active")) throw retainedPlanChanged();
      await records.prepareFollowup(context, state, state.stage);
    } else if (state.followup) {
      // The person's Continue is newer than the conversation: the step goes on from it as it is, if the plan fits.
      if (!followupFitsPlan(state, plan, { continued: true })) throw retainedPlanChanged();
      await records.refreshFollowup(context, state, plan);
    }
    Object.assign(state, { stopped: false, status: "working", delivery: "pending", steps: 0, stalledTurns: 0 });
    return { response: await sendAsPerson(sessionId, context, state), finished: null };
  }

  return Object.freeze({ continueRequest });
}

export { continuable, createAssistantRoutingContinue };
