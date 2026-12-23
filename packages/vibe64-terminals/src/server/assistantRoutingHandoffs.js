// What the running turn hands its own request on to: the queued plan it made current at once, whose first turn starts
// as this turn ends (continueHandedOn), before any other outcome of the ended turn; and the plan start, the running
// turn's plan command under the same lock: the person asked in chat to build the plan, so it is Building at once. The
// plan handoff to Senior and the act handoff are gone (the owner, 22 Dec 2026: a level is only a choice of model, and
// any turn may act on what it was asked).
import { REQUEST_OPEN } from "@local/vibe64-runtime/shared/assistantRequestState";
import { read, failure } from "./assistantRoutingRequests.js";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { planRunState } from "../shared/planState.js";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

// What plan start, as a turn runs it, hears at a plan the person paused (15 Dec 2026).
const PLAN_PAUSED_REFUSAL = "The person paused this plan: only their Resume turns it back on. Nothing changed: tell them " +
  "the plan is paused, and do what they asked without working it.";

/**
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {(context: object, state: object) => Promise<void>} [dependencies.continueQueuedStart] starts the first turn of
 *   a queued plan the ended turn queued and made current (assistantRoutingPlanQueue.js)
 */
function createAssistantRoutingHandoffs({ records, agent, exclusiveAfterWrites, continueQueuedStart = doNothing }) {
  /**
   * `vibe64-helper plan start`: the person asked in chat to build the plan (not with Implement plan), so the running
   * turn starts it before its work and the plan is Building, as Implement plan makes it, instead of only once the turn
   * ends (11 Dec 2026: whs2's bar said "Plan not started yet" for the whole turn that built Plan B). It turns the plan on
   * only when it has no record yet: a plan already running (or waiting for the person) stays as it is, and a plan the
   * person paused is refused, since only their Resume turns it back on (15 Dec 2026).
   */
  async function startPlan(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      const native = await agent.sessionState(sessionId, context);
      if (!state || state.stopped || state.status !== REQUEST_OPEN || state.delivery !== "accepted" || !state.turnId ||
          input.messageId !== state.messageId || input.turnId !== state.turnId ||
          !native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the running request's turn starts the plan: nothing changed.", "vibe64_assistant_plan_start_turn_inactive");
      }
      // A Genesis pass builds its own plan (assistantPlanRole); Deslop and the UI pass stay outside the plan.
      if (assistantTaskPurpose(state.task) && assistantTaskPurpose(state.task) !== "pass") {
        throw failure("Deslop or the UI pass started on its own does not start the plan: nothing changed.", "vibe64_assistant_plan_start_task");
      }
      const plan = await readWorkPlan(context);
      if (plan?.status !== "active") throw failure("There is no active plan to start: nothing changed.", "vibe64_assistant_plan_start_no_plan");
      const current = await readPlanState(context).catch(() => null);
      if (planRunState(current) === "paused") throw failure(PLAN_PAUSED_REFUSAL, "vibe64_assistant_plan_start_paused");
      // Building, the chat's request is the plan's (worksPlan): Stop, a turn that ends unfinished and Pause act on the
      // plan the same way, however it started. It stays the plan's once the person pauses it, so its report still goes
      // through and its end starts nothing. A Master pass's pass plan (startPassPlan's `masterPass`) names its request on
      // its record, so the request's end saves it (automaticSaveWait.js).
      if (!current) await records.recordPlanState(context, { on: true, phase: "building", ...(input.masterPass ? { masterPass: state.messageId } : {}) });
      if (!state.planInvolved) {
        state.planInvolved = true;
        await records.save(context, state);
      }
      return { ok: true, state: current?.phase || "building", started: !current };
    });
  }

  /**
   * The ended turn's handoff, decided before any other outcome: a completed, unstopped turn that queued a plan which
   * started at once continues the request as that plan's own first turn; any other turn's end drops it.
   * @param {object} context
   * @param {object} state the saved routing request
   * @param {{ state?: string }} run the ended turn
   * @returns {Promise<boolean>} whether the request continued
   */
  async function continueHandedOn(context, state, run) {
    const completed = !state.stopped && run.state === "completed";
    if (state.queuedStart) {
      if (state.queuedStart.turnId === state.turnId && completed) {
        await continueQueuedStart(context, state);
        return true;
      }
      delete state.queuedStart;
    }
    return false;
  }

  return Object.freeze({
    startPlan,
    continueHandedOn
  });
}

export {
  createAssistantRoutingHandoffs
};
