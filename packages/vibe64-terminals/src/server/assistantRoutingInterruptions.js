import { assistantGoalIsActive } from "@local/vibe64-runtime/shared/assistantRouting";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { turnInterruptionAccountWait } from "../shared/turnInterruptionText.js";
import { read, activeMessage, owesStep, turnAtWork, waitsForAccount } from "./assistantRoutingRequests.js";
import { LIMIT_RESET_MARGIN_MS } from "./serviceGoalLimitReset.js";
import {
  ACCOUNT_REFUSALS,
  INTERRUPTION_CAUSE,
  TURN_RESUME_BACKOFF_MS,
  interruptionLoopError,
  interruptionNotice,
  neverResumedOutcome,
  nextTurnInterruptions,
  resumeNoteForAi,
  resumePolicy,
  signInRefusedAgain,
  turnEnding
} from "./turnInterruptions.js";

/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {import("./types.js").AssistantRoutingAdmission} AssistantRoutingAdmission */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */

/**
 * What follows a chat turn that an interruption ended (turnInterruptions.js): what ended it, its red entry in the
 * chat's history, and its resume once in the same conversation, now or after a short wait, or why not. A request an
 * earlier server left before its message reached the AI is sent now under the same loop rule. A turn its AI account
 * stopped (signed out, or a resume the account refused) waits for an account its person can use, and setting one
 * continues it once (continueAfterAccountSet); one signed out whose end comes once such an account is set again
 * continues at once, the account set before its end or after it alike.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions Whether the request's AI account takes its resume now.
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingAdmission} dependencies.admission
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>}
 *   dependencies.exclusiveAfterWrites The lock for what a turn leaves behind, which waits out a Save or Update.
 * @param {(context: object, state: object, error: any) => Promise<boolean>} dependencies.oweRefusedStep Leaves a
 *   resume another turn came before owed until a turn ends, instead of failed (assistantRoutingOwedSteps.js).
 * @param {(context: object, state: object) => Promise<void>} dependencies.continueAfterAccount Starts an automatic
 *   step its AI account refused, once an account is set, as an owed step (assistantRoutingOwedSteps.js).
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, against which a turn an
 *   earlier run sent is told apart, with how that run ended.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger Where each interrupted turn's
 *   outcome is recorded.
 */
function createAssistantRoutingInterruptions({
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
}) {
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
   * Why the request's AI account can't take its prepared resume now, as the person it ran for, or null when it can or
   * something else refuses it (the send then says what).
   */
  async function accountRefusal(context, state) {
    try {
      await decisions.resolve(context, state, true);
      return null;
    } catch (error) {
      return ACCOUNT_REFUSALS.includes(error?.code) ? error : null;
    }
  }

  /**
   * Leaves a turn its AI account stopped waiting for an account its person can use, its prepared resume unsent: its
   * interruption is marked with that resume (waitsForAccount) and not resumed, so setting an account continues it
   * once (continueAfterAccountSet), and its red entry says so, once. `error` is the account's refusal; none after a
   * sign-out. `connected`: the AI refused the sign-in again although AI Accounts shows the account connected.
   */
  async function waitForAccount(sessionId, context, state, interruption, error = "", { connected = false } = {}) {
    const entry = state.interruptions.at(-1);
    entry.awaitsAccount = state.followup.messageId;
    entry.resumedAt = null;
    state.status = "waiting";
    state.delivery = "pending";
    delete state.resumeAt;
    state.error = turnInterruptionAccountWait(interruption.cause, error, { connected });
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, "account", { error, connected }));
    logOutcome(sessionId, context, interruption, "waiting_for_account", error ? { error } : {});
    await countCrashTurn(interruption, false);
  }

  /**
   * Sends the request's prepared resume now, as the person it ran for; a failure leaves it waiting for Continue and
   * says so in red. Another turn that came first leaves it owed, to go ahead once a turn ends. An AI account its
   * person can't use sends nothing: the turn waits for one they can (waitForAccount).
   * @param {{ newConnection?: boolean }} [options] newConnection: it continues on an account set since it stopped
   */
  async function resumeNow(sessionId, context, state, interruption, { newConnection = false } = {}) {
    const marks = Boolean(state.followup) && Boolean(state.interruptions?.length);
    const refused = marks ? await accountRefusal(context, state) : null;
    if (refused) return waitForAccount(sessionId, context, state, interruption, refused.message);
    state.status = "working";
    delete state.error;
    delete state.resumeAt;
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, "resumed", { newConnection }));
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, Boolean(state.followup));
      logOutcome(sessionId, context, interruption, "resumed");
      await countCrashTurn(interruption, true);
    } catch (error) {
      if (await oweRefusedStep(context, state, error)) {
        // Not resumed yet: it goes ahead once the turn that came first ends.
        logOutcome(sessionId, context, interruption, "resume_owed", { code: error.code });
        await countCrashTurn(interruption, false);
        return;
      }
      // The account changed again between the check and the send, and nothing was sent.
      if (marks && ACCOUNT_REFUSALS.includes(error?.code) && !state.attemptedMessageId) {
        await waitForAccount(sessionId, context, state, interruption, error.message);
        return;
      }
      state.status = "waiting";
      state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
      state.error = error.message;
      await records.save(context, state);
      await records.writeNotice(context, state, interruptionNotice(interruption, "failed", { error: error.message }));
      logOutcome(sessionId, context, interruption, "resume_failed", { code: error.code, error: error.message });
      await countCrashTurn(interruption, false);
    }
  }

  /**
   * The loop rule, then the resume: what the interruption decides for a request whose resume is prepared. The
   * loop stops it with Continue offered, in red; otherwise it is resumed now or, after a lost connection or an
   * overloaded AI service, after the backoff, or, at a usage limit whose reset its engine named, a minute after that
   * reset (LIMIT_RESET_MARGIN_MS, against clocks that differ, as a goal at its limit waits). A sign-out it gets here
   * goes on at once (afterInterruption decided it).
   * @param {{ newConnection?: boolean }} [options] newConnection: it goes on on an AI account set while it ran
   * @returns {Promise<void>}
   */
  async function decideResume(sessionId, context, state, interruption, routingOptions, { newConnection = false } = {}) {
    const policy = interruption.cause === INTERRUPTION_CAUSE.SIGN_IN ? "now" : resumePolicy(interruption.cause, interruption);
    const decision = nextTurnInterruptions(state.interruptions, interruption, Date.now());
    if (decision.repeated) return;
    state.interruptions = decision.history;
    if (!decision.resume) {
      state.status = "waiting";
      state.error = interruptionLoopError(interruption.cause);
      await records.save(context, state);
      await records.writeNotice(context, state, interruptionNotice(interruption, "loop"));
      logOutcome(sessionId, context, interruption, "stopped_by_loop_rule");
      await countCrashTurn(interruption, false);
      return;
    }
    if (policy === "later") {
      const limited = interruption.cause === INTERRUPTION_CAUSE.USAGE_LIMIT;
      state.status = "waiting";
      state.resumeAt = new Date(limited
        ? Math.max(Date.now(), Date.parse(interruption.resetAt) + LIMIT_RESET_MARGIN_MS)
        : Date.now() + TURN_RESUME_BACKOFF_MS).toISOString();
      state.error = limited
        ? "The AI account reached its usage limit. Vibe64 continues this turn once it resets: choose Continue to try sooner, or Stop to leave it."
        : "Vibe64 resumes this turn shortly. Choose Continue to resume it now, or Stop to leave it.";
      await records.save(context, state);
      await records.writeNotice(context, state, interruptionNotice(interruption, "resuming", { resumeAt: state.resumeAt }));
      logOutcome(sessionId, context, interruption, "resume_scheduled", { resumeAt: state.resumeAt });
      scheduleResume(sessionId, state, routingOptions);
      return;
    }
    await resumeNow(sessionId, context, state, interruption, { newConnection });
  }

  /**
   * An ended turn the person did not complete: the chat's history gets the red entry, and the request continues in
   * the same conversation with Vibe64's note leading its follow-up (decideResume). A turn its AI account was signed
   * out of waits, its resume prepared, for the account to be set again (waitForAccount), unless an account its person
   * can use is set already: it then goes on at once, once, as an account set after its end would continue it. The
   * account may have been set again while it ran (continueAfterAccountSet noted it), or the AI's refusal was its own
   * (AI Accounts shows the account connected). Refused again right after such a continuation, with no account set
   * while it ran, it waits (signInRefusedAgain), so it never loops. One its usage limit ended goes on once the limit
   * resets, when its engine said when (decideResume). A turn the person stopped, or one a usage limit with no reset
   * named or the AI's own error ended, is not resumed: its entry says why. A Main chat goal's turn is the goal's own
   * recovery's; this leaves it.
   * @returns {Promise<boolean>} whether the request was settled here
   */
  async function afterInterruption(sessionId, context, state, interruption, routingOptions) {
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
    const signedOut = interruption.cause === INTERRUPTION_CAUSE.SIGN_IN;
    // An AI account was set while this turn ran: the account its end met may not be the one set now.
    const accountSet = signedOut && Boolean(state.turnId) && state.accountSetDuringTurn === state.turnId;
    delete state.accountSetDuringTurn;
    if (!signedOut && resumePolicy(interruption.cause, interruption) === "never") {
      await records.writeNotice(context, state, interruptionNotice(interruption, neverResumedOutcome(interruption.cause)));
      logOutcome(sessionId, context, interruption, "skipped", { reason: interruption.cause });
      return false;
    }
    if (nextTurnInterruptions(state.interruptions, interruption, Date.now()).repeated) return true;
    // After a planned restart its own note leads the resume: what the restart stopped, and to continue from the notes.
    const restarted = await plannedRestart().resumeNote({ sessionId });
    const resumeNote = restarted ? `[${restarted}]` : resumeNoteForAi(interruption);
    await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote });
    if (signedOut) {
      const refused = await accountRefusal(context, state);
      if (refused || !accountSet && signInRefusedAgain(state.interruptions, Date.now())) {
        state.interruptions = nextTurnInterruptions(state.interruptions, interruption, Date.now(), { resumes: false }).history;
        await waitForAccount(sessionId, context, state, interruption, "", { connected: !refused });
        return true;
      }
    }
    await decideResume(sessionId, context, state, interruption, routingOptions, { newConnection: accountSet });
    return true;
  }

  /**
   * A turn its AI account stopped (waitsForAccount), now that an AI account is set: it continues once, through the
   * resume every interrupted turn takes, as the person it ran for, under the session's lock, whatever it was doing.
   * Another event, here or on another server, then finds nothing marked; one whose account its person still can't use
   * goes on waiting. A chat idle when the account changed has nothing marked, whatever its plan. A turn still at work
   * is noted instead (`accountSetDuringTurn`, its turn's id): should a sign-out end it, its end, decided after this
   * set, continues it once (afterInterruption). Under the same lock, a turn whose end was being decided as this set
   * came is found waiting here, so neither order leaves it waiting for an account set that has passed.
   * @returns {Promise<{ resumed: true } | { waiting: true } | { skipped: true, atWork?: true }>} what it did
   */
  async function continueAfterAccountSet(sessionId, options) {
    let result = { skipped: true };
    await exclusiveAfterWrites(sessionId, options, async context => {
      if (admission.isClosing() || routingState.running.has(records.keyFor(sessionId, context))) return;
      const state = await read(context.runtime.store, sessionId);
      if (turnAtWork(state)) {
        result = { skipped: true, atWork: true };
        if (state.accountSetDuringTurn === state.turnId) return;
        state.accountSetDuringTurn = state.turnId;
        await records.save(context, state);
        return;
      }
      if (!waitsForAccount(state)) return;
      if (state.followup.awaitsAccount) {
        // An automatic step its account refused: decided again now, as an owed step.
        await continueAfterAccount(context, state);
        result = state.status === "working" ? { resumed: true } : { waiting: true };
        return;
      }
      const entry = state.interruptions.at(-1);
      delete entry.awaitsAccount;
      entry.resumedAt = new Date().toISOString();
      await resumeNow(sessionId, context, state, { key: entry.key, cause: entry.cause, at: entry.at }, { newConnection: true });
      result = state.status === "working" ? { resumed: true } : { waiting: true };
    });
    return result;
  }

  /**
   * Resumes a request waiting out its backoff once its time comes, in this process: under the session's lock, and
   * only while it still waits with the same prepared resume, so a Continue, a new message or another process that
   * resumed it first leaves nothing to do.
   */
  function scheduleResume(sessionId, state, routingOptions) {
    const messageId = state.followup?.messageId;
    const resumeAt = state.resumeAt;
    const key = `${sessionId}:${routingOptions?.conversationId || ""}`;
    if (!messageId || !resumeAt || admission.isClosing()) return;
    clearTimeout(routingState.resumeTimers.get(key));
    const timer = setTimeout(() => {
      routingState.resumeTimers.delete(key);
      if (admission.isClosing()) return;
      void exclusiveAfterWrites(sessionId, routingOptions, async context => {
        const latest = await read(context.runtime.store, sessionId);
        if (!latest || latest.status !== "waiting" || latest.stopped || latest.resumeAt !== resumeAt ||
            latest.followup?.messageId !== messageId) return;
        const entry = latest.interruptions?.at(-1);
        const interruption = {
          key: entry?.key || messageId,
          cause: entry?.cause || INTERRUPTION_CAUSE.CONNECTION,
          at: entry?.at || resumeAt
        };
        await resumeNow(sessionId, context, latest, interruption);
      }).catch(error => logOperationalEvent(logger, "warn", {
        component: "vibe64.turn_resume",
        event: "vibe64.turn_resume.resume_failed",
        sessionId,
        code: error?.code,
        error: error?.message
      }, "A turn waiting to be resumed could not be resumed; Continue resumes it."));
    }, Math.max(0, Date.parse(resumeAt) - Date.now()));
    timer.unref();
    routingState.resumeTimers.set(key, timer);
  }

  /**
   * A request an earlier run left before its message reached the AI (preparing, sending, or a resume saved to send):
   * nothing duplicates it, so it is sent now under the loop rule, with its red entry. One whose send may have arrived
   * is checked first: an accepted one is adopted (its turn's end is then read like any other), and one the AI cannot
   * confirm either way waits for the person's Retry, which checks again.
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
    await decideResume(sessionId, context, state, interruption, { conversationId: context.routingConversationId });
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
   * Why a chat the planned restart's notice told is not resumed after it, or "" when it is: the person stopped it, it
   * is at work or owes a step (its own recovery has it), this server has sent it since the restart (resumed already,
   * or a new message), or it is a temporary chat's AI task or a Main chat goal's turn. With no restart, every request
   * is this server's: `restarted` false leaves that check out.
   */
  async function notResumedAfterPlannedRestart(sessionId, context, state, { restarted = true } = {}) {
    if (!state) return "no-request";
    if (context.routingConversationTask) return "ai-task";
    if (state.stopped) return "stopped-by-person";
    if (state.status === "working" || owesStep(state)) return "working";
    if (restarted && (state.serverRunId || "") === serverRun.id) return "sent-since-restart";
    const goal = context.routingConversationId ? null : (await records.currentGoal(sessionId, context))?.goal;
    return assistantGoalIsActive(goal) ? "goal" : "";
  }

  /**
   * A told chat whose turn ended although the restart did not happen (the host cancelled it, or it came after the
   * notice ran out): nothing restarts to resume it, so its request goes on now, in the same conversation and as the
   * person it ran for, with `note` leading its follow-up. Nothing interrupted the turn, so it gets no interruption
   * entry and the loop rule does not count it; a notice ends once, so it goes on once. A refused send waits for
   * Continue, or, when another notice paused it, is owed until that one ends (oweRefusedStep).
   * @returns {Promise<{ resumed: true } | { waiting: true } | { skipped: true, reason: string }>} what it did
   */
  async function carryOnAfterPlannedRestart(sessionId, context, state, note) {
    const reason = await notResumedAfterPlannedRestart(sessionId, context, state, { restarted: false });
    if (reason) return { skipped: true, reason };
    await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: `[${note}]` });
    state.status = "working";
    delete state.error;
    delete state.resumeAt;
    await records.save(context, state);
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
      return { resumed: true };
    } catch (error) {
      if (await oweRefusedStep(context, state, error)) return { waiting: true };
      state.status = "waiting";
      state.delivery = state.attemptedMessageId ? "uncertain" : "pending";
      state.error = error.message;
      await records.save(context, state);
      return { waiting: true };
    }
  }

  /**
   * A chat the planned restart's notice told, whose turn ended before the restart, as an AI does once it has written
   * where it is (serviceTurnRecovery.js): its request goes on once now, in the same conversation and as the person it
   * ran for, with the restart's note leading its resume, under the loop rule (decideResume), and its entry says the
   * work carried on. With `note`, the restart did not happen (plannedRestartSteering.js): the chat carries on with
   * that note instead (carryOnAfterPlannedRestart).
   * @param {string} sessionId
   * @param {{ note?: string, conversationId?: string }} [options] the routing options, and the note
   * @returns {Promise<{ resumed: true } | { waiting: true } | { skipped: true, reason: string }>} what it did
   */
  async function resumeAfterPlannedRestart(sessionId, { note: notHappened = "", ...options } = {}) {
    let result;
    await exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (notHappened) {
        result = await carryOnAfterPlannedRestart(sessionId, context, state, notHappened);
        return;
      }
      const note = await plannedRestart().resumeNote({ sessionId });
      const reason = note ? await notResumedAfterPlannedRestart(sessionId, context, state) : "not-restarted";
      if (reason) {
        result = { skipped: true, reason };
        return;
      }
      const ended = await serverRun.endOf(state.serverRunId || "");
      const interruption = {
        key: `${activeMessage(state).messageId || state.messageId}:${state.turnId || ""}`,
        ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
      };
      // The same turn, its interruption decided already, is not resumed again.
      if (nextTurnInterruptions(state.interruptions, interruption, Date.now()).repeated) {
        result = { skipped: true, reason: "already-resumed" };
        return;
      }
      await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: `[${note}]` });
      await decideResume(sessionId, context, state, interruption, options);
      result = state.status === "working" ? { resumed: true } : { waiting: true };
    });
    return result;
  }

  async function stopRequest(sessionId, context, state, error) {
    const ended = await serverRun.endOf(state.serverRunId || "");
    const interruption = {
      key: `${activeMessage(state).messageId || state.messageId}:${state.turnId || ""}`,
      ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
    };
    if (["routing", "sending"].includes(state.delivery)) {
      state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
    } else if (state.delivery === "accepted" && !state.followup) {
      await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote: resumeNoteForAi(interruption) });
    }
    if (state.followup) delete state.followup.owed;
    state.status = "waiting";
    delete state.resumeAt;
    state.error = `Vibe64 could not resume this turn after the restart: ${error.replace(/[.\s]+$/u, "")}. Choose Continue to try again.`;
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
    scheduleResume,
    stopUnrecovered,
    resumeAfterPlannedRestart,
    continueAfterAccountSet
  });
}

export {
  createAssistantRoutingInterruptions
};
