import { assistantGoalIsActive, assistantWorkflowRole } from "@local/vibe64-runtime/shared/assistantRouting";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { trimSentenceEnd as trimEnd } from "../shared/turnInterruptionText.js";
import { CONVERSATION_BUSY, STATE_KEY, read, activeMessage, endWithPlan, worksPlan } from "./assistantRoutingRequests.js";
import { planWaiting } from "../shared/planState.js";
import { readPlanState } from "./assistantWorkPlan.js";
import { REQUEST_ENDED, moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import {
  INTERRUPTION_CAUSE,
  helpersRunningLine,
  interruptionNotice,
  interruptionStop,
  limitWaitOf,
  recordInterruption,
  restartResumes,
  resumeNoteForAi,
  resumesByItself,
  turnCutByHost,
  turnEnding
} from "./turnInterruptions.js";
import { passContinueLine, passRunOf } from "./passRequests.js";

/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */

// Without a host's timer, a usage limit's reset is noticed only by the next try (an account set, a turn's end, a restart).
const NO_LIMIT_RESUME = Object.freeze({ schedule: doNothing });

// A resume that could not go: why, and how to go on: the person's next message, which also carries a waiting plan on
// (15 Dec 2026). `after`: what the resume followed.
const notResumed = (error, after = "after the restart") =>
  `Vibe64 could not resume this turn ${after}: ${trimEnd(error)}. Send a message to go on.`;

/**
 * What follows a chat turn that an interruption ended (turnInterruptions.js): what ended it, its red entry in the
 * chat's history, and then one of two things. Cut for a planned, recoverable reason (resumesByItself: an orderly
 * restart or an update, which keeps the state, or an AI account change, once per request), the turn is resumed in the
 * same conversation, with Vibe64's note leading its message; a resume that can't be sent stops it.
 * Every other end (a crash, the AI engine's own stop, a lost connection, an overloaded service, a sign-out, a
 * usage limit, the AI's error) is not resumed, but for a usage limit's cut turn, resumed once its AI account changes or
 * its limit resets (resumeAfterLimit, F54), and a pass's turn the host cut (Vibe64 lost the engine's events, or
 * the engine's process died: passHostResume), which is resumed by itself once for its run's step: a plan's turn leaves
 * the plan waiting for the person, still on, as their Stop does, and one that asks only for a reply ends with that
 * reason in one plain message. Either way the red entry says what ended it, nothing waits to resume it, and nothing
 * starts it by itself (7 Dec 2026); the person's next message goes on. A request an earlier server left before its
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
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js), or NO_PASS_RUNS: a pass request's resumed
 *   turn hears where its run got
 * @param {import("./types.js").AssistantRoutingDecisions} dependencies.decisions the AI connection a usage limit's cut
 *   turn ran on, and the one its request would go to now (resumeAfterLimit)
 * @param {import("./types.js").SessionAgentManager} dependencies.agent whether a turn runs now
 * @param {{ schedule: (sessionId: string, conversationId: string, atMs: number) => void }} [dependencies.limitResume]
 *   the host's timer that tries resumeAfterLimit again once a usage limit's reset has come (serviceTurnLimitResume.js);
 *   none by default
 * @param {() => number} [dependencies.now] the clock a usage limit's reset is read against
 */
function createAssistantRoutingInterruptions({
  records,
  decisions,
  delivery,
  agent,
  exclusiveAfterWrites,
  serverRun,
  logger,
  passRun,
  limitResume = NO_LIMIT_RESUME,
  now = Date.now
}) {
  /**
   * A pass request's resumed turn hears its run's step from Genesis's status (26 Dec 2026): "Continue Security pass:
   * step 3 of 6 (vibe64-helper pass status)." A status that can't be read names the command alone. "" for any other.
   */
  async function passResumeLine(context, state, status) {
    const run = passRunOf(state);
    if (!run) return "";
    return passContinueLine(status !== undefined ? status : await passRun.status(context, { pass: run.pass }).catch(() => null), run);
  }

  /**
   * A pass request's turn the host cut (`hostCut`, turnCutByHost), to resume once for the run's step: the run, the
   * request's stage and Genesis's step ("" when its status can't be read), and the status it was read from; null for any
   * other turn, or one already resumed at that step (`passHostResume`), which then stops as before, for the person's next
   * message. F21, 26 Dec 2026: a Data pass turn with 20 helpers ended "Claude event processing exceeded its queue limit."
   * and sat dead for 20 minutes until the person wrote. A pass's run is Vibe64's to carry on, so such a turn is resumed
   * by itself, as a restart's is; a plain request, which only the person carries on, is not.
   */
  async function passHostResume(context, state, interruption) {
    const run = passRunOf(state);
    if (!run || interruption.hostCut !== true) return null;
    const status = await passRun.status(context, { pass: run.pass }).catch(() => null);
    const key = `${run.runId}:${state.stage || ""}:${status?.step?.n ?? ""}`;
    return state.passHostResume === key ? null : { key, status };
  }

  /**
   * The plan side of a turn Vibe64 did not resume (its engine stopped it, its resume was refused, or recovery could not
   * settle it): a request that works the plan (worksPlan) leaves the plan waiting for the person, still on
   * (records.waitForPerson, shared/planState.js), and ends, with nothing prepared, in the phase it was in. Returns
   * whether it did; a request not on a running plan ends as a chat request.
   * @param {{ summary: string, message: string }} ended the wait's short words (its `why`) and its message
   */
  async function planWaits(context, state, { summary, message }) {
    const waiting = planWaiting({ kind: "interrupted", why: summary, message });
    if (!await worksPlan(context, state) || !await records.waitForPerson(context, waiting)) return false;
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
    // The background items the run last showed, so the resumed turn's note names its helpers (helpersRunningLine).
    const running = run.backgroundItems?.length ? { backgroundItems: run.backgroundItems } : {};
    if (ended) return { key, ...ended, ...running };
    const ending = turnEnding(run, { now: now(), history: state.interruptions });
    if (!ending) return null;
    // A turn the host cut in this run (turnCutByHost), which a pass's run resumes (passHostResume).
    const hostCut = turnCutByHost(run, ending) ? { hostCut: true, ...running } : {};
    return { key, ...ending, at: new Date().toISOString(), ...hostCut };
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
   * The request's interrupted turn, not resumed: its red entry says what ended it and that it was not resumed. A plan's
   * turn leaves the plan waiting for the person, still on, with what stopped it (planWaits), as their Stop does. Any
   * other request ends, its error saying the same in one plain message; a pass request's run stays open in Genesis, and
   * the person's next message carries it on (passRequestAdmission.js carriedPassRun).
   * Either way the person's next message goes on, and nothing is scheduled.
   * Item 17 (live, 24 Dec 2026, the owner: a plan is never left working with no turn running and nothing on its way):
   * a plan's turn that had reported continue, then stopped by its engine ("The signed-in Claude account changed"), left
   * its request open with a reported step no turn's end would act on. The plan sat between its turns: no next turn, the
   * person's messages joined a turn that never came or were refused (_message_plan_between_turns), no Continue, Pause
   * or Stop, and recovery found nothing to do.
   */
  async function stopTurn(sessionId, context, state, interruption) {
    const { outcome, error, summary } = interruptionStop(interruption);
    state.interruptions = recordInterruption(state.interruptions, interruption, false).history;
    const planWaited = await planWaits(context, state, { summary, message: error });
    if (!planWaited) {
      moveRequest(state, "reply");
      state.error = error;
    }
    const limitWait = interruption.cause === INTERRUPTION_CAUSE.USAGE_LIMIT ? markLimitWait(state, interruption, planWaited) : null;
    await records.save(context, state);
    // The entry names the reset Vibe64 resumes it at, only one still to come.
    const noticed = limitWait ? { ...interruption, resetAt: limitWait.resetAt } : interruption;
    await records.writeNotice(context, state, interruptionNotice(noticed, outcome));
    logOutcome(sessionId, context, interruption, "stopped", { reason: interruption.cause });
    await countCrashTurn(interruption, false);
    if (limitWait?.resetAt) limitResume.schedule(sessionId, context.routingConversationId || "", Date.parse(limitWait.resetAt));
  }

  /**
   * F54 (27 Dec 2026: a workspace switched to another AI account twice, and its limits reset, while every turn the usage
   * limit cut waited for a person's message): the interruption just recorded is marked with what resumes its turn by
   * itself (`limitWait`): the AI connection it was cut on (its engine and connection identity), the reset still to come
   * when its engine named one (a reset already past resumes nothing: a turn cut again by the limit waits for the next
   * change or reset), and whether its plan waits with it. resumeAfterLimit resumes it once either comes.
   * @returns {{ engineId: string, connectionIdentity: string, resetAt?: string, plan?: true, detail?: string }}
   */
  function markLimitWait(state, interruption, planWaited) {
    const role = assistantWorkflowRole(state);
    const destination = state.decision ? decisions.destinations(state.decision)[role] : null;
    const resetAt = Date.parse(interruption.resetAt || "") > now() ? interruption.resetAt : "";
    const limitWait = {
      engineId: String(state.assignments?.[role]?.engineId || destination?.effectiveSelection?.engineId || ""),
      connectionIdentity: String(destination?.connectionIdentity || ""),
      ...(resetAt ? { resetAt } : {}),
      ...(planWaited ? { plan: true } : {}),
      ...(interruption.detail ? { detail: String(interruption.detail).slice(0, 500) } : {})
    };
    const entry = state.interruptions.at(-1);
    if (entry?.key === interruption.key) entry.limitWait = limitWait;
    return limitWait;
  }

  /**
   * Whether the request's AI connection changed since its usage limit cut its turn: the account its role would go to now
   * (a follow-up's, which follows the account connected now) is another than the one recorded. One its person can't use
   * now is no change.
   */
  async function connectionChanged(context, state, limitWait) {
    if (!state.decision) return false;
    const decision = await decisions.resolve(context, state, true).catch(() => null);
    const current = decision ? decisions.destinations(decision)[assistantWorkflowRole(state)]?.connectionIdentity : "";
    return Boolean(current) && current !== limitWait.connectionIdentity;
  }

  /**
   * Claims a usage limit's wait under the session's lock, as another server may claim it too: only while the saved
   * request is still the one cut (no message replaced it), the person has not stopped it, and its latest interruption
   * is still that wait. The wait goes and the interruption reads resumed, so each is resumed once.
   * @returns {Promise<Record<string, any> | null>} the claimed request, or null when another took it or it changed
   */
  async function claimLimitWait(context, sessionId, messageId, key) {
    const store = context.runtime.store;
    let claimed = null;
    await store.mutateSession(sessionId, async () => {
      const latest = await read(store, sessionId);
      const entry = limitWaitOf(latest);
      if (!entry || entry.key !== key || latest.messageId !== messageId || latest.stopped) return;
      const { limitWait: _wait, ...resumed } = entry;
      latest.interruptions = [...latest.interruptions.slice(0, -1), { ...resumed, resumedAt: new Date(now()).toISOString() }];
      await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(latest));
      claimed = latest;
    });
    return claimed;
  }

  /**
   * F54: a chat turn the AI account's usage limit cut is resumed by itself, once, when the AI connection its request
   * goes to changes (a new key, a new sign-in, another account) or the limit's reset (its engine named) has come, through
   * the one resume an orderly restart's turn takes (resumeTurn): a plain request as its own request, a pass request as
   * its pass run's step, a plan's turn as its plan's step (the plan, waiting for the person with it, goes on). Called as an
   * AI account is set, as the reset's timer fires, as a turn ends and as a server starts (serviceTurnLimitResume.js), by
   * any of them on any server: the wait is claimed under the session's lock (claimLimitWait), so it resumes once. Nothing
   * resumes while a turn runs (that turn's end tries again), while a goal holds Main chat, once a message replaced the
   * request (the person's message carried the work on), once the person stopped it, or while its plan is paused or no
   * longer waits for this. Cut again by the limit, it waits for the next change or reset.
   * @param {string} sessionId
   * @param {object} [options] the chat (a temporary chat's `conversationId`)
   * @returns {Promise<{ sessionId: string, resumed?: true, skipped?: true, reason: string }>}
   */
  async function resumeAfterLimit(sessionId, options = {}) {
    let result = { sessionId, skipped: true, reason: "not-waiting" };
    const skip = reason => {
      result = { sessionId, skipped: true, reason };
    };
    await exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      const entry = limitWaitOf(state);
      if (!entry || state.stopped || state.status !== REQUEST_ENDED || context.routingConversationTask) return;
      const goal = context.routingConversationId ? null : (await records.currentGoal(sessionId, context).catch(() => null))?.goal;
      if (assistantGoalIsActive(goal)) {
        skip("goal");
        return;
      }
      if ((await agent.sessionState(sessionId, context).catch(() => null))?.turn?.active === true) {
        skip("turn-at-work");
        return;
      }
      const { limitWait } = entry;
      const plan = limitWait.plan ? await readPlanState(context).catch(() => null) : null;
      if (limitWait.plan && (plan?.waiting?.kind !== "interrupted" || plan.on === false)) {
        skip("plan-not-waiting");
        return;
      }
      const reset = Date.parse(limitWait.resetAt || "");
      const resetCame = Number.isFinite(reset) && now() >= reset;
      const changed = !resetCame && await connectionChanged(context, state, limitWait);
      if (!resetCame && !changed) {
        if (Number.isFinite(reset)) limitResume.schedule(sessionId, context.routingConversationId || "", reset);
        skip("limit-holds");
        return;
      }
      const claimed = await claimLimitWait(context, sessionId, state.messageId, entry.key);
      if (!claimed) return;
      // The plan goes on in the phase it waited in, its flag as the person left it.
      if (plan) await records.recordPhase(context, plan.phase);
      const interruption = { key: entry.key, cause: entry.cause, at: entry.at, ...(limitWait.detail ? { detail: limitWait.detail } : {}) };
      const after = changed ? "after the AI account changed" : "after the usage limit reset";
      await resumeTurn(sessionId, context, claimed, interruption, { after, newConnection: changed });
      result = { sessionId, resumed: true, reason: changed ? "account-changed" : "limit-reset" };
    });
    return result;
  }

  /**
   * Resumes the request's turn once after an orderly restart, which keeps the state: its resume, led by the restart's
   * note (what it stopped, and to continue from the notes) or Vibe64's, is sent now as the person it ran for. A request
   * whose message never reached the AI (`unsent`) sends that message as it was left. A resume that can't be sent stops
   * the turn with why, for the person's next message; one refused because a turn is already starting in the conversation (the
   * person's message) stops nothing: the request ends as a refused step does (outcomes' settleRefusedStep), and that
   * message's turn becomes its turn (joinSteering), so a plan goes on with it.
   */
  async function resumeTurn(sessionId, context, state, interruption, { unsent = false, after = "after the restart", passStatus, newConnection = false } = {}) {
    state.interruptions = recordInterruption(state.interruptions, interruption, true).history;
    // Only a restart's resume is led by the restart's note: a turn a usage limit or the host cut was cut by that.
    const afterRestart = restartResumes(interruption.cause);
    if (!unsent) {
      const restarted = afterRestart ? await plannedRestart().resumeNote({ sessionId }) : "";
      const helpers = helpersRunningLine(interruption.backgroundItems);
      const note = restarted ? `[${restarted}${helpers ? ` ${helpers}` : ""}]` : resumeNoteForAi(interruption);
      const passLine = await passResumeLine(context, state, passStatus);
      const resumeNote = passLine ? `${note}\n\n[Vibe64: ${passLine}]` : note;
      await records.prepareFollowup(context, state, state.stage ?? null, { resumeNote });
    }
    moveRequest(state, "resume");
    delete state.error;
    await records.save(context, state);
    await records.writeNotice(context, state, interruptionNotice(interruption, "resumed", { newConnection }));
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, Boolean(state.followup));
      if (afterRestart) plannedRestart().noteResumed({ sessionId });
      logOutcome(sessionId, context, interruption, "resumed");
      await countCrashTurn(interruption, true);
    } catch (error) {
      const entry = state.interruptions.at(-1);
      if (entry) entry.resumedAt = null;
      const summary = `the turn could not be resumed ${after}`;
      const message = notResumed(error.message, after);
      if (CONVERSATION_BUSY.includes(error.code) || !await planWaits(context, state, { summary, message })) {
        moveRequest(state, "refuse");
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
        state.error = message;
      }
      await records.save(context, state);
      await records.writeNotice(context, state, interruptionNotice(interruption, "failed", { error: error.message }));
      logOutcome(sessionId, context, interruption, "resume_failed", { code: error.code, error: error.message });
      await countCrashTurn(interruption, false);
    }
  }

  /**
   * An ended turn the person did not complete: resumed after a planned, recoverable stop (resumesByItself), and a pass's turn the
   * host cut once for its run's step (passHostResume), otherwise stopped with its reason (stopTurn). A turn the person
   * stopped is theirs: a Stop that the server's end overtook gets an entry saying so. The same interruption seen
   * again (another pass, another process) decides nothing. A temporary chat's AI task, and a Main chat goal's
   * turn, are their own recovery's; this leaves them.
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
    if (resumesByItself(interruption, state.interruptions)) {
      const after = interruption.cause === INTERRUPTION_CAUSE.ACCOUNT_CHANGE ? "after the AI account changed" : undefined;
      await resumeTurn(sessionId, context, state, interruption, { after });
      return true;
    }
    // A pass's turn the host cut is resumed once for its run's step (passHostResume); cut again there, it stops.
    const hostResume = await passHostResume(context, state, interruption);
    if (!hostResume) {
      await stopTurn(sessionId, context, state, interruption);
      return true;
    }
    state.passHostResume = hostResume.key;
    const after = interruption.cause === INTERRUPTION_CAUSE.CONNECTION
      ? "after the connection to the AI was lost" : "after the AI engine stopped";
    await resumeTurn(sessionId, context, state, interruption, { after, passStatus: hostResume.status });
    return true;
  }

  /**
   * A request an earlier run left before its message reached the AI (preparing, sending, or a resume saved to send):
   * nothing duplicates it, so after an orderly restart it is sent now, and after any other end it stops with its
   * reason for the person's next message, with its red entry either way. One whose send may have arrived is checked
   * first: an accepted one is adopted (its turn's end is then read like any other), and one the AI cannot confirm either
   * way waits for the person's Check delivery, which checks again.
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
    if (resumesByItself(interruption, state.interruptions)) await resumeTurn(sessionId, context, state, interruption, { unsent: true });
    else await stopTurn(sessionId, context, state, interruption);
    return true;
  }

  /**
   * A turn an earlier run left that restart recovery could not settle on its last attempt (serviceTurnRecovery.js),
   * such as one whose sender the project no longer authorizes: unless its request has since been replaced or has
   * ended, it ends (a plan waits for the person) and its red entry says why, once. It names the run that sent it, so a
   * later restart leaves it alone until it is sent again. A Main chat goal's turn is its goal recovery's.
   * @param {{ messageId: string, error: string }} input the request recovery saw, and why it could not settle it
   * @returns {Promise<boolean>} whether it was stopped
   */
  async function stopUnrecovered(sessionId, options, { messageId, error }) {
    let stopped = false;
    await exclusiveAfterWrites(sessionId, options, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (!state || state.messageId !== messageId || state.status === REQUEST_ENDED) return;
      if (!context.routingConversationId &&
          assistantGoalIsActive((await records.currentGoal(sessionId, context).catch(() => null))?.goal)) return;
      await stopRequest(sessionId, context, state, error);
      stopped = true;
    });
    return stopped;
  }

  /**
   * Stops a turn restart recovery could not settle: its request ends with why (what was left being sent keeps its
   * delivery, so an uncertain one is checked, never sent twice), a request that carries the plan leaves the plan
   * waiting for the person instead (planWaits).
   */
  async function stopRequest(sessionId, context, state, error) {
    const ended = await serverRun.endOf(state.serverRunId || "");
    const interruption = {
      key: `${activeMessage(state).messageId || state.messageId}:${state.turnId || ""}`,
      ...(ended || { cause: INTERRUPTION_CAUSE.RESTART, at: new Date().toISOString() })
    };
    const summary = "the turn could not be resumed after the restart";
    if (!await planWaits(context, state, { summary, message: notResumed(error) })) {
      if (["routing", "sending"].includes(state.delivery)) {
        state.delivery = state.attemptedMessageId ? "uncertain" : state.followup ? "pending" : "failed";
      }
      moveRequest(state, "refuse");
      state.error = notResumed(error);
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
    resumeAfterLimit,
    resumeUnsent,
    stopUnrecovered
  });
}

export {
  createAssistantRoutingInterruptions
};
