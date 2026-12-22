// A request handed on by the turn that could not do it: the plan handoff (a plan change only Senior may make goes to
// Senior's planning turn, assistantPlanHandoff.js) and the act handoff (an action a turn that may only answer or only
// plan was asked for goes to an implementation turn, assistantActHandoff.js). The plan command records the handoff
// for the running turn; when that turn completes unstopped, the same request continues in the turn that may do it,
// with no new message from the person, before any other outcome of the ended turn. The plan start too is the running
// turn's plan command under the same lock: the person asked in chat to build the plan, so it is Building at once.
import { read, failure, assistantActHandsOn, assistantPlanHandsOff, takePersonsTurn } from "./assistantRoutingRequests.js";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { planRunState } from "../shared/planState.js";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { PLAN_HANDOFF_OPERATIONS, assistantPlanHandoffNotice } from "./assistantPlanHandoff.js";
import { assistantActHandoffNotice, assistantActingRole } from "./assistantActHandoff.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

// What plan start, as a turn runs it, hears at a plan the person paused (15 Dec 2026).
const PLAN_PAUSED_REFUSAL = "The person paused this plan: only their Resume turns it back on. Nothing changed: tell them " +
  "the plan is paused, and do what they asked without working it.";

/**
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {(context: object, state: object, error: any) => Promise<void>} dependencies.settleRefusedStep a refused
 *   automatic step, which waits for the person's Continue (assistantRoutingOutcomes.js)
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor's run, which a person's turn a refused step
 *   of a plan waits for is read against (takePersonsTurn)
 * @param {(context: object, state: object) => Promise<void>} [dependencies.continueQueuedStart] starts the first turn of
 *   a queued plan the ended turn queued and made current (assistantRoutingPlanQueue.js)
 */
function createAssistantRoutingHandoffs({
  records, delivery, agent, exclusiveAfterWrites, settleRefusedStep, serverRun, continueQueuedStart = doNothing
}) {
  /**
   * The plan command refused Auto's running turn a plan change only Senior may make (creating a plan, changing its
   * scope, reopening or archiving it), or the turn handed it over itself: the request is Senior's once this turn ends.
   */
  async function handPlanToSenior(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!assistantPlanHandsOff(state) || input.messageId !== state.messageId || input.turnId !== state.turnId ||
          !PLAN_HANDOFF_OPERATIONS.includes(input.operation)) {
        throw failure("The plan handoff does not match the active Auto request and turn.", "vibe64_assistant_plan_handoff_mismatch");
      }
      const native = await agent.sessionState(sessionId, context);
      if (!native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the active turn can hand its plan change to Senior.", "vibe64_assistant_plan_handoff_turn_inactive");
      }
      state.planHandoff = {
        turnId: state.turnId,
        role: state.resolvedMode,
        reason: state.reason,
        operation: input.operation,
        // Handed over while implementing the plan: once Senior saves the change, the implementation goes on.
        // A request Router took for implementation that never worked on the plan is planning, which waits.
        ...(state.stage === "implementation" && state.planInvolved ? { implementing: true } : {})
      };
      await records.save(context, state);
      return { ok: true, handedTo: "senior" };
    });
  }

  /**
   * The turn whose plan change only Senior may make ended: the same request continues as Senior's planning turn, with
   * the conversation, and then follows planning's own outcomes. Handed over while implementing, the implementation
   * goes on once Senior saves the change.
   */
  async function continueWithSeniorPlan(context, state) {
    Object.assign(state, { resolvedMode: "senior", reason: "planning", workflow: false, review: false, planInvolved: false });
    // An action the turn handed on too is the planning turn's to hand on once the plan is saved.
    delete state.actHandoff;
    if (state.planHandoff.implementing) state.resumeImplementation = true;
    state.steps = (state.steps || 0) + 1;
    state.stalledTurns = 0;
    delete state.outcome;
    await records.prepareFollowup(context, state, "planning");
    const notice = assistantPlanHandoffNotice(state);
    delete state.planHandoff;
    state.status = "working";
    await records.save(context, state);
    await records.writeNotice(context, state, notice);
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      // Refused beside the person's own turn, a plan's step waits for that turn's end, which carries the plan on.
      if (!await takePersonsTurn({ agent, records, serverRun }, context, state, error)) await settleRefusedStep(context, state, error);
    }
  }

  /**
   * `vibe64-helper plan act`: the running turn, which may only answer or only plan, was asked to act. The request is
   * an implementation turn's once this turn ends (continueActing).
   */
  async function handActionOn(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!assistantActHandsOn(state) || input.messageId !== state.messageId || input.turnId !== state.turnId) {
        throw failure("The act handoff does not match the active request and turn.", "vibe64_assistant_act_handoff_mismatch");
      }
      const native = await agent.sessionState(sessionId, context);
      if (!native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the active turn can hand its request on.", "vibe64_assistant_act_handoff_turn_inactive");
      }
      state.actHandoff = { turnId: state.turnId, role: state.resolvedMode, reason: state.reason };
      await records.save(context, state);
      return { ok: true, handedTo: "implementation" };
    });
  }

  /**
   * `vibe64-helper plan start`: the person asked in chat to build the plan (not with Implement plan), so the running
   * turn starts it before its work and the plan is Building, as Implement plan makes it, instead of only once the turn
   * ends (11 Dec 2026: whs2's bar said "Plan not started yet" for the whole turn that built Plan B). It turns the plan on
   * only when it has no record yet: a plan already running (or waiting for the person) stays as it is, and a plan the
   * person paused is refused, since only their Resume turns it back on (15 Dec 2026); a turn that may only answer or only
   * plan hands the build on with plan act instead.
   */
  async function startPlan(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      const native = await agent.sessionState(sessionId, context);
      if (!state || state.stopped || state.status !== "working" || state.delivery !== "accepted" || !state.turnId ||
          input.messageId !== state.messageId || input.turnId !== state.turnId ||
          !native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the running request's turn starts the plan: nothing changed.", "vibe64_assistant_plan_start_turn_inactive");
      }
      if (assistantTaskPurpose(state.task)) {
        throw failure("A pass started on its own, a Custom or repair chat does not start the plan: nothing changed.", "vibe64_assistant_plan_start_task");
      }
      if (assistantActHandsOn(state)) {
        throw failure("This turn may only answer or only plan, so it starts no plan: run vibe64-helper plan act, and the turn " +
          "that builds starts it.", "vibe64_assistant_plan_start_act");
      }
      const plan = await readWorkPlan(context);
      if (plan?.status !== "active") throw failure("There is no active plan to start: nothing changed.", "vibe64_assistant_plan_start_no_plan");
      const current = await readPlanState(context).catch(() => null);
      if (planRunState(current) === "paused") throw failure(PLAN_PAUSED_REFUSAL, "vibe64_assistant_plan_start_paused");
      // Building, the chat's request is the plan's (worksPlan): Stop, a turn that ends unfinished and Pause act on the
      // plan the same way, however it started. It stays the plan's once the person pauses it, so its report still goes
      // through and its end starts nothing.
      if (!current) await records.recordPlanState(context, { on: true, phase: "building" });
      if (!state.planInvolved) {
        state.planInvolved = true;
        await records.save(context, state);
      }
      return { ok: true, state: current?.phase || "building", started: !current };
    });
  }

  /**
   * The turn that could only answer or plan, asked to act, ended: the same request continues as an implementation
   * turn, Junior's after Auto's planning and the turn's own role otherwise, as Router's implementation would have, and
   * then follows implementation's own outcomes. Whatever plan the work involves its own outcome says.
   */
  async function continueActing(context, state) {
    Object.assign(state, {
      resolvedMode: assistantActingRole(state),
      reason: "implementation",
      workflow: true,
      review: state.mode === "auto",
      planInvolved: false
    });
    for (const field of ["resumeImplementation", "outcome"]) delete state[field];
    state.steps = (state.steps || 0) + 1;
    state.stalledTurns = 0;
    await records.prepareFollowup(context, state, "implementation");
    const notice = assistantActHandoffNotice(state);
    delete state.actHandoff;
    state.status = "working";
    await records.save(context, state);
    await records.writeNotice(context, state, notice);
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      // Refused beside the person's own turn, a plan's step waits for that turn's end, which carries the plan on.
      if (!await takePersonsTurn({ agent, records, serverRun }, context, state, error)) await settleRefusedStep(context, state, error);
    }
  }

  /**
   * The ended turn's handoff, decided before any other outcome: a completed, unstopped turn's own handoff continues the
   * request (a plan it queued that started at once first, whose own first turn starts now; then a plan handoff, whose
   * planning turn hands an action on itself once the plan is saved); any other turn's end drops it.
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
    if (state.planHandoff) {
      if (state.planHandoff.turnId === state.turnId && completed) {
        await continueWithSeniorPlan(context, state);
        return true;
      }
      delete state.planHandoff;
    }
    if (state.actHandoff) {
      if (state.actHandoff.turnId === state.turnId && completed) {
        await continueActing(context, state);
        return true;
      }
      delete state.actHandoff;
    }
    return false;
  }

  return Object.freeze({
    handPlanToSenior,
    handActionOn,
    startPlan,
    continueHandedOn
  });
}

export {
  createAssistantRoutingHandoffs
};
