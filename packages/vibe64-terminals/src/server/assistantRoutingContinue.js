import { readWorkPlan } from "./assistantWorkPlan.js";
import { workPlanAtPasses } from "../shared/assistantWorkPlan.js";
import { nextPlanPass } from "./planPasses.js";
import { failure, followupFitsPlan, usesWorkPlan } from "./assistantRoutingRequests.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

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

/**
 * The person's Continue of a waiting request, which its own Continue (`reviewAction: "retry"`) and the plan's Continue
 * (`passAction: "continue"`, while one of the plan's steps waits) both take (assistantRoutingAdmission.js).
 * @param {{ records: AssistantRoutingRecords, decisions: AssistantRoutingDecisions, delivery: AssistantRoutingDelivery,
 *   listPasses: typeof import("@local/vibe64-genesis/server").listGenesisPasses }} collaborators
 */
function createAssistantRoutingContinue({ records, decisions, delivery, listPasses }) {
  /**
   * The person's Continue of the saved request that waits for it (continuable): a delivery left unconfirmed is checked
   * without sending it twice; otherwise its step is prepared again (a plan's pass from the plan as it now says) and
   * sent as theirs, under their request. Refused, it waits again with the reason. Called under the session's lock.
   */
  async function continueRequest(sessionId, context, state) {
    if (state.delivery !== "uncertain") {
      // Continuing a plan's passes, after Stop too, runs the plan's next pass as the plan now says.
      if (state.stage === "pass") {
        const plan = await readWorkPlan(context);
        const next = workPlanAtPasses(plan) ? await nextPlanPass(context, plan, listPasses) : null;
        if (!next) throw failure("This plan has no pass left to run. Open the plan to check it.", "vibe64_assistant_routing_plan_passes_done");
        if (next.problem) throw failure(`${next.title} can't run: ${next.problem}`, "vibe64_assistant_routing_plan_pass_blocked");
        state.pass = { id: next.id, title: next.title, item: next.item, request: next.request };
        state.planInvolved = true;
        for (const field of ["outcome", "passReply", "planPassNote"]) delete state[field];
        await records.prepareFollowup(context, state, "pass");
      } else if (state.delivery === "accepted" || state.followup && !Array.isArray(state.followup.messages)) {
        const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
        // Continue resumes an implementation from the plan as it now is; another stage needs the plan it left.
        if (usesWorkPlan(state) && plan?.revision !== (state.followup?.planRevision || state.workPlan?.revision) &&
            !(state.stage === "implementation" && plan?.status === "active")) throw retainedPlanChanged();
        await records.prepareFollowup(context, state, state.stage);
      } else if (state.followup) {
        // The person's Continue is newer than the conversation: the step goes on from it as it is, if the plan fits.
        const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
        if (!followupFitsPlan(state, plan, { continued: true })) throw retainedPlanChanged();
        await records.refreshFollowup(context, state, plan);
      }
      state.stopped = false;
      state.status = "working";
      state.delivery = "pending";
      state.steps = 0;
      state.stalledTurns = 0;
    }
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

  return Object.freeze({ continueRequest });
}

export { continuable, createAssistantRoutingContinue };
