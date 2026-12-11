import { readWorkPlan } from "./assistantWorkPlan.js";
import { endWithPlan, wasPlanStep } from "./assistantRoutingRequests.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

/** The answer to Check delivery when it sends nothing: the request ended with its plan. */
const settled = (state) => ({ ok: true, delivered: false, messageId: state.messageId, status: state.status });

/**
 * Whether the saved request waits for Check delivery: its next step's message may have left, unconfirmed. Nothing
 * else of a request waits for the person (10 Dec 2026, one status per chat): a request runs or ends; a plan waits in its
 * own record (shared/planState.js).
 */
const continuable = (state) => state?.status !== "working" && state?.delivery === "uncertain" && Boolean(state.followup || state.attemptedMessageId);

/**
 * Check delivery of a request's step whose message may have left (`reviewAction: "retry"`, assistantRoutingAdmission.js):
 * the AI's receipt decides, so the step is never sent twice.
 * @param {{ records: AssistantRoutingRecords, decisions: AssistantRoutingDecisions, delivery: AssistantRoutingDelivery }} collaborators
 */
function createAssistantRoutingContinue({ records, decisions, delivery }) {
  /**
   * Checks the step's delivery under the person's request, and sends it as theirs only where the AI never received it;
   * refused, the request ends with the reason. A step of a plan that has ended ends with it, sending nothing. Called under
   * the session's lock.
   * @returns {Promise<object>} Check delivery's answer
   */
  async function continueRequest(sessionId, context, state) {
    if (wasPlanStep(state) && !await readWorkPlan(context)) {
      endWithPlan(state);
      await records.save(context, state);
      return settled(state);
    }
    try {
      await decisions.admitMigratedRequest(context, state);
      return await delivery.deliver(sessionId, { ...context, continuedByPerson: true }, state, Boolean(state.followup));
    } catch (error) {
      state.delivery = state.attemptedMessageId ? "uncertain" : "pending";
      state.status = "complete";
      state.error = error.message;
      await records.save(context, state);
      throw error;
    }
  }

  return Object.freeze({ continueRequest });
}

export { continuable, createAssistantRoutingContinue };
