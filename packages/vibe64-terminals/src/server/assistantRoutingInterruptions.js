import { assistantGoalIsActive } from "@local/vibe64-runtime/shared/assistantRouting";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { trimSentenceEnd as trimEnd } from "../shared/turnInterruptionText.js";
import { read, activeMessage, endWithPlan, planBound } from "./assistantRoutingRequests.js";
import {
  INTERRUPTION_CAUSE,
  interruptionNotice,
  interruptionStop,
  recordInterruption,
  restartResumes,
  resumeNoteForAi,
  turnEnding
} from "./turnInterruptions.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

// A resume after the restart that could not go: why, and the button that tries again (a chat request's Continue, a
// stopped plan's Retry).
const notResumed = (error, action) => `Vibe64 could not resume this turn after the restart: ${trimEnd(error)}. Choose ${action} to try again.`;

// A resume refused because a turn is already starting or running in the conversation, the person's message sent as the
// editor came back (10 Dec 2026): JSKIT's refusal while that message is admitted, and routing's while its turn runs
// (assistantRoutingDelivery.js).
const CONVERSATION_BUSY = Object.freeze(["conversation_busy", "vibe64_assistant_routing_turn_active"]);

/**
 * What follows a chat turn that an interruption ended (turnInterruptions.js): what ended it, its red entry in the
 * chat's history, and then one of two things. After an orderly restart or an update, which keeps the state, the turn is
 * resumed once in the same conversation, with Vibe64's note leading its message; a resume that can't be sent stops it.
 * Every other end (a crash, the AI engine, a lost connection, an overloaded service, a sign-out, a usage limit, the
 * AI's error) stops it with that reason and one plain message, its resume prepared for the person's Retry (Continue):
 * nothing waits to resume it, and nothing starts it by itself (7 Dec 2026). A request an earlier server left before its
 * message reached the AI follows the same rule.
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, against which a turn an
 *   earlier run sent is told apart, with how that run ended.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger Where each interrupted turn's
 *   outcome is recorded.
 */
function createAssistantRoutingInterruptions({ records, delivery, exclusiveAfterWrites, serverRun, logger }) {
  /**
   * The plan side of a stop: a request that works the plan (planBound) stops the plan with the reason
   * (records.stopPlan, shared/planState.js) and ends, with nothing prepared: the plan's Retry re-enters the state it
   * stopped in. Returns whether it did; a request not on a running plan is stopped as a chat request.
   * @param {{ summary: string, message: string }} stop
   */
  async function stopPlanOf(context, state, { summary, message }) {
    if (!planBound(state) || !await records.stopPlan(context, { reason: "interrupted", summary, message })) return false;
    endWithPlan(state);
    return true;
  }

  /**
   * What ended a turn that did not complete, or null when nothing did (it completed, was cancelled, or ended without
   * an error): the run that sent it ended (a crash, a stop or an update) or, while this run sent it, its engine died,
   * its connection was lost, or the AI service failed (read against the request's interruptions so far, so a context
   * error while its usage limit holds is that limit).
   * @param {Record<string, any>} state the request
   * @param {Record<string, any>} run the ended agent run
   */
  async function interruptionOf(state, run) {
    if (["completed", "cancelled"].includes(String(run.state || ""))) return null;
    const key = `${activeMessage(state).messageId || state.messageId}:${state.turnId || ""}`;
    const ended = await serverRun.endOf(state.serverRunId || "");
    if (ended) return { key, ...ended };
    const ending = turnEnding(run, { history: state.interruptions });
    return ending ? { key, ...ending, at: new Date().toISOString() } : null;
  }

  /** One recovery outcome in the operational log, which production keeps at warn: the next incident is visible. */
  function logOutcome(sessionId, context, interruption, outcome, extra = {}) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.turn_resume",
      event: `vibe64.turn_resume.${outcome}`,
      sessionId,
      ...(context.routingConversationId ? { conversationId: context.routingConversationId } : {}),
      cause: interruption.cause,
      interruptedAt: interruption.at,
      ...(interruption.crashId ? { crashId: interruption.crashId } : {}),
      ...extra
    }, `An interrupted AI turn: ${outcome.replace(/_/gu, " ")}.`);
  }

  /** Counts a crash's interrupted turn, resumed or not, into its crash record. */
  function countCrashTurn(interruption, resumed) {
    if (interruption.crashId) return serverRun.countCrashTurn(interruption.crashId, resumed);
    return undefined;
  }

  /**
   * Stops the request's interrupted turn with its reason: its red entry says what ended it and that it was not
   * resumed, its error says the same in one plain message beside Continue, and its resume is prepared (led by Vibe64's
   * note of what interrupted it) for the person's Retry. A request whose message never reached the AI (`unsent`) keeps
   * it as it was left. A request that works the plan stops the plan instead (stopPlanOf). Nothing is scheduled.
   */
  async function stopTurn(sessionId, context, state, interruption, { unsent = false } = {}) {
    const { outcome, error, summary } = interruptionStop(interruption);
    state.interruptions = recordInterruption(state.interruptions, interruption, false).history;
    if (!await stopPlanOf(context, state, { summary, message: interruptionStop(interruption, { action: "Retry" }).error })) {
      if (!unsent) await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: resumeNoteForAi(interruption) });
      state.status = "waiting";
      state.error = error;
    }
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, outcome));
    logOutcome(sessionId, context, interruption, "stopped", { reason: interruption.cause });
    await countCrashTurn(interruption, false);
  }

  /**
   * Resumes the request's turn once after an orderly restart, which keeps the state: its resume, led by the restart's
   * note (what it stopped, and to continue from the notes) or Vibe64's, is sent now as the person it ran for. A request
   * whose message never reached the AI (`unsent`) sends that message as it was left. A resume that can't be sent stops
   * the turn with why, for the person's Retry; one refused because a turn is already starting in the conversation (the
   * person's message) stops nothing: the request waits as a refused step does (outcomes' settleRefusedStep), and that
   * message's turn becomes its turn (joinSteering), so a plan goes on with it.
   */
  async function resumeTurn(sessionId, context, state, interruption, { unsent = false } = {}) {
    state.interruptions = recordInterruption(state.interruptions, interruption, true).history;
    if (!unsent) {
      const restarted = await plannedRestart().resumeNote({ sessionId });
      await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: restarted ? `[${restarted}]` : resumeNoteForAi(interruption) });
    }
    state.status = "working";
    delete state.error;
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, "resumed"));
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, Boolean(state.followup));
      logOutcome(sessionId, context, interruption, "resumed");
      await countCrashTurn(interruption, true);
    } catch (error) {
      const entry = state.interruptions.at(-1);
      if (entry) entry.resumedAt = null;
      const summary = "the turn could not be resumed after the restart";
      if (CONVERSATION_BUSY.includes(error.code) || !await stopPlanOf(context, state, { summary, message: notResumed(error.message, "Retry") })) {
        state.status = "waiting";
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        state.error = notResumed(error.message, "Continue");
      }
      await records.save(context, state);
      await records.writeNotice(context, state, interruptionNotice(interruption, "failed", { error: error.message }));
      logOutcome(sessionId, context, interruption, "resume_failed", { code: error.code, error: error.message });
      await countCrashTurn(interruption, false);
    }
  }

  /**
   * An ended turn the person did not complete: resumed once after an orderly restart (resumeTurn), otherwise stopped
   * with its reason (stopTurn). A turn the person stopped is theirs: a Stop that the server's end overtook gets an
   * entry saying so. The same interruption seen again (another pass, another process) decides nothing. A temporary
   * chat's AI task, and a Main chat goal's turn, are their own recovery's; this leaves them.
   * @returns {Promise<boolean>} whether the request was settled here
   */
  async function afterInterruption(sessionId, context, state, interruption) {
    if (context.routingConversationTask) return false;
    if (!context.routingConversationId) {
      const { goal } = await records.currentGoal(sessionId, context);
      if (assistantGoalIsActive(goal)) return false;
    }
    if (state.stopped) {
      // A Stop the person made, which the server's end overtook, is still theirs; their Stop alone needs no entry.
      if ([INTERRUPTION_CAUSE.CRASH, INTERRUPTION_CAUSE.RESTART, INTERRUPTION_CAUSE.UPDATE].includes(interruption.cause)) {
        await records.writeNotice(context, state, interruptionNotice(interruption, "stopped"));
        logOutcome(sessionId, context, interruption, "skipped", { reason: "stopped-by-person" });
        await countCrashTurn(interruption, false);
      }
      return false;
    }
    if (recordInterruption(state.interruptions, interruption, false).repeated) return true;
    if (restartResumes(interruption.cause)) await resumeTurn(sessionId, context, state, interruption);
    else await stopTurn(sessionId, context, state, interruption);
    return true;
  }

  /**
   * A request an earlier run left before its message reached the AI (preparing, sending, or a resume saved to send):
   * nothing duplicates it, so after an orderly restart it is sent now, and after any other end it stops with its
   * reason for the person's Retry, with its red entry either way. One whose send may have arrived is checked first: an
   * accepted one is adopted (its turn's end is then read like any other), and one the AI cannot confirm either way waits
   * for the person's Retry, which checks again.
   * @returns {Promise<boolean>} whether the request was settled here
   */
  async function resumeUnsent(sessionId, context, state) {
    const userContext = { ...context, vibe64User: state.submittedBy };
    if (state.attemptedMessageId) {
      const seen = await delivery.deliver(sessionId, userContext, state, Boolean(state.followup), true).catch(() => null);
      if (seen?.delivered) return false;
      if (seen?.status !== "not-sent") {
        const ended = await serverRun.endOf(state.serverRunId || "");
        const interruption = {
          key: `${state.attemptedMessageId}:send`,
          ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
        };
        await records.writeNotice(context, state, interruptionNotice(interruption, "uncertain"));
        logOutcome(sessionId, context, interruption, "skipped", { reason: "delivery-uncertain" });
        return true;
      }
    }
    const ended = await serverRun.endOf(state.serverRunId || "");
    const interruption = {
      key: `${activeMessage(state).messageId || state.messageId}:unsent`,
      ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
    };
    if (recordInterruption(state.interruptions, interruption, false).repeated) return true;
    if (restartResumes(interruption.cause)) await resumeTurn(sessionId, context, state, interruption, { unsent: true });
    else await stopTurn(sessionId, context, state, interruption, { unsent: true });
    return true;
  }

  /**
   * A turn an earlier run left that restart recovery could not settle on its last attempt (serviceTurnRecovery.js),
   * such as one whose sender the project no longer authorizes: unless its request has since been replaced or has
   * ended, it stops reading as at work and waits for Continue, with its resume prepared, and its red entry says why,
   * once. It names the run that sent it, so a later restart leaves it alone until it is sent again. A Main chat
   * goal's turn is its goal recovery's.
   * @param {{ messageId: string, error: string }} input the request recovery saw, and why it could not settle it
   * @returns {Promise<boolean>} whether it was stopped
   */
  async function stopUnrecovered(sessionId, options, { messageId, error }) {
    let stopped = false;
    await exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || state.messageId !== messageId || state.status === "complete") return;
      if (!context.routingConversationId &&
          assistantGoalIsActive((await records.currentGoal(sessionId, context).catch(() => null))?.goal)) return;
      await stopRequest(sessionId, context, state, error);
      stopped = true;
    });
    return stopped;
  }

  /**
   * Stops a turn restart recovery could not settle: what was left being sent waits as it was left, an accepted turn
   * gets its resume prepared for Continue, and a request that works the plan stops the plan instead (stopPlanOf).
   */
  async function stopRequest(sessionId, context, state, error) {
    const ended = await serverRun.endOf(state.serverRunId || "");
    const interruption = {
      key: `${activeMessage(state).messageId || state.messageId}:${state.turnId || ""}`,
      ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
    };
    const summary = "the turn could not be resumed after the restart";
    if (!await stopPlanOf(context, state, { summary, message: notResumed(error, "Retry") })) {
      if (["routing", "sending"].includes(state.delivery)) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
      } else if (state.delivery === "accepted" && !state.followup) {
        await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: resumeNoteForAi(interruption) });
      }
      state.status = "waiting";
      state.error = notResumed(error, "Continue");
    }
    state.recoveryStopped = state.serverRunId || "";
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, "not-resumed", { error }));
    logOutcome(sessionId, context, interruption, "recovery_stopped", { error });
    await countCrashTurn(interruption, false);
  }

  return Object.freeze({
    interruptionOf,
    afterInterruption,
    resumeUnsent,
    stopUnrecovered
  });
}

export {
  createAssistantRoutingInterruptions
};
