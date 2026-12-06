import { readPlanVerification, readWorkPlan } from "./assistantWorkPlan.js";
import {
  workPlanAwaitsApproval, workPlanPausedAt, workPlanPausedStep, workPlanStep, workPlanWork
} from "../shared/assistantWorkPlan.js";
import { listSessionPasses, passesRunRequest } from "./planPasses.js";
import { sameVibe64AssistantSelection, vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import {
  assistantRoutingRequestCanBeReplaced,
  assistantRoutingRequestIsUnresolved,
  assistantRoutingFromMetadata,
  assistantGoalIsActive,
  assistantRunsPlanReview
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantExplicitTask, assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  STATE_KEY,
  failure,
  joinSteering,
  passesOwedStep,
  read,
  readCancelled
} from "./assistantRoutingRequests.js";
import { continuable, createAssistantRoutingContinue } from "./assistantRoutingContinue.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {ReturnType<typeof import("./assistantRoutingCancellation.js").createAssistantRoutingCancellation>} AssistantRoutingCancellation */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * The pass a message starts, as a refusal names it: its Genesis title, and its purpose as the
 * suffix of the refusal's codes. A task Genesis does not list as a pass, or as its Master pass,
 * for the session's source is refused before it is sent, and so is a run sent by name (genesisTask,
 * as Run in Passes sends it) of a pass the Genesis serving the project cannot run, with Genesis's
 * reason.
 * @param {{ genesisTask?: string }} input
 * @param {string} task
 * @param {object} context
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @returns {Promise<{ name: string, code: string } | null>}
 */
async function explicitPass(input, task, context, listPasses) {
  if (!task) return null;
  const { passes, master } = await listSessionPasses(listPasses, context.session);
  const pass = [...passes, master].find((entry) => entry?.id === task);
  if (!pass) {
    throw Object.assign(
      failure("That pass is not available in this project. Open Passes to choose one.", "vibe64_assistant_routing_pass_unknown"),
      { delivery: "not-sent" }
    );
  }
  if (input.genesisTask && pass.unavailable) {
    throw Object.assign(failure(pass.unavailable, "vibe64_assistant_routing_pass_unavailable"), { delivery: "not-sent" });
  }
  return { name: pass.title, code: assistantTaskPurpose(task) };
}

// How long a message sent while a stopped turn is still ending waits for it to end, and how often it looks.
const STOPPED_TURN_WAIT_MS = 10_000;
const STOPPED_TURN_POLL_MS = 100;

/** Whether the person stopped the saved request after its turn was accepted. */
const isStoppedRequest = request => request?.stopped === true && request.delivery === "accepted" && Boolean(request.turnId);

/**
 * Whether the person's new message answers the plan's Review and Deslop, which asked them a question or reported wait:
 * it takes their next message straight back, on Senior, never through Router, which would class an answer to the
 * review as planning.
 * @param {object | null} state the saved routing request
 * @param {{ messageId: string }} input the new message
 */
function waitingForReply(state, input) {
  if (!state || state.messageId === input.messageId || state.status !== "waiting" || state.stopped) return false;
  return assistantRunsPlanReview(state) && state.planInvolved === true &&
    // A question waits on the turn's delivery; a reported wait holds its next review turn, prepared and unsent.
    ["accepted", "pending"].includes(state.delivery) && (state.awaitingAnswer === true || state.outcome?.decision === "wait");
}

/**
 * What the request a new message replaces holds of the plan, read before it is marked stopped there: the step the person
 * paused (keptPlanPause), and whether the plan waits for their approval (keptApproval).
 * @param {object | null} state the saved request
 * @param {{ messageId: string }} input the new message
 */
const heldBefore = (state, input) => state?.messageId !== input.messageId
  ? { pausedBefore: workPlanPausedStep(state), approvalBefore: workPlanAwaitsApproval(state) } : {};

/**
 * The implementation the plan's Continue goes on with while the person has it paused (the saved request holds it paused,
 * workPlanPausedStep: they stopped an item of the plan they approved, then sent a message, say): its items not built
 * yet, every ready one together, as Implement plan starts them, on Auto's Junior or the chat's own agent; not in a Custom chat, whose one
 * model only reads a plan. Null otherwise: the plan's Continue waits while an item is still open, and never starts a
 * plan the person hasn't approved, which nothing pauses (workPlanAwaitsApproval).
 * @param {boolean} planContinue whether the message is the plan's Continue
 * @param {ReturnType<typeof workPlanPausedStep>} paused the step the saved request holds paused
 * @param {string} mode the chat's mode
 * @param {object} context the routing context
 */
async function pausedImplementation(planContinue, paused, mode, context) {
  if (!planContinue || paused?.stage !== "implementation" || ["custom", "fix"].includes(mode)) return null;
  const plan = await readWorkPlan(context);
  const step = plan?.status === "active" ? workPlanStep(plan) : null;
  return step?.step === "implementation" ? step : null;
}

/**
 * What the request the plan's Continue sends at a paused implementation (pausedImplementation) asks: the plan's own
 * implementation, at its revision in Auto as Implement plan sends it, while the chat shows the person's Continue.
 * @param {import("./types.js").WorkPlanStep} step the plan's implementation: its progress and the items it is on
 * @param {string} mode the chat's mode
 * @param {{ revision: string }} plan the current plan
 */
function implementationContinued(step, mode, plan) {
  return {
    message: `Continue implementing the plan (${workPlanWork(step)}): read Plan and Progress again and work its remaining ` +
      `items. ${PLAN_ITEMS_TOGETHER} Preserve completed work and do not reduce scope.`,
    displayMessage: "Continue implementing the plan.",
    ...(mode === "auto" ? { planRevision: plan.revision } : {})
  };
}

/**
 * The plan the person hasn't approved (workPlanAwaitsApproval) that a new message's request keeps waiting for their
 * approval, with its current revision for Implement plan, unless the message is Implement plan itself (a planRevision)
 * or the plan is no longer active.
 * @param {boolean} awaited whether the request the message replaces held the plan unapproved
 * @param {boolean} approves whether the message is Implement plan
 * @param {{ status: string, revision: string } | null} plan the current plan
 */
function keptApproval(awaited, approves, plan) {
  return awaited && !approves && plan?.status === "active" ? { planAwaitsApproval: { revision: plan.revision } } : {};
}

/**
 * The plan step the person stopped (workPlanPausedStep) that a new message's request keeps paused, unless the message
 * is their own action on the plan (its Continue, Implement plan or the finished plan's checks): only that starts it
 * again. A plan no longer at that step (archived, completed, its items reopened) is paused no more. It is
 * read from the request the message replaces before that request is marked stopped there: replacing a waiting step is
 * not the person's Stop, and keeps whatever continuation the step has.
 * @param {object} context the routing context
 * @param {ReturnType<typeof workPlanPausedStep>} paused the step the replaced request held paused
 * @param {boolean} ownAction whether the message is the person's own action on the plan
 */
async function keptPlanPause(context, paused, ownAction) {
  if (!paused || ownAction) return null;
  const plan = await readWorkPlan(context).catch(() => null);
  return plan?.status === "active" && workPlanPausedAt(workPlanStep(plan), paused) ? paused : null;
}

/**
 * Whether the running native turn is the one the person stopped: the saved request was stopped after its turn was
 * accepted, and the turn running is that turn (or reports no id of its own).
 */
function isStoppedTurn(request, native) {
  return Boolean(native?.turn?.active) && isStoppedRequest(request) && (!native.turn.id || native.turn.id === request.turnId);
}

/**
 * Stop ends the turn: the next message is a new request, which Router routes afresh. Sent while the stopped turn is
 * still ending, it waits for that turn to end rather than join it, and is refused, unsent, if it outlasts the wait.
 * @param {SessionAgentManager} agent
 */
async function afterStoppedTurn(agent, sessionId, context, state, native) {
  const deadline = Date.now() + STOPPED_TURN_WAIT_MS;
  let current = native;
  while (isStoppedTurn(state, current)) {
    if (Date.now() >= deadline) {
      throw Object.assign(failure(
        "The turn you stopped is still ending. Send your message again once it has stopped.",
        "vibe64_assistant_routing_stopped_turn_ending"
      ), { delivery: "not-sent" });
    }
    await new Promise(resolve => setTimeout(resolve, STOPPED_TURN_POLL_MS));
    current = await agent.sessionState(sessionId, context);
  }
  return current;
}

/**
 * Sending: a message's admission into a new or resumed request, its routing and delivery, and the
 * shutdown that closes the requests still being prepared.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingCancellation} dependencies.cancellation
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open
 * @param {(sessionId: string, input: object, context: object) => Promise<object>} dependencies.dispatch
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {import("./types.js").WritesWhileAssistantWorks} dependencies.writesWhileAssistantWorks
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses
 * @param {(timing: object) => void} dependencies.onTiming
 * @param {{ begin: Function, run: Function }} dependencies.planVerifier the plan's one Verification (outcomes'
 *   beginPlanVerification and runPlanVerification), which the plan's Continue at a built plan runs first when it never ran
 */
function createAssistantRoutingAdmission({
  routingState,
  records,
  decisions,
  delivery,
  cancellation,
  agent,
  exclusive,
  open,
  dispatch,
  interrupt,
  writesWhileAssistantWorks,
  listPasses,
  onTiming,
  logger,
  planVerifier
}) {
  let closing = false;
  const { continueRequest } = createAssistantRoutingContinue({ records, decisions, delivery });

  /**
   * A steer joins the running turn, so while a Save or Update holds the agent-write lock it goes straight to that turn
   * instead of waiting for the lock, with the locked path's own checks: none while routing closes, and a message being
   * cancelled is not sent, or its turn is stopped once sent. Its entry in a workflow's steering list joins the
   * request's latest record unless the request was stopped or replaced. Null leaves every other case (no running
   * turn, a cancelled or repeated message) to the ordinary admission.
   */
  async function steerWithoutLock(sessionId, input, options) {
    const notSent = (message, code) => Object.assign(failure(message, code), { delivery: "not-sent" });
    if (closing) throw notSent("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
    const context = await open(sessionId, options);
    const store = context.runtime.store;
    if ((await readCancelled(store, sessionId)).some(entry => entry.messageId === input.messageId) ||
        await store.conversationMessageIdExists(sessionId, input.messageId)) return null;
    const native = await agent.sessionState(sessionId, context);
    if (!native?.turn?.active) return null;
    if (records.isCancelling(sessionId, context, input.messageId)) {
      throw notSent("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
    }
    const steered = await read(store, sessionId);
    // A turn the person stopped takes no steering; the ordinary admission routes the message once it ends.
    if (isStoppedTurn(steered, native)) return null;
    const result = await dispatch(sessionId, input, context);
    if (result?.delivered === true && records.isCancelling(sessionId, context, input.messageId)) {
      await interrupt(sessionId, context).catch((error) => logInterruptFailure(sessionId, error));
    }
    let persisted = null;
    if (result?.delivered === true && steered?.workflow === true) {
      await store.mutateSession(sessionId, async () => {
        const latest = await read(store, sessionId);
        if (!latest || latest.stopped || latest.messageId !== steered.messageId ||
            latest.steering.some(({ messageId }) => messageId === input.messageId)) return;
        joinSteering(latest, input, native.turn.id, result);
        await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(latest));
        persisted = latest;
      });
    }
    if (persisted) await records.announce(context, persisted);
    return result;
  }

  function logInterruptFailure(sessionId, error) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.interrupt_failed",
      sessionId: sessionId,
      code: error?.code,
      error: error?.message
    }, "Stopping a cancelled message's turn failed; the cancel stays recorded.");
  }

  async function send(sessionId, input, options) {
    const owned = Boolean(input?.messageId) && !routingState.timings.has(input.messageId);
    if (owned) routingState.timings.set(input.messageId, { started: performance.now(), stages: {} });
    try {
      return await route(sessionId, input, options);
    } finally {
      const timing = owned && routingState.timings.get(input.messageId);
      if (timing) {
        routingState.timings.delete(input.messageId);
        onTiming({
          sessionId,
          messageId: input.messageId,
          stages: timing.stages,
          elapsedMs: Math.round(performance.now() - timing.started)
        });
      }
    }
  }


  async function route(sessionId, input, options) {
    if (options.purpose && options.purpose !== "junior") throw new TypeError("Generated main-chat work must declare Junior.");
    // Each pass, Deslop and the UI pass among them, runs in its own Senior turn.
    const explicitTask = options.purpose ? "" : assistantExplicitTask(input);
    let explicit = null;
    let context;
    let state;
    let direct;
    // Auto was implementing a plan, waiting (for an answer, say) rather than stopped: a plan change this
    // message asks for lets that implementation go on once Senior has saved it.
    let implementing = false;
    const task = { cancelled: false, finished: Promise.withResolvers() };
    let key;
    // A new message refused here, including while the lock is busy, has not
    // reached the AI. Saying so lets the chat show it as not sent, with Edit and
    // Cancel, instead of an unconfirmed receipt that no delivery check can settle.
    // A retry of an existing request keeps that request's own delivery state, and the person's No to the whole-project
    // checks is no message at all.
    let refusedBeforeAdmission = !input.reviewAction;
    if (input.submissionKind === "steer" && !explicitTask) {
      const steered = await writesWhileAssistantWorks.withoutLock(sessionId, () => steerWithoutLock(sessionId, input, options));
      if (steered) return steered;
    }
    await exclusive(sessionId, options, async (current) => {
      records.mark(input.messageId, "lock-acquired");
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      context = current;
      key = records.keyFor(sessionId, context);
      // Finish earlier cancels' cleanup first; it never blocks this admission.
      await cancellation.settle(sessionId, context).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.assistant_routing",
        event: "vibe64.assistant_routing.settle_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "Earlier cancels' cleanup failed; this message is still admitted."));
      if ((await readCancelled(context.runtime.store, sessionId)).some(entry => entry.messageId === input.messageId)) {
        throw Object.assign(
          failure("This message was cancelled. Send it again as a new message.", "vibe64_assistant_message_cancelled"),
          { delivery: "not-sent" }
        );
      }
      const preferences = assistantRoutingFromMetadata(context.session.metadata) ||
        (options.purpose || explicitTask ? { mode: options.purpose || "senior" } : null);
      if (!routingState.allowAuto && preferences?.mode === "auto") {
        throw failure("Auto is available in Main chat only. Choose Senior or Junior.", "vibe64_assistant_routing_auto_main_chat_only");
      }
      // The plan's Continue from the next step above the message box, the plan's one action there.
      if (input.passAction !== undefined && input.passAction !== "continue") {
        throw Object.assign(failure("Choose Continue above the message box.", "vibe64_assistant_routing_pass_action_invalid"), { delivery: "not-sent" });
      }
      const planContinue = input.passAction === "continue";
      // Passes ticked together in Passes run as one Senior request of their own, never joining a plan.
      const passesRun = input.passes !== undefined ? passesRunRequest(input, await listSessionPasses(listPasses, context.session)) : "";
      explicit = passesRun ? { name: "The passes", code: "pass" } : await explicitPass(input, explicitTask, context, listPasses);
      if (input.reviewAction === "retry") {
        if (routingState.running.has(key)) throw failure("Wait for request preparation to finish, or stop it.", "vibe64_assistant_routing_preparation_running");
        state = await read(context.runtime.store, sessionId);
        if (!routingState.allowAuto && state?.mode === "auto") {
          throw failure("Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.", "vibe64_assistant_routing_auto_retry_unavailable");
        }
        if (state?.messageId !== input.messageId || !continuable(state)) {
          throw failure("There is no pending workflow to resume.", "vibe64_assistant_routing_nothing_to_resume");
        }
        if (state.awaitingAnswer) throw failure("Answer the question in chat. Your reply starts the next step.", "vibe64_assistant_routing_answer_required");
        direct = await continueRequest(sessionId, context, state);
        return;
      }
      if (!preferences) {
        direct = true;
        return;
      }
      const store = context.runtime.store;
      state = await read(store, sessionId);
      if (state?.messageId === input.messageId) refusedBeforeAdmission = false;
      const { pausedBefore = null, approvalBefore = false } = heldBefore(state, input);
      const waitingReview = waitingForReply(state, input);
      const duplicate = await store.conversationMessageIdExists(sessionId, input.messageId);
      records.mark(input.messageId, "duplicate-checked");
      if (duplicate) {
        if (state?.messageId === input.messageId && ["uncertain", "sending"].includes(state.delivery)) {
          state.status = "working";
          state.delivery = "accepted";
          delete state.error;
          await records.save(context, state);
        }
        direct = { ok: true, delivered: true, duplicate: true, messageId: input.messageId };
        return;
      }
      if (state?.messageId === input.messageId &&
          (state.delivery === "uncertain" || state.delivery === "sending" && state.attemptedMessageId === input.messageId)) {
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        try {
          direct = await delivery.deliver(sessionId, context, state);
        } catch (error) {
          state.error = error.message;
          await records.save(context, state);
          throw error;
        }
        return;
      }
      let native = await agent.sessionState(sessionId, context);
      records.mark(input.messageId, "native-state");
      // Stop ends the turn: the next message is a new request, also when the composer sent it as a steer of the
      // stopped turn, which it never joins.
      const afterStop = isStoppedRequest(state) && (!native?.turn?.active || isStoppedTurn(state, native));
      if (isStoppedTurn(state, native)) native = await afterStoppedTurn(agent, sessionId, context, state, native);
      // Steering keeps the running model and its instructions. It never goes
      // through the classifier, including while a review turn is running.
      if (native?.turn?.active) {
        if (explicit) {
          throw failure(
            `${explicit.name} uses the Senior model in its own turn. Finish or stop the current turn, then send ${explicit.name} again.`,
            `vibe64_assistant_routing_${explicit.code}_turn_active`
          );
        }
        if (input.submissionKind === "send") throw failure("The assistant started another turn. Review it before sending.", "vibe64_assistant_routing_turn_started");
        // A steered message joins the running turn on that turn's mode and model,
        // even after the saved Chat mode (or Custom model) changed.
        if (state?.workflow === true) Object.assign(task, { steeringRequestId: state.messageId, steeredTurnId: native.turn.id });
        direct = true;
        return;
      }
      if (input.submissionKind === "steer" && !afterStop) {
        const completed = ["complete", "completed"].includes(native?.turn?.runState || native?.turn?.state || native?.turn?.status);
        throw Object.assign(failure(
          "That turn has finished. Send this as a new request.",
          completed ? "conversation_steer_turn_finished" : "conversation_not_steerable"
        ), { delivery: "not-sent" });
      }
      // Another session's message never replaces a step a planned restart owes: it runs as its own turn.
      if (passesOwedStep(state, input)) {
        direct = true;
        return;
      }
      if (routingState.running.has(key)) {
        throw failure("This conversation is preparing a request. Cancel it or wait before sending another.", "vibe64_assistant_routing_request_preparing");
      }
      // The plan's Continue while its Review and Deslop waits for Continue continues that request, as its own Continue
      // does. Replacing it would save it stopped and leave its step behind.
      if (planContinue && continuable(state) && !state.awaitingAnswer && !state.helper && assistantRunsPlanReview(state)) {
        direct = await continueRequest(sessionId, context, state);
        return;
      }
      implementing = state?.messageId !== input.messageId && state?.mode === "auto" && state.stage === "implementation" &&
        state.planInvolved === true && state.status === "waiting" && !state.stopped;
      if (state?.messageId !== input.messageId && assistantRoutingRequestCanBeReplaced(state)) {
        state.stopped = true;
        state.review = false;
        state.status = "waiting";
        delete state.error;
        await records.save(context, state);
      }
      if (state?.messageId !== input.messageId &&
          assistantRoutingRequestIsUnresolved(state, vibe64AssistantSelectionFromMetadata(context.session.metadata))) {
        throw failure("Resolve or cancel the pending request before sending another.", "vibe64_assistant_routing_request_unresolved");
      }
      if (state?.helper && state.messageId !== input.messageId) {
        throw failure("Retry cleanup of the previous routing helper before sending another request.", "vibe64_assistant_routing_helper_cleanup_required");
      }
      // A direct chat waits only once its agent has reported, while its next step is prepared.
      if (state?.messageId !== input.messageId && state?.status === "working" && state.delivery === "accepted" && state.workflow === true &&
          (state.mode === "auto" || state.outcome)) {
        const next = state.mode === "auto" ? "Senior review" : "next step";
        throw failure(`The coding turn is preparing its ${next}. Wait for it to finish before sending another request.`, "vibe64_assistant_routing_review_preparing");
      }
      if (state?.messageId === input.messageId) {
        if (!routingState.allowAuto && state.mode === "auto") {
          throw failure("Auto is available in Main chat only. Cancel this request and send a new one to Senior or Junior.", "vibe64_assistant_routing_auto_resend_unavailable");
        }
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        if (state.stopped) throw failure("This request was cancelled. Send your draft as a new request.", "vibe64_assistant_routing_request_stopped");
        await decisions.admitMigratedRequest(context, state);
        if (!state.attemptedMessageId) {
          state.status = "working";
          state.delivery = state.resolvedMode ? "sending" : "routing";
          delete state.error;
          await records.save(context, state);
        }
      } else {
        const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
        const { goal, pinned: savedGoal } = await records.currentGoal(sessionId, context);
        records.mark(input.messageId, "goal-read");
        if (explicit && assistantGoalIsActive(goal)) {
          throw failure(
            `${explicit.name} can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send ${explicit.name} again.`,
            `vibe64_assistant_goal_${explicit.code}_blocked`
          );
        }
        if (!options.purpose && preferences.mode === "auto" && assistantGoalIsActive(goal) && !savedGoal) {
          throw failure("Choose Senior or Junior before working on a goal.", "vibe64_assistant_goal_auto_unsupported");
        }
        const saved = await records.readRoutingSettings();
        const pinnedGoal = assistantGoalIsActive(goal) && savedGoal;
        if (options.purpose && assistantGoalIsActive(goal) && pinnedGoal?.mode !== options.purpose) {
          throw failure("Finish or cancel the current goal before starting this Junior task.", "vibe64_assistant_goal_junior_task_blocked");
        }
        const mode = pinnedGoal?.mode || options.purpose || preferences.mode;
        const hasPlanRevision = Boolean(input.planRevision);
        // Main chat's own requests may report their plan finished, which starts its Review and Deslop; an explicit
        // task, generated work, a goal, temporary chats and lessons never do. Deslop must never rewrite a learner's
        // code, and a lesson teaches Save.
        const finishes = routingState.allowAuto && !context.runtime?.learningScope && mode !== "fix" && !explicitTask &&
          !passesRun && !options.purpose && !assistantGoalIsActive(goal);
        // The plan's Continue at a finished plan (every item built) starts its Review and Deslop on Senior, as Vibe64 does
        // when a turn reports the plan finished; at a paused implementation it goes on with the plan's next item.
        const implementStart = finishes && await pausedImplementation(planContinue, pausedBefore, mode, context);
        let reviewStart = false;
        if (finishes && planContinue && !implementStart) {
          const current = await readWorkPlan(context);
          reviewStart = current?.status === "active" && workPlanStep(current)?.step === "review";
          if (!reviewStart) {
            const refusal = failure("The plan's Review and Deslop starts once every item is built.", "vibe64_assistant_routing_plan_not_finished");
            throw Object.assign(refusal, { delivery: "not-sent" });
          }
        }
        const planPaused = await keptPlanPause(context, pausedBefore, Boolean(planContinue || hasPlanRevision));
        // The plan as this request found it. Auto works from its plan; a direct
        // chat only notes it, and an unreadable one is none there.
        const plan = mode === "auto" ? await readWorkPlan(context)
          : finishes ? await readWorkPlan(context).catch(() => null) : null;
        if (hasPlanRevision && mode !== "auto") throw failure("Choose Auto to implement its plan. Direct roles work from your message.", "vibe64_assistant_routing_plan_requires_auto");
        if (hasPlanRevision && (!plan || plan.status !== "active" || plan.revision !== input.planRevision)) {
          throw failure("The active plan changed. Read the current plan before sending your request.", "vibe64_assistant_routing_plan_changed");
        }
        // The plan's Review and Deslop that this message starts: the reply to the one that waited for the person, with
        // the reply, or the plan's Continue (reviewStart), on Senior.
        const reviewReply = waitingReview && finishes && !hasPlanRevision && plan?.status === "active";
        const reviewing = reviewReply || reviewStart && plan?.status === "active";
        // The plan's Continue at a built plan whose one Verification never ran (its implementing turn ended without
        // reporting the plan finished, say) runs it first: the Review and Deslop follows it.
        const verifiesFirst = reviewStart && !reviewReply && plan?.status === "active" &&
          !["passed", "reported"].includes((await readPlanVerification(context))?.status);
        let resolvedMode = mode;
        if (explicitTask || passesRun || reviewing) resolvedMode = ["custom", "fix"].includes(mode) ? mode : "senior";
        else if (mode === "auto") resolvedMode = "";
        const review = mode === "auto" && finishes;
        // A Senior, Junior or Custom chat's request is its agent's work from the
        // start; Auto's becomes a workflow when Router classifies it.
        const directWork = finishes && mode !== "auto";
        state = {
          messageId: input.messageId,
          input: {
            ...Object.fromEntries(Object.entries(input).filter(([name]) => [
              "message", "displayMessage", "attachmentIds", "displayAttachments", "genesisTask",
              "originId", "presentation", "promptLabel", "outputSchema", "planRevision"
            ].includes(name))),
            ...(input.turnMetadata?.projectMessage || input.turnMetadata?.source || input.turnMetadata?.sender ? {
              turnMetadata: Object.fromEntries(
                ["projectMessage", "source", "sender", "orchestrator"].filter(name => input.turnMetadata[name])
                  .map(name => [name, input.turnMetadata[name]])
              )
            } : {})
          },
          mode,
          resolvedMode,
          ...(explicitTask ? { task: explicitTask } : {}),
          ...(reviewReply ? { reviewReply: true } : {}),
          // The plan's Review and Deslop, in a Junior chat too.
          ...(reviewing ? { planReview: true } : {}),
          ...(planPaused ? { planPaused } : {}),
          reason: explicitTask || passesRun || reviewing ? "review" : "",
          reviewsPlan: finishes,
          workPlan: mode === "auto" || reviewing || implementStart ? plan : null,
          schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA,
          observedSelection: selection,
          configuration: pinnedGoal?.configuration || { revision: saved.revision, owner: saved.owner, nonOwner: saved.nonOwner },
          override: pinnedGoal ? pinnedGoal.override || (!pinnedGoal.configuration ? {
            role: mode,
            selection: pinnedGoal.selection
          } : undefined)
            : !options.purpose && preferences.override ? { role: mode, selection: preferences.override } : undefined,
          settingsRevision: pinnedGoal?.settingsRevision ?? saved.revision,
          status: "working",
          delivery: resolvedMode ? "sending" : "routing",
          createdAt: new Date().toISOString(),
          review,
          workflow: directWork || reviewing,
          stage: reviewing ? "review" : directWork ? "implementation" : null,
          steps: 0,
          stalledTurns: 0,
          steering: [],
          planInvolved: hasPlanRevision || reviewing || Boolean(implementStart),
          ...(verifiesFirst ? { planVerification: { status: "pending" } } : {}),
          ...keptApproval(approvalBefore, hasPlanRevision, plan),
          submittedBy: context.vibe64User ? Object.fromEntries(["username", "id", "role", "email", "preferredName"]
            .filter((name) => context.vibe64User[name] !== undefined)
            .map((name) => [name, context.vibe64User[name]])) : null
        };
        if (implementStart) Object.assign(state.input, implementationContinued(implementStart, mode, plan));
        // Ticked passes run as Genesis's requests for each, while the chat shows the person's own words.
        if (passesRun) Object.assign(state.input, { message: passesRun, displayMessage: input.displayMessage || input.message });
        state.decision = await decisions.resolve(context, state);
        // The tool at admission; main chat's is the owner's Senior and Junior tool.
        state.workflowEngineId = pinnedGoal?.workflowEngineId || state.decision.engineId;
        records.mark(input.messageId, "resolved");
        if (assistantGoalIsActive(goal) &&
            !pinnedGoal &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, selection)) {
          throw failure("Finish or cancel the current goal before changing its AI.", "vibe64_assistant_goal_ai_change_blocked");
        }
        // A goal pins its model, not a login that may have been replaced. This
        // new request captures current access; validateDecision still fences delivery.
        if (pinnedGoal?.selection &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, pinnedGoal.selection)) {
          throw failure("The goal's pinned AI is no longer available. Choose its destination before resuming.", "vibe64_assistant_goal_pinned_ai_unavailable");
        }
        state.assignments = Object.fromEntries(
          Object.entries(decisions.destinations(state.decision)).map(([role, destination]) => [role, destination.effectiveSelection])
        );
        await records.save(context, state);
        records.mark(input.messageId, "route-saved");
      }
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      task.close = async () => {
        // The server's stop is not the person's Stop. A message already in its delivery may have reached the AI, so
        // its request stays as the delivery leaves it, and the next server's recovery resumes its turn, or says why
        // not, as after a crash. A message still being routed is stopped, unsent.
        if (task.delivering) return task.finished.promise;
        await cancellation.cancel(sessionId, options, { waitForCleanup: true });
        const persisted = await read(context.runtime.store, sessionId);
        if (persisted?.messageId === state.messageId && persisted.helper) {
          throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
        }
      };
      task.messageId = state.messageId;
      routingState.running.set(key, task);
    }).catch((error) => {
      if (refusedBeforeAdmission && error && typeof error === "object" && !error.delivery) error.delivery = "not-sent";
      throw error;
    });
    if (direct === true) {
      return exclusive(sessionId, options, async (current) => {
        records.mark(input.messageId, "dispatch-called");
        if (records.isCancelling(sessionId, current, input.messageId)) {
          throw Object.assign(
            failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled"),
            { delivery: "not-sent" }
          );
        }
        const result = await dispatch(sessionId, input, current);
        records.mark(input.messageId, "dispatched");
        // A Cancel that arrived during dispatch stops the turn this message started.
        if (result?.delivered === true && records.isCancelling(sessionId, current, input.messageId)) {
          await interrupt(sessionId, current).catch((error) => logInterruptFailure(sessionId, error));
        }
        if (result?.delivered === true && task.steeringRequestId) {
          const persisted = await read(current.runtime.store, sessionId);
          if (persisted?.messageId === task.steeringRequestId &&
            !persisted.steering.some(({ messageId }) => messageId === input.messageId)) {
            joinSteering(persisted, input, task.steeredTurnId, result);
            await records.save(current, persisted);
          }
        }
        return result;
      });
    }
    if (direct) return direct;
    // The plan's Verification the host's runner runs after the delivery lock, when the plan's Continue starts it.
    let verifying = null;
    try {
      if (!state.resolvedMode) {
        // The explicit Implement plan action already supplies its intent and
        // exact plan revision. Do not ask Router to reinterpret that approval.
        const decision = state.input.planRevision ? { mode: "junior", reason: "implementation" }
          : await decisions.classify(sessionId, context, state, task, options);
        // An addressed role is an instruction, not a classifier suggestion; only Senior makes a plan, so
        // planning is Senior's whatever role the Router or the message names.
        const requestedRole = /^\s*(senior|junior)(?:\s+developer)?\s*[:,]\s*\S/iu.exec(state.input.message)?.[1]?.toLowerCase();
        state.resolvedMode = decision.reason === "planning" ? "senior" : requestedRole || decision.mode;
        state.reason = decision.reason;
        if (decision.reason === "planning" && implementing && state.mode === "auto") state.resumeImplementation = true;
        state.stage = decision.reason === "conversation" ? null : decision.reason;
        state.workflow = ["implementation", "review"].includes(decision.reason);
        state.review = state.workflow;
        if (decision.reason === "conversation") state.workPlan = null;
      }
      if (task.cancelled) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
      return await exclusive(sessionId, options, async (current) => {
        records.mark(state.messageId, "delivery-lock-acquired");
        const persisted = await read(current.runtime.store, sessionId);
        if (task.cancelled || persisted?.stopped) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
        task.delivering = true;
        if (state.planVerification?.status !== "pending") return delivery.deliver(sessionId, current, state);
        // The plan's Verification first: the host's runner runs it after the lock, or an AI turn now. Its turns are the
        // request's follow-ups, delivered with the selection this request was admitted with.
        state.deliverySelection ??= state.observedSelection;
        const plan = await readWorkPlan(current);
        verifying = await planVerifier.begin(current, state, plan, { recovered: false, live: true, ended: state.messageId });
        if (verifying === "verified") {
          verifying = null;
          return delivery.deliver(sessionId, current, state);
        }
        return { ok: true, delivered: verifying === "ai", messageId: state.messageId, verification: verifying === "ai" ? "ai" : "running" };
      }).finally(() => planVerifier.run(sessionId, verifying));
    } catch (error) {
      // A fully persisted cancellation needs no further mutation. Another
      // conversation starting must not turn it into a write-admission error.
      const persisted = await read(context.runtime.store, sessionId);
      if (persisted?.messageId === state.messageId && persisted.stopped &&
          !persisted.helper && !persisted.attemptedMessageId) {
        throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      }
      const cancelled = await exclusive(sessionId, options, async (current) => {
        const latest = await read(current.runtime.store, sessionId);
        if (latest?.messageId !== state.messageId) return;
        if (latest.stopped) {
          if (latest.helper) {
            latest.error = error.message;
            await records.save(current, latest);
          }
          return !latest.helper && !latest.attemptedMessageId;
        }
        state.delivery = state.attemptedMessageId ? "uncertain" : "failed";
        state.status = "waiting";
        state.error = error.message;
        await records.save(current, state);
      });
      if (cancelled) throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      throw error;
    } finally {
      routingState.running.delete(key);
      task.finished.resolve();
    }
  }

  async function close() {
    closing = true;
    for (const timer of routingState.resumeTimers.values()) clearTimeout(timer);
    routingState.resumeTimers.clear();
    const tasks = [...routingState.running.values()];
    for (const task of tasks) task.cancelled = true;
    const results = await Promise.allSettled(tasks.map((task) => task.close()));
    await Promise.allSettled(routingState.settling);
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Assistant routing shutdown did not complete successfully.");
  }

  function isClosing() {
    return closing;
  }

  return Object.freeze({
    send,
    close,
    isClosing
  });
}

export {
  createAssistantRoutingAdmission
};
