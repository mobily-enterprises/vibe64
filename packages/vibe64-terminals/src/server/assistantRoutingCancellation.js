import { moveRequest, requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { actsAsWorkspaceOwner } from "@local/vibe64-core/server/actionContext";
import { vibe64AgentRunStateIsActive } from "@local/vibe64-runtime/server/sessionStore";
import { sameVibe64AssistantSelection, vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { assistantGoalIsActive, assistantWorkflowMessageIds } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  read,
  activeMessage,
  endWithPlan,
  failure,
  worksPlan,
  readCancelled,
  CANCELLED_KEY,
  MAX_CANCELLED_MESSAGES,
  STATE_KEY
} from "./assistantRoutingRequests.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { conversationStopFields } from "./conversationStop.js";
import { planWaiting } from "../shared/planState.js";
import { stoppedPlanDoing } from "./assistantRoutingPlanQueue.js";
import { createCheckOwners } from "./passFinalCheck.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

// Why the plan waits once the person's Stop ended its turn (records.waitForPerson), or its final check on the host's
// runner: still on, whatever the person's flag says, and their next message carries it on (15 Dec 2026). This module is
// the one owner of what Stop leaves: a stopped request's turn end decides nothing again (assistantRoutingOutcomes.js).
const STOPPED_TURN = planWaiting({
  kind: "ended", why: "you stopped the AI's turn", message: "Stopped at your request: your next message carries the plan on."
});
const STOPPED_CHECK = planWaiting({
  kind: "check-stopped", message: "The plan's final check was stopped at your request: your next message runs it again."
});
const STOPPED_PASS_CHECK = planWaiting({
  kind: "check-stopped", message: "The pass's final check was stopped at your request: your next message runs it again."
});
/**
 * What the person's Stop leaves the plan waiting with: its final check stopped, when the host runs one now, else its
 * turn stopped.
 * @param {boolean} checkRuns this server runs the plan's final check (records.checkRunning)
 */
const stoppedWaiting = (checkRuns) => checkRuns ? STOPPED_CHECK : STOPPED_TURN;

/**
 * Stop's mark on the saved request: it ends, stopped, its outcome gone, no longer waiting for the person's answer, which
 * Stop ends instead of answering it; a message that may still be on its way keeps its delivery, so only Check delivery
 * or a changed assistant replaces it. True when no turn of its own is left to interrupt: it was not yet sent, or its turn
 * ended asking the person (the caller still interrupts a turn that runs, stopRequestAndTurn).
 * @param {object} state the saved routing request
 * @param {{ by: string, name?: string, at: string }} stoppedBy who or what stopped it, and when (conversationStopFields)
 */
function markStopped(state, stoppedBy) {
  const unsent = ["routing", "pending", "failed"].includes(state.delivery) && !state.attemptedMessageId;
  const asked = state.awaitingAnswer === true;
  Object.assign(moveRequest(state, "stop"), { stopped: true, stoppedBy });
  delete state.outcome;
  delete state.awaitingAnswer;
  // Its error said it was unsent, or that it asked the person: neither is so now.
  if (unsent || asked) delete state.error;
  return unsent || asked;
}

/**
 * Whether `person` sent the saved request: its submittedBy, by id, else by username; a request sent with nobody signed
 * in (no submittedBy) was sent by a caller with nobody signed in.
 * @param {{ submittedBy?: object | null }} state
 * @param {object | null | undefined} person
 */
function sentRequest(state, person) {
  const sender = state.submittedBy;
  if (!sender) return !person;
  if (sender.id !== undefined) return sender.id === person?.id;
  return Boolean(sender.username) && sender.username === person?.username;
}

/**
 * Refuses Continue and Check delivery of a request to anyone but the person who sent it or the workspace owner
 * (actsAsWorkspaceOwner): its next step is delivered as its sender, on their AI and past their main-chat approval, so
 * another person's press would move it on as them (a security pass, 24 Dec 2026, 079-1). Both of them reach it:
 * admission's Continue (reviewAction retry, and a retry of the same message) and inspectDelivery's Check delivery.
 * @param {{ submittedBy?: object | null }} state
 * @param {object | null | undefined} person who pressed
 */
function refuseContinuingForOthers(state, person) {
  if (sentRequest(state, person) || actsAsWorkspaceOwner(person)) return;
  throw new AppError(403, "Only the person who sent this request, or the workspace owner, can continue it or check its " +
    "delivery: it goes on as them. Nothing changed.", { code: "vibe64_assistant_continue_sender_only" });
}

/**
 * Stop and Cancel: the inspection of an uncertain delivery, stopping a request's routing, cancelling
 * one message without the agent-write lock, and the cleanup that settles afterwards.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {typeof import("./assistantChangeover.js").discardAssistantChangeoverMessage} dependencies.discardPending
 * @param {import("./types.js").WritesWhileAssistantWorks} dependencies.writesWhileAssistantWorks
 * @param {(context: object, doing: string) => Promise<unknown>} [dependencies.pausePlanQueue] pauses the chat's plan
 *   queue for what was done to its plan ("Ana stopped"), when a plan waits in it (assistantRoutingPlanQueue.js)
 */
function createAssistantRoutingCancellation({
  routingState,
  records,
  decisions,
  delivery,
  agent,
  exclusive,
  open,
  interrupt,
  discardPending,
  writesWhileAssistantWorks,
  logger,
  pausePlanQueue = doNothing
}) {
  // Whose final check Stop stops: the one Checking now, a pass's first while it is (a paused plan may sit beside a pass
  // request), as a restart's reconcile finds it (passFinalCheck.js).
  const checkOwners = createCheckOwners(records);
  /**
   * The person's Stop leaves the plan, or the final check running now, waiting for them: the check's owner when the
   * host runs one now, else the plan whose turn it stopped (records.waitForPerson).
   * @returns {Promise<boolean>} whether this recorded it
   */
  async function stopWaits(context, checkRuns) {
    if (!checkRuns) return records.waitForPerson(context, stoppedWaiting(false));
    const owner = await checkOwners.ownerNow(context);
    return owner.waitForPerson(context, owner === checkOwners.passOwner ? STOPPED_PASS_CHECK : stoppedWaiting(true));
  }
  /**
   * Whether the only work running for the request is the plan's final check on the host's runner, which no AI turn
   * runs: the request is the check's own (Resume starts no turn), or a message's whose turn its engine no longer runs and
   * Vibe64 is not sending (E81). Stopping that check leaves Stop no turn to interrupt. Read before Stop marks the request.
   */
  const onlyHostCheck = async (context, state) => records.checkRunning(context) &&
    (state.planVerification?.status === "running" || !requestInFlight(state) &&
      (await agent.sessionState(context.session.sessionId, context).catch(() => null))?.turn?.active !== true);
  function inspectDelivery(sessionId, { messageId }, options) {
    return exclusive(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (state?.messageId === messageId && (activeMessage(state).messageId || state.messageId) === messageId &&
          state.delivery === "failed" && !state.followup && !state.stopped && !state.attemptedMessageId && !state.helper &&
          !routingState.running.has(records.keyFor(sessionId, context))) {
        // Failed is the original coordinator's persisted pre-dispatch or
        // definite-rejection conclusion. Missing request metadata is not proof.
        if (await context.runtime.store.conversationMessageIdExists(sessionId, messageId)) return null;
        if (!sentRequest(state, context.vibe64User)) return null;
        // A message sent without a signed-in actor has none to compare. The original decision
        // still rechecks access below; the configured actor resolver must reject an unavailable actor.
        const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
        const { goal, pinned } = await records.currentGoal(sessionId, context);
        const workflow = assistantGoalIsActive(goal) && pinned?.workflowEngineId;
        if (workflow && workflow !== state.workflowEngineId ||
            !sameVibe64AssistantSelection(selection, state.observedSelection) &&
              !sameVibe64AssistantSelection(selection, state.deliverySelection)) return null;
        await decisions.validateDecision(context, state);
        const native = await agent.sessionState(sessionId, context);
        if (!native || native.ok === false || native.status === "working" || native.turn?.active || native.turn?.waitingForInput ||
            native.pendingRequests?.length || native.terminal?.status === "running" ||
            context.session.agentRuns?.some(run => run.active || vibe64AgentRunStateIsActive(run.state) ||
              run.providerGoalStatus === "active" &&
                run.providerGoalThreadId &&
                run.providerGoalThreadId === run.providerThreadId)) return null;
        return { status: "not-sent", messageId, error: state.error || "This request was not sent." };
      }
      if (!state || activeMessage(state).messageId !== messageId && state.messageId !== messageId ||
          !["sending", "uncertain"].includes(state.delivery)) return null;
      refuseContinuingForOthers(state, context.vibe64User);
      return delivery.deliver(sessionId, context, state, Boolean(state.followup), true);
    });
  }

  async function cancel(sessionId, routingOptions, options = {}) {
    const { waitForCleanup = false, expectedMessageId, cleanupTimeoutMs = 30_000, superseded = () => false } = options;
    async function cancelRouting() {
      let stop;
      let finished;
      const result = await exclusive(sessionId, routingOptions, async context => {
        if (superseded()) return false;
        const state = await read(context.runtime.store, sessionId);
        if (expectedMessageId !== undefined && state?.messageId !== expectedMessageId) {
          throw failure("The routing request changed. Retry the assistant selection.", "vibe64_assistant_routing_request_changed");
        }
        const task = routingState.running.get(records.keyFor(sessionId, context));
        if (task) {
          task.cancelled = true;
          stop = task.stop;
          finished = task.finished.promise;
        }
        if (!state) return false;
        const checkOnly = await onlyHostCheck(context, state);
        const pending = markStopped(state, conversationStopFields(routingOptions));
        // The person's Stop of a request working the plan ends its turn and its request, and aborts the plan's final
        // check on the host: the plan, still on (Stop never touches the person's flag), waits for their next message
        // (shared/planState.js). A final check the host runs beside a message's answer (E81) is the plan's: Stop stops it
        // too, as only Stop does.
        const works = await worksPlan(context, state);
        const checkRuns = records.checkRunning(context);
        const stoppedPlan = (works || checkRuns) && await stopWaits(context, checkRuns);
        // Nothing queued starts after a plan the person stopped until they resume the queue.
        if (works || checkRuns) await pausePlanQueue(context, stoppedPlanDoing(state.stoppedBy));
        if (works) endWithPlan(state);
        await records.save(context, state);
        if (!task && state.helper) {
          await records.releaseHelper(context, state);
        }
        return pending || (checkOnly && stoppedPlan);
      });
      await stop?.();
      if (waitForCleanup) await finished;
      if (waitForCleanup) {
        await exclusive(sessionId, routingOptions, async context => {
          if ((await read(context.runtime.store, sessionId))?.helper) {
            throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
          }
        });
      }
      return result;
    }
    if (!waitForCleanup) return cancelRouting();
    let timer;
    try {
      return await Promise.race([
        cancelRouting(),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(failure(
            "Chat routing cleanup is still pending. Retry Close or Stop to finish cleanup before continuing.",
            "vibe64_assistant_routing_cleanup_pending"
          ), { retryable: true })), cleanupTimeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function logHelperStopFailure(sessionId, error) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.helper_stop_failed",
      sessionId: sessionId,
      code: error?.code,
      error: error?.message
    }, "A stopped or cancelled request's routing helper could not be stopped.");
  }

  /**
   * Stop's routing half, true when it stopped a request not yet sent, or one whose turn ended asking the person, which
   * leaves no turn of its own to interrupt (markStopped), or when it stopped the plan's final check the host ran and no
   * turn of the request's own runs beside it (onlyHostCheck). Stop queues for the agent-write lock as `cancel` does, except
   * while a Save or Update holds it, now or once it takes it while Stop waits: Stop never waits for that write, and
   * stops the request without the lock.
   */
  async function stop(sessionId, routingOptions) {
    // How this Stop is applied, once: under the lock by its queued cancel, or without it.
    let applied = "";
    const withoutLock = () => applied ? null : writesWhileAssistantWorks.withoutLock(sessionId, () => {
      applied = "without the lock";
      return stopWithoutLock(sessionId, routingOptions);
    });
    const now = withoutLock();
    if (now) return now;
    const giveUp = new AbortController();
    const queued = cancel(sessionId, routingOptions, {
      superseded: () => {
        applied ||= "under the lock";
        return applied !== "under the lock";
      }
    });
    try {
      return await Promise.race([
        queued,
        writesWhileAssistantWorks.nextHold(sessionId, giveUp.signal).then(() => withoutLock() || queued)
      ]);
    } finally {
      giveUp.abort();
      // A Stop that went ahead without the lock leaves its queued cancel nothing to do once the lock frees.
      queued.catch(doNothing);
    }
  }

  /**
   * Like Cancel, it stops the request's routing task and records the request as stopped at once. The Save or Update
   * holding the lock lets it go only once this has finished, and until the next locked admission or settle any save of
   * the request keeps it stopped, so nothing continues it once the lock frees. Only releasing a routing helper no task
   * is closing waits for the lock.
   */
  async function stopWithoutLock(sessionId, routingOptions) {
    const context = await open(sessionId, routingOptions);
    const store = context.runtime.store;
    const key = records.keyFor(sessionId, context);
    const task = routingState.running.get(key);
    if (task) {
      task.cancelled = true;
      // readable-check: allow optional-call - optional operation: a routing task has a stop once its helper has started
      void Promise.resolve(task.stop?.()).catch(error => logHelperStopFailure(sessionId, error));
    }
    let state = null;
    let pending = false;
    let checkOnly = false;
    let bound = false;
    await store.mutateSession(sessionId, async () => {
      state = await read(store, sessionId);
      if (!state) return;
      checkOnly = await onlyHostCheck(context, state);
      bound = await worksPlan(context, state);
      pending = markStopped(state, conversationStopFields(routingOptions));
      if (bound) endWithPlan(state);
      for (const messageId of assistantWorkflowMessageIds(state)) {
        routingState.stopping.add(records.cancelKey(sessionId, context, messageId));
      }
      await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(state));
    });
    if (!state) return false;
    await records.saved(context, state);
    const checkRuns = records.checkRunning(context);
    const stoppedPlan = (bound || checkRuns) && await stopWaits(context, checkRuns);
    if (bound || checkRuns) await pausePlanQueue(context, stoppedPlanDoing(state.stoppedBy));
    if (!task && state.helper) {
      const releasing = exclusive(sessionId, routingOptions, async current => {
        const latest = await read(current.runtime.store, sessionId);
        if (latest?.messageId === state.messageId && latest.stopped && latest.helper &&
            !routingState.running.has(records.keyFor(sessionId, current))) await records.releaseHelper(current, latest);
      }).catch(error => logHelperStopFailure(sessionId, error));
      routingState.settling.add(releasing);
      void releasing.then(() => routingState.settling.delete(releasing));
    }
    return pending || (checkOnly && stoppedPlan);
  }

  /**
   * Cancel means cancel, and it never waits for the agent-write lock. It records
   * the message as cancelled, stops its routing and classifier, interrupts a
   * turn the message may own through Stop's interrupt, and answers. The cleanup
   * that needs the lock (the routing helper and the native attempt) settles
   * afterwards, or at the next admission.
   */
  async function cancelMessage(sessionId, { messageId }, options) {
    const context = await open(sessionId, options);
    const store = context.runtime.store;
    const key = records.keyFor(sessionId, context);
    routingState.cancelling.add(records.cancelKey(sessionId, context, messageId));
    let route = null;
    await store.mutateSession(sessionId, async () => {
      const saved = (await readCancelled(store, sessionId)).filter(entry => entry.messageId !== messageId);
      await store.writeMetadataValue(sessionId, CANCELLED_KEY, JSON.stringify([...saved,
        { messageId, cancelledAt: new Date().toISOString(), settled: false }].slice(-MAX_CANCELLED_MESSAGES)));
      const state = await read(store, sessionId).catch(() => null);
      if (!assistantWorkflowMessageIds(state).includes(messageId)) return;
      route = state;
      const unsent = ["routing", "pending", "failed"].includes(route.delivery) && !route.attemptedMessageId;
      // Cancelled, unlike Stop, never returns the message to the draft.
      route.stopped = true;
      route.cancelled = true;
      moveRequest(route, "stop");
      delete route.outcome;
      if (unsent) delete route.error;
      await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(route));
    });
    if (route) await records.saved(context, route);
    const task = routingState.running.get(key);
    if (task?.messageId === messageId) {
      task.cancelled = true;
      // readable-check: allow optional-call - optional operation: a routing task has a stop once its helper has started
      void Promise.resolve(task.stop?.()).catch(error => logHelperStopFailure(sessionId, error));
    }
    // The running turn may be this message's when its routed delivery was
    // attempted or accepted, or when it is the chat's newest message.
    const owned = route ? Boolean(route.attemptedMessageId || route.delivery === "accepted")
      : (await store.readConversationTail(sessionId, { userLimit: 1 })).findLast(turn => turn.user)?.user?.messageId === messageId;
    let interrupted = false;
    if (owned) interrupted = await interrupt(sessionId, context).then(result => result?.ok !== false, () => false);
    const settling = exclusive(sessionId, options, current => settle(sessionId, current)).catch((error) => logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.settle_failed",
      sessionId: sessionId,
      code: error?.code,
      error: error?.message
    }, "Settling a cancelled message failed; the next send settles it."));
    routingState.settling.add(settling);
    void settling.then(() => routingState.settling.delete(settling));
    return { ok: true, cancelled: true, messageId, interrupted };
  }

  /**
   * Cancel's lock-held cleanup: the native attempt, and the routing helper
   * unless the message's own routing task is still closing it. Holding the lock,
   * it also lets go of the marks of requests Stop recorded without it.
   */
  async function settle(sessionId, context) {
    const store = context.runtime.store;
    const key = records.keyFor(sessionId, context);
    for (const entry of routingState.stopping) {
      if (entry.startsWith(`${key}\0`)) routingState.stopping.delete(entry);
    }
    const unsettled = (await readCancelled(store, sessionId)).filter(entry => !entry.settled);
    if (!unsettled.length) return;
    const state = await read(store, sessionId).catch(() => null);
    for (const { messageId } of unsettled) {
      if (state?.helper &&
          assistantWorkflowMessageIds(state).includes(messageId) &&
          routingState.running.get(key)?.messageId !== messageId) {
        await records.releaseHelper(context, state);
      }
      await discardPending(sessionId, messageId, context);
      routingState.cancelling.delete(records.cancelKey(sessionId, context, messageId));
    }
    const settled = new Set(unsettled.map(entry => entry.messageId));
    await store.mutateSession(sessionId, async () => {
      const current = await readCancelled(store, sessionId);
      await store.writeMetadataValue(
        sessionId,
        CANCELLED_KEY,
        JSON.stringify(current.map(entry => settled.has(entry.messageId) ? { ...entry, settled: true } : entry))
      );
    });
  }

  async function isCancelled(sessionId, messageId, options) {
    const context = await open(sessionId, options);
    return (await readCancelled(context.runtime.store, sessionId)).some(entry => entry.messageId === messageId);
  }

  return Object.freeze({
    inspectDelivery,
    cancel,
    stop,
    cancelMessage,
    settle,
    isCancelled
  });
}

export {
  STOPPED_CHECK,
  STOPPED_TURN,
  createAssistantRoutingCancellation,
  refuseContinuingForOthers
};
