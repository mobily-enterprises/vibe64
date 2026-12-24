import { REQUEST_OPEN, moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import {
  endWithPlan, fromAnotherSession, fromColleague, notSent, waitInMasterPass, wasPlanStep, worksPlan
} from "./assistantRoutingRequests.js";
import { runningMasterPass } from "./masterPassRecord.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

/** The answer to Check delivery when it sends nothing: the request ended with its plan. */
const settled = (state) => ({ ok: true, delivered: false, messageId: state.messageId, status: state.status });

/**
 * Whether the saved request waits for Check delivery: its next step's message may have left, unconfirmed. Nothing
 * else of a request waits for the person (10 Dec 2026, one status per chat): a request is open or ended, and a turn that
 * ended without saying where it got is read as such (assistantRequestState.js requestView), with Continue; a plan waits
 * in its own record (shared/planState.js).
 */
const continuable = (state) => state?.status !== REQUEST_OPEN && state?.delivery === "uncertain" && Boolean(state.followup || state.attemptedMessageId);

// What the person's reply to a running Master pass that waits for them tells its next turn first (carryMasterPass).
const PERSONS_MESSAGE_FIRST = "The person's message comes first: answer it or do what it asks, then carry on with the Master pass.";

/**
 * The person's Continue (`reviewAction: "retry"`, assistantRoutingAdmission.js): Check delivery of a request's step whose
 * message may have left, where the AI's receipt decides, so the step is never sent twice; or, for an open request whose
 * turn ended without saying where it got, its step sent again from the conversation as it is now, as the restart's
 * resume sends it (REQUEST_MOVES.continue).
 * @param {{ records: AssistantRoutingRecords, decisions: AssistantRoutingDecisions, delivery: AssistantRoutingDelivery,
 *   planChecker: { refusedStep: (context: object, state: object, error: Error) => Promise<void> } }} collaborators
 *   planChecker.refusedStep: the wait a plan's refused next step leaves (outcomes' refusedStep)
 */
function createAssistantRoutingContinue({ records, decisions, delivery, planChecker }) {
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
      if (state.status === REQUEST_OPEN && state.delivery === "accepted") {
        await records.prepareFollowup(context, state, state.stage ?? null);
        moveRequest(state, "continue");
      }
      return await delivery.deliver(sessionId, { ...context, continuedByPerson: true }, state, Boolean(state.followup));
    } catch (error) {
      // A plan's step leaves the plan as a refused next step does (refusedStep): waiting for the person, or for Check
      // delivery where it may have left. Review of item 17, 24 Dec 2026: the request ended and the plan stayed on and
      // building, with no turn running and nothing on its way.
      if (state.followup && await worksPlan(context, state)) {
        await planChecker.refusedStep(context, state, error);
        throw error;
      }
      // Unattempted, the person's own message never left (failed, with Retry, as admission leaves it); a step Vibe64
      // prepared waits to be sent (pending).
      state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
      moveRequest(state, "refuse");
      state.error = error.message;
      await records.save(context, state);
      throw error;
    }
  }

  /**
   * The person's own message to a running Master pass that waits for them (waitInMasterPass): it carries the Master
   * pass on, as the request's next turn with their words first, keeping its task and its record; a plan of it that
   * waited goes on. It joins the request as steering, as a message between a plan's turns does (admission's joinPlan).
   * A delivery refused leaves the Master pass waiting, saying why. Another session's or Colleague's message, a pass or
   * Implement plan waits for the Master pass's end; a reply carries no attachments. Called under the session's lock.
   * @param {{ name: string, code: string } | null} explicit the pass or run the message starts (admission's explicitPass)
   * @returns {Promise<object | null>} the message's receipt, or null when no Master pass waits for this message
   */
  async function carryMasterPass(sessionId, context, state, input, explicit) {
    if (state?.messageId === input.messageId || !runningMasterPass(state) || state.awaitingAnswer !== true || state.stopped) return null;
    if (explicit || fromAnotherSession(input) || fromColleague(input) || input.planRevision) {
      throw notSent("A Master pass is running and waits for the person's reply: send this once it ends.", "vibe64_assistant_routing_master_pass_running");
    }
    if (input.attachmentIds?.length) {
      throw notSent("A reply to the Master pass carries no attachments: send it without them.", "vibe64_assistant_routing_attachments_master_pass");
    }
    state.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message, unanswered: true });
    delete state.awaitingAnswer;
    delete state.error;
    const planRecord = await readPlanState(context).catch(() => null);
    if (planRecord?.waiting) await records.recordPhase(context, planRecord.phase);
    await records.save(context, state);
    await records.writeMessage(context, state, input);
    await records.prepareFollowup(context, state, state.stage ?? null);
    state.followup.message = `[Vibe64: ${PERSONS_MESSAGE_FIRST}]\n\n${input.message}\n\n${state.followup.message}`;
    await records.save(context, moveRequest(state, "continue"));
    try {
      await delivery.deliver(sessionId, context, state, true);
    } catch (error) {
      waitInMasterPass(state);
      state.error = error.message;
      await records.save(context, state);
    }
    return { ok: true, delivered: true, messageId: input.messageId };
  }

  return Object.freeze({
    carryMasterPass,
    continueRequest
  });
}

export { continuable, createAssistantRoutingContinue };
