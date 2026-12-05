import { assistantGoalIsActive, assistantRunsPlanReview } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  assistantReplyAsksPerson,
  latestAssistantQuestionsAwaitingUserReply
} from "@local/vibe64-runtime/shared/conversationQuestions";
import { readWorkPlan } from "./assistantWorkPlan.js";
import {
  followupFitsPlan,
  owesStep,
  personTurn,
  turnLastUserMessageId,
  userTurnsSince,
  usesWorkPlan
} from "./assistantRoutingRequests.js";
import { PLANNED_RESTART_REFUSAL_CODE } from "@local/vibe64-core/server/plannedRestartNotice";
import { ACCOUNT_REFUSALS } from "./turnInterruptions.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */

// A turn's end waits this long between tries for a lock another operation holds, so the tries never spin.
const TURN_END_RETRY_MS = 250;
// What an owed automatic step, and one held for the person, tells them.
const OWED_STEPS = Object.freeze({
  planning: "Planning",
  implementation: "Implementation",
  review: "Senior's review"
});
const owedName = (state) => assistantRunsPlanReview(state) ? "The plan's Review and Deslop"
  : OWED_STEPS[state.stage] || "The next step";
const owedStep = (state) => `${owedName(state)} starts by itself.`;
const HELD_FOR_PERSON = "A message came after Vibe64 decided this step, so it waits for you: Continue takes it.";
const HELD_BUSY = "Something else holds the chat now (a turn, a question, an approval or a goal), so this step waits for you: Continue takes it.";
const HELD_FOR_QUESTION = "The last answer asks something, so this step waits for you: Continue takes it.";
const PLAN_CHANGED = "The plan changed before this step started. Read it and send a new request.";
/** What a step its AI account refused waits for: `refusal` is the account's own words. */
const accountStepWait = (refusal) => `${String(refusal || "The AI account can't be used now").replace(/[.\s]+$/u, "")}. ` +
  "Vibe64 starts this step once an AI account you can use is set in AI Accounts.";

/**
 * A request's automatic step (its next turn: the plan's Review and Deslop, the next implementation turn, a resume)
 * that a planned restart paused, or that a restart cut off, is owed: the server decides it again once, when the
 * restart window ends without a restart (decideOwed) or at the restarted server's recovery, never at a later turn's
 * end. A step any other turn or message came before waits for the person's Continue instead. A message of the
 * person's own since, Stop and Cancel still end the automatic start.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingAdmission} dependencies.admission
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 */
function createAssistantRoutingOwedSteps({ routingState, records, delivery, admission, agent, exclusiveAfterWrites }) {
  /**
   * The lock for what follows a Main chat turn, which is never lost to a busy lock, whoever holds it: it queues again
   * until it runs or routing closes, as it does behind a Save or Update, so nothing waits for a page to reconcile the
   * request. A temporary chat's turn end retries a busy lock itself (temporaryConversationLifecycle.js).
   */
  async function exclusiveAtTurnEnd(sessionId, options, operation) {
    for (;;) {
      try {
        return await exclusiveAfterWrites(sessionId, options, operation);
      } catch (error) {
        // Only Main chat's routing allows Auto.
        if (error?.code !== "vibe64_agent_write_mode_busy" || !routingState.allowAuto || admission.isClosing()) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, TURN_END_RETRY_MS));
    }
  }

  /**
   * A refused automatic step (the request's next turn, not sent) that a planned restart paused: it is owed, decided
   * again once when the window ends (decideOwed) or at the restarted server's recovery. Any other refusal is the
   * caller's: the step waits for the person's Continue.
   * @param {object} context
   * @param {object} state the saved routing request
   * @param {any} error the refusal
   * @returns {Promise<boolean>} whether the refusal left the step owed
   */
  async function oweRefusedStep(context, state, error) {
    if (!routingState.allowAuto || !state.followup || state.attemptedMessageId || state.stopped || state.cancelled ||
        error?.code !== PLANNED_RESTART_REFUSAL_CODE) return false;
    Object.assign(state, { status: "waiting", delivery: "pending", error: error.message });
    state.followup.owed = true;
    await records.save(context, state);
    return true;
  }

  /**
   * The owed step decided once, from the conversation and plan as they are now: it goes ahead unless something else
   * holds the chat (a turn running, a question or approval pending, a goal), which leaves it for the person's
   * Continue; it is never decided again at a later turn's end. A message of the person's own since the step was decided
   * waits for their Continue, and so does an answer since that asks something; a plan the step no longer fits needs a
   * new request. Another session's message, and Vibe64's own notes and follow-ups, are never the person's word on it.
   */
  async function continueOwed(context, state) {
    const sessionId = context.session.sessionId;
    const store = context.runtime.store;
    const hold = async (fields) => {
      delete state.followup.owed;
      Object.assign(state, fields);
      await records.save(context, state);
    };
    const native = await agent.sessionState(sessionId, context).catch(() => null);
    if (!native || native.ok === false || native.turn?.active || native.pendingRequests?.length || native.turn?.waitingForInput ||
        assistantGoalIsActive((await records.currentGoal(sessionId, context)).goal)) return hold({ error: HELD_BUSY });
    const since = await userTurnsSince(store, sessionId, state.followup.lastUserMessageId);
    if (!since || since.some(personTurn)) return hold({ error: HELD_FOR_PERSON });
    if (since.length && assistantReplyAsksPerson(latestAssistantQuestionsAwaitingUserReply(
      await store.readConversationTail(sessionId, { userLimit: 1 })
    ))) {
      return hold({ error: HELD_FOR_QUESTION });
    }
    const plan = usesWorkPlan(state) ? await readWorkPlan(context).catch(() => null) : null;
    if (!followupFitsPlan(state, plan)) return hold({ error: PLAN_CHANGED });
    await records.refreshFollowup(context, state, plan);
    delete state.followup.owed;
    state.status = "working";
    delete state.error;
    await records.save(context, state);
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await settleRefusedStep(context, state, error);
    }
  }

  /**
   * The next step a server's recovery prepared for a turn an earlier server sent and never saw end (a restart cut off
   * its scheduling). None of it was sent, so it is owed and decided as any owed step, with whatever the conversation
   * gained after that turn (its own message and its steers) counting as having come since. A temporary chat's waits
   * for Continue, as it has no automatic steps.
   * @param {object} context
   * @param {object} state the saved routing request, with the step prepared
   * @param {string} ended the message the ended turn was sent as
   */
  async function continueRecovered(context, state, ended) {
    state.status = "waiting";
    if (!routingState.allowAuto) {
      state.error = "Scheduling was disconnected. Resume the retained stage when ready.";
      await records.save(context, state);
      return;
    }
    state.followup.lastUserMessageId = await turnLastUserMessageId(context.runtime.store, context.session.sessionId, state, ended);
    state.followup.owed = true;
    state.error = owedStep(state);
    await records.save(context, state);
    await continueOwed(context, state);
  }

  /**
   * A refused automatic step: owed when a planned restart paused it (oweRefusedStep); otherwise it
   * waits for the person, with its delivery uncertain when its message may have left. One its AI account refused
   * before anything was sent (not connected or signed out, Claude Code's own sign-in refusal, another person's, or
   * changed before the send: ACCOUNT_REFUSALS) waits for an account instead, marked on its follow-up
   * (`followup.awaitsAccount`, which waitsForAccount reads), and setting one starts it once (continueAfterAccount).
   * @param {object} context
   * @param {object} state the saved routing request
   * @param {any} error the refusal
   */
  async function settleRefusedStep(context, state, error) {
    if (await oweRefusedStep(context, state, error)) return;
    const forAccount = routingState.allowAuto && Boolean(state.followup) && !state.attemptedMessageId && !state.stopped &&
      !state.cancelled && ACCOUNT_REFUSALS.includes(error?.code);
    state.status = "waiting";
    state.delivery = state.attemptedMessageId ? "uncertain" : "pending";
    state.error = forAccount ? accountStepWait(error.message) : error.message;
    if (forAccount) state.followup.awaitsAccount = true;
    else if (state.followup) delete state.followup.awaitsAccount;
    await records.save(context, state);
  }

  /**
   * A step its AI account refused, once an AI account is set (continueAfterAccountSet, under the session's lock): it
   * loses its mark and is owed, then decided again at once as any owed step is (continueOwed), as the person it ran
   * for, so a turn running, a question or a message of the person's own since still holds it. A refusal again marks it
   * again.
   * @param {object} context
   * @param {object} state the saved routing request, waiting for an account on its follow-up
   */
  async function continueAfterAccount(context, state) {
    delete state.followup.awaitsAccount;
    state.followup.owed = true;
    state.error = owedStep(state);
    await records.save(context, state);
    await continueOwed(context, state);
  }


  return Object.freeze({
    exclusiveAtTurnEnd,
    oweRefusedStep,
    settleRefusedStep,
    continueAfterAccount,
    owesStep,
    continueOwed,
    continueRecovered
  });
}

export {
  createAssistantRoutingOwedSteps
};
