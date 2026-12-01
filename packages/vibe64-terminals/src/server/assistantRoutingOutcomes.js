import { parseWorkPlanLines, workPlanAtPasses, workPlanPassItems, workPlanScope, workPlanStep } from "../shared/assistantWorkPlan.js";
import { readWorkPlan } from "./assistantWorkPlan.js";
import { assistantPlanReviewPass, assistantRoutingOutcomeNotice, assistantWorkflowRole } from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantPlanCompletionFollows } from "@local/vibe64-runtime/shared/assistantFinishing";
import {
  assistantReplyAsksPerson,
  latestAssistantQuestionsAwaitingUserReply
} from "@local/vibe64-runtime/shared/conversationQuestions";
import { read, endWithPlan, failure, activeMessage, receiptTurnId, savesAutomatically, usesWorkPlan } from "./assistantRoutingRequests.js";
import { createAssistantRoutingHandoffs } from "./assistantRoutingHandoffs.js";
import { readablePlan } from "./assistantRoutingPlanPasses.js";
import { createAssistantRoutingInterruptions } from "./assistantRoutingInterruptions.js";
import { createAssistantRoutingOwedSteps } from "./assistantRoutingOwedSteps.js";
import { createAssistantPlanCheck } from "./assistantPlanCheck.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */
/** @typedef {import("./types.js").AssistantRoutingPlanPasses} AssistantRoutingPlanPasses */

const MAX_WORKFLOW_STEPS = 8;
// The items a plan has built: a turn that builds one more starts a fresh allowance of steps.
const builtItems = (plan) => typeof plan?.text === "string"
  ? parseWorkPlanLines(plan.text).filter((entry) => !entry.passes && entry.built).length : 0;

/**
 * Whether this request brought its plan to its passes, or completed it: a request the chat runs a
 * plan's passes for, whose plan reached its Passes step or completed during it rather than being
 * found that way when it was admitted, or whose Senior reported complete on it at its Passes step.
 * That report is Senior's review of the plan however the request found it (recordOutcome accepts it
 * only for the agreed plan with every item outside Passes proven), so a plan an earlier review
 * left at its passes moves on too. A turn that only replies leaves a plan found there as it is: the
 * person may have stopped its passes. Only Senior's review brings a plan to its passes: Junior's
 * ticks leave it for that review, and a review that runs the plan's Review pass brings it there only
 * once that pass's item is ticked too (reviewPassTicked). A request while the person has the plan paused (they stopped
 * it, and a message since replaced their stopped step: planPaused) never moves it on: only the plan's Continue does.
 * @param {object} request the saved routing request
 * @param {{ status: string, revision: string, text: string } | null} plan the current plan
 */
function planFinishedDuringRequest(request, plan) {
  if (request?.planPaused) return false;
  const atPasses = workPlanAtPasses(plan) && reviewPassTicked(request, plan);
  const reviewed = request?.planInvolved === true && request.outcome?.decision === "complete" &&
    request.outcome.turnId === request.turnId && atPasses;
  return Boolean(request?.afterPlan) && Boolean(plan) &&
    (plan.status === "completed" || atPasses && assistantWorkflowRole(request) === "senior") &&
    (reviewed || request.afterPlan.planAtAdmission?.revision !== plan.revision);
}

/**
 * Whether Senior's review that runs the plan's Review pass in the same turn (request.reviewPass) has full-ticked that
 * pass's Passes item; true for any other request. With every item outside Passes proven, it is what makes that review
 * Done: one rule for a reported complete (refuseUnfinishedReview) and a turn that moves the plan on without one.
 * @param {object} request the saved routing request
 * @param {{ text: string } | null} plan the current plan
 */
function reviewPassTicked(request, plan) {
  const reviewPass = assistantPlanReviewPass(request);
  return !reviewPass || passItemTicked(plan, reviewPass.item);
}

/** Whether the plan's Passes item `item` (its text) is ticked. */
const passItemTicked = (plan, item) => workPlanPassItems(plan?.text || "").some((entry) => entry.text === item && entry.checked);

/**
 * Whether the plan shows the request's step done, so that a turn that ended without a confirmed outcome moves the plan
 * on as a reported completion would: one rule for each step it applies to, read from the plan as the turn left it. A
 * plan's pass is done once its own Passes item is ticked, all its complete needs; a direct chat's implementation, or
 * Senior's review of the plan in one, once Senior brought the plan to its passes or completed it during the request
 * (planFinishedDuringRequest).
 * @param {object} request the saved routing request
 * @param {{ status: string, revision: string, text: string } | null} plan the current plan
 */
function planStepDone(request, plan) {
  return request.stage === "pass" ? Boolean(request.pass?.item) && passItemTicked(plan, request.pass.item)
    : planFinishedDuringRequest(request, plan);
}

/**
 * Refuses an outcome planning may not report: planning alone authorises neither implementation nor a plan's
 * completion. A plan the planning request found built and reviewed (at its Passes step, as it was admitted) has
 * nothing left to authorise: its passes are its next step, which Senior's complete on the plan starts. Planning that
 * ticks a plan to its Passes step itself completes nothing.
 * @param {object} state the saved routing request
 * @param {{ decision: string, expectedRevision?: string }} input the reported outcome
 */
function refusePlanningOutcome(state, input) {
  if (state.stage !== "planning" || ["continue", "wait"].includes(input.decision)) return;
  const atPasses = workPlanAtPasses(state.workPlan) && state.workPlan.revision === state.afterPlan?.planAtAdmission?.revision;
  if (atPasses && input.decision === "complete" && input.expectedRevision !== undefined) return;
  if (atPasses) {
    const message = "This plan is built and reviewed: its passes are its next step. Leave it as it is and report " +
      "complete with the plan's revisions; Vibe64 then runs its Passes items, each in its own turn.";
    throw failure(message, "vibe64_assistant_workflow_planning_plan_at_passes");
  }
  throw failure("Planning alone does not authorise implementation or plan completion.", "vibe64_assistant_workflow_planning_outcome_refused");
}

/**
 * Refuses Senior's complete on a plan its review step hasn't finished: the review is Done once every item of the exact
 * agreed plan outside Passes is full-ticked (and a plan without Passes items completed), and, when it runs the plan's
 * Review pass in the same turn (request.reviewPass), once that pass's Passes item is ticked too. Each refusal names
 * what is still open.
 * @param {object} state the saved routing request
 * @param {{ status: string, text: string }} plan the current plan
 */
function refuseUnfinishedReview(state, plan) {
  const scope = (text) => workPlanScope(text, { passes: false });
  const reviewed = (plan.status === "completed" || workPlanAtPasses(plan)) && !(state.workPlan && scope(plan.text) !== scope(state.workPlan.text));
  const reviewPass = assistantPlanReviewPass(state);
  const passTicked = reviewPassTicked(state, plan);
  if (reviewed && passTicked) return;
  if (!reviewPass) {
    const message = "Senior must verify and full-tick every item of the exact agreed plan outside its Passes, " +
      "and explicitly complete a plan that has no Passes items, before completing the workflow.";
    throw failure(message, "vibe64_assistant_workflow_plan_incomplete");
  }
  const item = `its Passes item “${reviewPass.item}”`;
  if (!reviewed) {
    const message = `This review runs the plan's ${reviewPass.title} pass too, and is Done once both are ticked: verify and full-tick ` +
      `every item of the exact agreed plan outside its Passes${passTicked ? "" : `, and ${item} once everything in the pass's scope is fixed and proven`}, ` +
      "then report complete.";
    throw failure(message, "vibe64_assistant_workflow_plan_incomplete");
  }
  const message = `Every item outside the plan's Passes is proven, but this review runs the plan's ${reviewPass.title} pass too: ` +
    `full-tick ${item} (- [x] ${reviewPass.item}) once everything in its scope is fixed and proven, then report complete.`;
  throw failure(message, "vibe64_assistant_workflow_review_pass_unticked");
}

/**
 * What follows a workflow turn: the outcome its agent reports, the next automatic step, and the
 * reconciliation of a request that a restart interrupted.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingAdmission} dependencies.admission
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {AssistantRoutingPlanPasses} dependencies.planPasses What goes on from a plan: its next pass, its finish, and
 *   the end of a request whose plan ended.
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, against which a turn an
 *   earlier run sent is told apart, with how that run ended.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger Where each interrupted turn's
 *   outcome is recorded.
 */
function createAssistantRoutingOutcomes({
  routingState,
  records,
  decisions,
  delivery,
  admission,
  agent,
  exclusive,
  exclusiveAfterWrites,
  planPasses,
  serverRun,
  logger
}) {
  // An automatic step another turn or message came before: owed, then decided again (assistantRoutingOwedSteps.js).
  const owed = createAssistantRoutingOwedSteps({ routingState, records, delivery, admission, agent, exclusiveAfterWrites });
  const { exclusiveAtTurnEnd, oweRefusedStep, settleRefusedStep, continueAfterAccount, owesStep, continueOwed, continueRecovered } = owed;
  // What follows a turn an interruption ended: its red entry, and its resume once (assistantRoutingInterruptions.js).
  const interruptions = createAssistantRoutingInterruptions({
    routingState,
    records,
    decisions,
    delivery,
    admission,
    exclusiveAfterWrites,
    oweRefusedStep,
    continueAfterAccount,
    serverRun,
    logger
  });
  const { interruptionOf, afterInterruption, resumeUnsent, scheduleResume, stopUnrecovered } = interruptions;
  const planCheck = createAssistantPlanCheck({ routingState, records, delivery });
  // A turn's request handed on to the turn that may do it (assistantRoutingHandoffs.js).
  const handoffs = createAssistantRoutingHandoffs({ records, delivery, agent, exclusiveAfterWrites, continueRecovered, settleRefusedStep });

  /**
   * The active agent declares an outcome; this does not dispatch while its turn runs. Its identity is the workflow a
   * plan read returns (messageId, turnId, stage and, when given, status), under the same names.
   */
  async function recordOutcome(sessionId, input, options) {
    return exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || (!state.workflow && state.stage !== "planning") || state.stopped ||
          state.status !== "working" || state.delivery !== "accepted" || input.messageId !== state.messageId ||
          input.turnId !== state.turnId || input.stage !== state.stage || (input.status !== undefined && input.status !== state.status)) {
        throw failure("The workflow outcome does not match the active request and turn.", "vibe64_assistant_workflow_outcome_mismatch");
      }
      await decisions.validateDecision(context, state, Boolean(state.followup));
      const native = await agent.sessionState(sessionId, context);
      if (!native?.turn?.active || native.turn.id && native.turn.id !== state.turnId) {
        throw failure("Only the active workflow turn can report its outcome.", "vibe64_assistant_workflow_turn_inactive");
      }
      if (!["continue", "handoff", "wait", "complete"].includes(input.decision) ||
          typeof input.explanation !== "string" || !input.explanation.trim() || input.explanation.length > 2000 || typeof input.progress !== "boolean") {
        throw failure("Report continue, handoff, wait or complete with a concrete explanation and progress boolean.", "vibe64_assistant_workflow_outcome_invalid");
      }
      // A plan change made while the plan is being implemented hands the implementation back once it is saved.
      const resumes = state.stage === "planning" && state.resumeImplementation === true && input.decision === "handoff";
      if (!resumes) refusePlanningOutcome(state, input);
      const pass = state.stage === "pass" ? state.pass : null;
      if (pass && input.decision === "handoff") {
        throw failure("A pass reports continue, wait or complete: it fixes what it finds itself.", "vibe64_assistant_workflow_pass_handoff_refused");
      }
      // A request while the person has the plan paused (planPaused) is its own, whatever its report names: the plan
      // waits for its Continue, so the report neither moves it on nor is refused for leaving it unfinished.
      const involvesPlan = !state.planPaused && (Boolean(pass) || resumes || input.expectedRevision !== undefined || state.planInvolved);
      // Only Senior completes a plan, and in Auto only Senior completes the work
      // at all. A direct chat's Junior or Custom completes only work that changed
      // no files and involves no plan; a plan's pass, a Custom chat's too, completes its own item.
      const senior = assistantWorkflowRole(state) === "senior" || Boolean(pass);
      if (input.decision === "complete" && !senior) {
        if (state.mode === "auto") throw failure("Only Senior can complete the work.", "vibe64_assistant_workflow_completion_senior_only");
        if (involvesPlan) {
          throw failure("Only Senior completes a plan: leave it active and report handoff once its work is finished.", "vibe64_assistant_workflow_plan_handoff_required");
        }
      }
      const plan = await readWorkPlan(context);
      if (involvesPlan && (!plan || input.expectedRevision !== plan.revision ||
          (input.expectedProgressRevision || null) !== plan.progressRevision)) {
        throw failure("Read the complete current Plan and Progress before reporting this outcome.", "vibe64_assistant_workflow_plan_unread");
      }
      // A plan stays in Implementation until every item outside its Passes is built: Auto's
      // implementation reaches Senior's review only then.
      const open = state.mode === "auto" && state.stage === "implementation" && input.decision === "handoff" &&
        involvesPlan && plan.status === "active" ? workPlanStep(plan) : null;
      if (open?.step === "implementation") {
        const message = `The plan stays in Implementation until every item is built: item ${open.item} of ${open.items}, ` +
          `“${open.title}”, is still - [ ]. Implement it in the plan's order and half-tick it, then report handoff; ` +
          "report wait with numbered questions if it needs the person.";
        throw failure(message, "vibe64_assistant_workflow_plan_items_open");
      }
      // A pass is Done once its own Passes item is ticked; the plan stays active for the next one.
      if (pass && input.decision === "complete" &&
          !(plan.status === "active" && workPlanPassItems(plan.text).some((item) => item.text === pass.item && item.checked))) {
        const message = `Full-tick this pass's Passes item (- [x] ${pass.item}) once everything in its scope is fixed and proven, ` +
          "then report complete.";
        throw failure(message, "vibe64_assistant_workflow_pass_unticked");
      }
      // Senior's review is Done once every item outside Passes is ticked, and the Review item when it runs that pass:
      // a plan with passes then moves on to the next, and one without is completed by Senior.
      if (!pass && involvesPlan && input.decision === "complete") refuseUnfinishedReview(state, plan);
      if (involvesPlan && input.decision !== "complete" && plan.status !== "active") {
        throw failure("The involved plan is no longer active.", "vibe64_assistant_workflow_plan_inactive");
      }
      // A turn that built another of the plan's items has made progress: its next steps get a fresh allowance.
      if (involvesPlan && builtItems(plan) > builtItems(state.workPlan)) state.steps = 0;
      state.planInvolved = involvesPlan;
      // A turn that worked a plan the person hadn't approved did so at their word (they asked in chat): it is approved.
      if (involvesPlan && state.stage !== "planning") delete state.planAwaitsApproval;
      state.workPlan = involvesPlan ? plan : null;
      state.outcome = {
        decision: input.decision,
        explanation: input.explanation.trim(),
        progress: input.progress,
        turnId: state.turnId,
        stage: state.stage,
        planRevision: state.workPlan?.revision || null,
        progressRevision: state.workPlan?.progressRevision || null
      };
      await records.save(context, state);
      return { ok: true, outcome: state.outcome };
    });
  }

  /**
   * Finished work is saved when the chat's Automatically save changes is on
   * now; Save itself runs after the lock.
   */
  function saveAfter(context, state) {
    return savesAutomatically(context.session.metadata) ? { context, state, save: true } : null;
  }

  /**
   * What goes on from the plan once a turn has ended, decided as the person's Continue decides it (continuePlanPasses):
   * the plan's next pass is sent as the person the request runs for, and a restart that cut off this turn's scheduling
   * leaves it owed, for the next server's recovery to decide. The plan is read as the turn left it.
   * @returns {Promise<object | null>} the finished work to save once the lock is free
   */
  async function goOnFromPlan(context, state, { recovered, live, ended }) {
    const { finished } = await planPasses.continuePlanPasses(context, state, await readablePlan(context), async () => {
      if (recovered && !live) return continueRecovered(context, state, ended);
      try {
        await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      } catch (error) {
        await settleRefusedStep(context, state, error);
      }
    });
    return finished;
  }

  /** Main chat's owed step, decided again when the planned restart that paused it did not happen. */
  async function decideOwed(sessionId) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      if (admission.isClosing() || routingState.running.has(records.keyFor(sessionId, context))) return;
      const state = await read(context.runtime.store, sessionId);
      if (owesStep(state)) await continueOwed(context, state);
    });
  }

  async function afterTurn(sessionId, payload, routingOptions, options = {}) {
    const { recovered = false } = options;
    const run = payload?.payload?.agentRun;
    if (!run || run.active) return;
    let completed;
    await exclusiveAtTurnEnd(sessionId, routingOptions, async context => {
      const key = records.keyFor(sessionId, context);
      if (admission.isClosing() || routingState.running.has(key)) return;
      const state = await read(context.runtime.store, sessionId);
      // A step another turn came before is decided again now that a turn has ended, whichever turn it was.
      if (owesStep(state)) return continueOwed(context, state);
      // A stopped turn, a plan's pass too, is already paused: it waits for Continue.
      if (!state || state.status !== "working" || state.delivery !== "accepted") return;
      if (!routingState.allowAuto && state.mode === "auto") {
        state.status = "waiting";
        state.error = "Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.";
        await records.save(context, state);
        return;
      }
      if (!state.turnId) {
        // An inspection that fails decides nothing; the request still settles
        // as waiting, never stays working.
        const receipt = await agent.inspectMessageAdmission(sessionId, {
          messageId: activeMessage(state).messageId || state.messageId,
          threadId: state.threadId
        }, context).catch(() => null);
        if (receipt?.admission === "accepted") state.turnId = receiptTurnId(receipt);
      }
      if (!state.turnId) {
        state.status = "waiting";
        state.error = "The AI's turn for this request could not be confirmed. Resume to continue it, or Cancel this request.";
        await records.save(context, state);
        return;
      }
      if (state.turnId !== (run.providerTurnId || run.turnId)) return;
      const live = routingState.liveFollowupRequests.get(key) === state.messageId;
      routingState.liveFollowupRequests.delete(key);
      // The message the ended turn was sent as.
      const ended = activeMessage(state).messageId || state.messageId;
      const planCheckFrom = planCheck.takeStart(key, ended);
      // A turn that handed its request on (a plan change only Senior may make, or an action a turn that may only answer
      // or plan was asked for) makes it that handoff's next turn, unless the person stopped it or the turn did not complete.
      if (await handoffs.continueHandedOn(context, state, run, { recovered, live, ended })) return;
      // A step of a plan this turn ended (it archived the plan, as the person asked, say) ends with it: nothing resumes it.
      if (await planPasses.endedWithPlan(context, state)) return;
      const interruption = await interruptionOf(state, run);
      if (interruption && await afterInterruption(sessionId, context, state, interruption, routingOptions)) return;
      // The plan check's own turn ended: the request settles as the turn before it would have. Any other turn that
      // changed the source but not the plan gets the check first.
      if (await planCheck.afterTurn(context, state, run, recovered && !live ? null : planCheckFrom)) return;
      if (!state.workflow && state.stage !== "planning") {
        // An answer in which Senior reviewed or completed the plan (asked to, say) moves it on too.
        const current = run.state === "completed" && !state.stopped && state.afterPlan ? await readablePlan(context) : null;
        if (planFinishedDuringRequest(state, current)) {
          completed = await goOnFromPlan(context, state, { recovered, live, ended });
          return;
        }
        state.status = run.state === "completed" ? "complete" : "waiting";
        await records.save(context, state);
        return;
      }
      // Questions the composer offers answer controls for wait for the person's
      // answer, whatever outcome was reported, also when the AI added a short
      // message after them. The tail holds every message since the person's latest
      // one, as far as the lookback can read. Their reply is a new request, which
      // goes straight back to a plan's waiting pass; nothing resumes any other.
      // Vibe64's own handoff of a built plan to Senior's review goes ahead: Senior asks what is still open.
      const reviewing = state.outcome?.vibe64 === true && state.outcome.turnId === state.turnId;
      if (!state.stopped && run.state === "completed" && !reviewing && assistantReplyAsksPerson(latestAssistantQuestionsAwaitingUserReply(
        await context.runtime.store.readConversationTail(sessionId, { userLimit: 1 })
      ))) {
        Object.assign(state, { status: "waiting", awaitingAnswer: true, error: "Waiting for your answer. Reply in chat to continue." });
        await records.save(context, state);
        return;
      }
      const outcome = state.outcome;
      const schedule = { recovered, live, ended };
      // A turn that ends without a confirmed outcome (a steer made the one it reported stale, say), completed and not
      // stopped, moves the plan on when the plan shows its step done (planStepDone), as a reported completion would: a
      // plan's pass, or a direct chat's implementation or review of the plan. A direct chat's implementation turn that
      // ends without reporting is otherwise an ordinary reply: nothing is saved.
      const directPlanStep = state.mode !== "auto" && (state.stage === "implementation" || state.stage === "review" && state.planReview);
      if ((directPlanStep || state.stage === "pass") && !state.stopped && run.state === "completed" && outcome?.turnId !== state.turnId) {
        if (planStepDone(state, state.afterPlan || state.stage === "pass" ? await readablePlan(context) : null)) {
          completed = await goOnFromPlan(context, state, schedule);
          return;
        }
        if (directPlanStep) {
          state.status = "complete";
          await records.save(context, state);
          return;
        }
      }
      const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
      if (state.stopped || run.state !== "completed" || !outcome || outcome.turnId !== state.turnId ||
          (plan?.revision || null) !== outcome.planRevision || (plan?.progressRevision || null) !== outcome.progressRevision) {
        state.status = "waiting";
        state.error = state.stopped ? "Paused at your request." : run.state !== "completed" ? `The ${state.stage} turn ${run.state || "stopped"}. Resume when ready.`
          : "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it.";
        if (state.workflow && !state.stopped) await records.prepareFollowup(context, state, state.stage);
        await records.save(context, state);
        return;
      }
      if (outcome.decision === "complete") {
        const steered = (state.steering || []).map(({ messageId }) => messageId);
        const entries = await context.runtime.store.readConversationTail(sessionId, { userLimit: 2 + steered.length });
        // The turn's span: its own entry, then each later one that a steer of it or no user message starts, up to any other message.
        const own = entries.findIndex(turn => turn.user?.messageId === (activeMessage(state).messageId || state.messageId));
        const other = entries.findIndex((turn, index) => index > own && turn.user && !steered.includes(turn.user.messageId));
        const hasFinal = own >= 0 && entries.slice(own, other < 0 ? undefined : other).some(turn => turn.assistant?.text?.trim());
        if (!hasFinal) {
          state.status = "waiting";
          state.error = "The work finished, but its final explanation was not confirmed. Check delivery before completing recovery.";
          await records.save(context, state);
          return;
        }
      }
      // A Done pass, or a plan this request reviewed or completed, moves the plan on: its next
      // pass starts, or, after the last, the plan is completed, archived and the work saved.
      const current = ["complete", "handoff"].includes(outcome.decision) && state.afterPlan ? plan || await readablePlan(context) : null;
      if (state.stage === "pass" && outcome.decision === "complete" || planFinishedDuringRequest(state, current)) {
        completed = await goOnFromPlan(context, state, schedule);
        return;
      }
      if (outcome.decision === "complete") {
        // A plan completed where no pass runs after it (during a goal) is archived at once, and the request ends with it.
        if (plan?.status === "completed") {
          if (!await planPasses.archiveCompletedPlan(context, state, plan)) return;
          endWithPlan(state);
        }
        state.status = "complete";
        await records.save(context, state);
        // A finished review is saved last; an answer or work that changed no files is not.
        if (state.stage === "review") completed = await saveAfter(context, state);
        return;
      }
      if (outcome.decision === "wait") {
        state.status = "waiting";
        state.error = outcome.explanation;
        await records.prepareFollowup(context, state, state.stage);
        // A pass that needs the person waits for their reply, which goes straight back to it.
        if (state.stage === "pass") {
          Object.assign(state, { awaitingAnswer: true, error: "Waiting for your answer. Reply in chat to continue." });
          await records.save(context, state);
          return;
        }
        await records.save(context, state);
        await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
        return;
      }
      state.stalledTurns = outcome.progress ? 0 : (state.stalledTurns || 0) + 1;
      if (state.stalledTurns >= 2 || state.steps >= MAX_WORKFLOW_STEPS) {
        state.status = "waiting";
        state.error = state.stalledTurns >= 2
          ? "Two turns reported no progress. Inspect the blocker before resuming."
          : "Eight automatic workflow steps completed. Inspect progress before resuming.";
        await records.prepareFollowup(context, state, state.stage);
        await records.save(context, state);
        return;
      }
      let nextStage = state.stage;
      if (outcome.decision === "handoff" && state.stage === "planning") {
        // Senior saved a change to the plan being implemented: the implementation goes on, Junior's in Auto.
        nextStage = "implementation";
        Object.assign(state, { resolvedMode: "junior", reason: "implementation", workflow: true, review: true, planInvolved: true });
      } else if (outcome.decision === "handoff") {
        // Rework returns to implementation: Junior's in Auto, the same agent's otherwise.
        const auto = state.mode === "auto";
        const returning = state.stage === "review" && (!auto || assistantWorkflowRole(state) === "senior");
        nextStage = returning ? "implementation" : "review";
        if (returning && auto) state.resolvedMode = "junior";
        // Finished implementation ends the work, saved when Automatically save
        // changes is on; only an involved plan Auto's Junior cannot complete, or a
        // built one Vibe64 hands on itself (reviewBuiltPlan), gets Senior's turn to
        // check and complete it.
        if (state.stage === "implementation" && !((assistantPlanCompletionFollows(state) || outcome.vibe64) && plan?.status === "active")) {
          state.status = "complete";
          await records.save(context, state);
          await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
          completed = saveAfter(context, state);
          return;
        }
      }
      state.steps = (state.steps || 0) + 1;
      await records.prepareFollowup(context, state, nextStage);
      if (nextStage === "implementation") delete state.resumeImplementation;
      state.status = "working";
      await records.save(context, state);
      await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
      // A restart cut off this turn's scheduling: the next server's recovery decides the step as an owed one.
      if (recovered && !live) return continueRecovered(context, state, ended);
      try {
        await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      } catch (error) {
        await settleRefusedStep(context, state, error);
      }
    });
    // After the lock: finished work's automatic save runs last, once the turn has ended, and a finished plan asks about
    // the whole-project checks.
    await planPasses.saveFinished(sessionId, completed);
  }

  async function reconcile(sessionId, options) {
    let outcome;
    await exclusive(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || routingState.running.has(records.keyFor(sessionId, context))) return;
      // An earlier server still running (a brief overlap at restart) owns what it sent; recovery tries again later.
      if (await serverRun.isRunning(state.serverRunId || "")) return;
      if (state.helper) {
        try {
          await records.cleanupHelper(context, state);
          state.helper = null;
        } catch (error) {
          state.status = "waiting";
          state.error = error.message;
          await records.save(context, state);
          return;
        }
        await records.save(context, state);
      }
      if (["sending", "uncertain"].includes(state.delivery) && state.attemptedMessageId &&
          await context.runtime.store.conversationMessageIdExists(sessionId, state.attemptedMessageId)) {
        state.delivery = "accepted";
        state.status = state.stopped ? "waiting" : "working";
        if (!state.stopped) delete state.error;
        await records.save(context, state);
      }
      // A request left preparing or sending ended with the run that sent it, or (in this run) with an error.
      const leftSending = ["routing", "sending"].includes(state.delivery);
      if (leftSending) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        state.status = "waiting";
        state.error = state.attemptedMessageId
          ? "Delivery was interrupted. Check its original receipt before continuing."
          : "Preparation was interrupted. Resume when ready.";
        await records.save(context, state);
      }
      const savedToSend = state.status === "working" && state.delivery === "pending" && state.followup && !state.attemptedMessageId;
      if ((leftSending || savedToSend) && !state.stopped && (state.serverRunId || "") !== serverRun.id &&
          await resumeUnsent(sessionId, context, state)) {
        return;
      }
      if (state.status === "waiting" && state.resumeAt && state.followup && !state.stopped) {
        // A resume waiting out its backoff, which an earlier run (or this one) scheduled: it is resumed at its time.
        scheduleResume(sessionId, state, options);
        return;
      }
      // An owed step an earlier server left is decided at recovery; within one run only a turn's end decides it.
      if (owesStep(state) && (state.serverRunId || "") !== serverRun.id) return continueOwed(context, state);
      if (state.status === "working" && state.delivery === "accepted") {
        const run = state.turnId && context.session.agentRuns?.find(row => (row.providerTurnId || row.turnId) === state.turnId);
        if (run && !["starting", "active", "finalizing"].includes(run.state)) {
          outcome = run;
          return;
        }
        // Accepted work runs only inside its native turn. A restart or lost
        // process can leave no turn (or no turn ID) to report its end, so
        // the native turn itself decides: when none is running, it ended.
        const native = await agent.sessionState(sessionId, context).catch(() => null);
        const turn = native?.turn;
        if (!native || native.ok === false || turn?.active === true) return;
        if (state.turnId && turn?.id === state.turnId) {
          outcome = { active: false, state: turn.runState || turn.state || turn.status, providerTurnId: turn.id };
        } else if (state.turnId && (state.serverRunId || "") !== serverRun.id) {
          // A turn an earlier run sent that nothing runs now ended with that run, without reporting its end.
          outcome = { active: false, state: "interrupted", providerTurnId: state.turnId };
        } else {
          state.status = "waiting";
          state.error = "The assistant stopped before this request finished. Send it again if it is unfinished.";
          await records.save(context, state);
        }
      }
    });
    if (outcome) await afterTurn(sessionId, { payload: { agentRun: outcome } }, options, { recovered: true });
  }

  return Object.freeze({
    recordOutcome,
    handPlanToSenior: handoffs.handPlanToSenior,
    handActionOn: handoffs.handActionOn,
    afterTurn,
    decideOwed,
    reconcile,
    stopUnrecovered,
    resumeAfterPlannedRestart: interruptions.resumeAfterPlannedRestart,
    continueAfterAccountSet: interruptions.continueAfterAccountSet
  });
}

export {
  createAssistantRoutingOutcomes
};
