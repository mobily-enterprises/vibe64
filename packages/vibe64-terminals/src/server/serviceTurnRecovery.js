/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("./types.js").AssistantRouting} AssistantRouting */
/** @typedef {import("./types.js").SessionConversations} SessionConversations */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

import { setTimeout as delay } from "node:timers/promises";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { openProjectRuntimeRecords } from "./serviceSessionAccess.js";
import { sessionHasActiveAgentRun } from "./serviceSessionRecords.js";
import { planChecking } from "./assistantWorkPlan.js";
import { passWaitsForFixChecks } from "./passCheckWake.js";
import { passZapClaimed } from "./passConversationZap.js";
import { passChecking } from "./passCheckState.js";

// How long the recovery waits before its one more try of the chats its first try could not settle: at boot the AI
// engine may not be ready yet, or the server before still stopping (7 Dec 2026: one failed try after an orderly
// restart stopped the plan).
const RECOVERY_RETRY_MS = 5_000;

/**
 * A recovery pass's start, in the operational log. Production logs at warn, and a restart's recovery is what an
 * operator reads after an incident, so its lines are warnings: a pass that found nothing says so too.
 */
function logRecoveryPass(logger, component, event, fields, message) {
  logOperationalEvent(logger, "warn", { component, event: `${component}.${event}`, ...fields }, message);
}

/**
 * A pass's outcome for each session that had something to recover, then its totals and each session it skipped, with
 * why, so an operator reads why a session was not resumed.
 * @param {RuntimeLogger} logger
 * @param {string} component
 * @param {Array<Record<string, any>>} results
 * @param {(result: Record<string, any>) => boolean} nothingToDo the results that only count
 */
function logRecoveryResults(logger, component, results, nothingToDo) {
  const totals = {};
  for (const result of results) {
    const outcome = result.ok === false ? "failed" : Object.keys(result).find(name =>
      result[name] === true && !["ok"].includes(name)) || "checked";
    totals[outcome] = (totals[outcome] || 0) + 1;
    if (result.ok === false || nothingToDo(result)) continue;
    const reason = result.reason ? ` (${result.reason})` : "";
    logRecoveryPass(logger, component, "recovery_outcome", { ...result, outcome }, `After the restart: ${outcome}${reason}.`);
  }
  logRecoveryPass(
    logger,
    component,
    "recovery_finished",
    {
      sessions: results.length,
      totals,
      skipped: results.filter(result => result.skipped === true).map(({ projectSlug, sessionId, chat, reason }) =>
        ({ projectSlug, sessionId, ...(chat ? { chat } : {}), reason }))
    },
    "Vibe64 finished checking for work the previous server was running."
  );
}

/**
 * Whether a chat's request was at work when an earlier server ended: being sent, or its turn running, and the person
 * had not stopped it. A request that waits (stopped with a reason, or for the person's answer) is the person's: no
 * restart starts it.
 * @param {Record<string, string> | undefined} metadata the chat's routing metadata
 */
function requestWasWorking(metadata) {
  const request = assistantRoutingRequestForDisplay(metadata || {});
  if (!request || request.stopped === true) return false;
  return request.status === "working" && ["accepted", "pending", "sending", "routing", "uncertain"].includes(request.delivery);
}

/**
 * Whether a session's Main chat was at work when an earlier server ended: its request, or an agent run that still
 * says it is working, unless restart recovery stopped that request and it has not been sent again since
 * (assistantRoutingInterruptions.js stopUnrecovered).
 * @param {{ metadata?: Record<string, string>, agentRuns?: object[] }} session
 */
function sessionWasWorking(session) {
  const request = assistantRoutingRequestForDisplay(session.metadata || {});
  if (request?.serverRunId && request.recoveryStopped === request.serverRunId) return false;
  return requestWasWorking(session.metadata) || sessionHasActiveAgentRun(session);
}

/**
 * The restart recovery of the open projects' chat turns, one pass as the server starts: each Main chat and temporary
 * chat whose AI was at work when the previous server ended is reconciled now, instead of when someone next opens it,
 * as the person it ran for (the request's sender). Reconciliation stops what is left of the old turn and ends it;
 * routing then writes the red entry and either resumes the turn once (an orderly restart keeps the state) or stops it
 * with its reason (assistantRoutingInterruptions.js). Its stale "working" state, which Save, Update and the session
 * list read, ends with it. A chat that was not at work is left as it is. A temporary chat that holds an AI task is its
 * task's to continue (vibe64-ai-tasks), and a goal's turn its goal recovery's. A turn the pass can't settle, such as
 * one whose sender the project no longer authorizes, is tried once more after a short wait (`retryAfterMs`), then
 * stopped: it waits for Continue with its red entry saying why, once, so no later restart tries it again unseen. A
 * turn the server before still runs at that second try is left to it, and to the chat's own reconcile when someone
 * opens it.
 * @param {object} dependencies
 * @param {ServiceState} dependencies.state
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceAssistantContext} dependencies.assistantContext
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.ensureAgentSession
 * @param {AssistantRouting} dependencies.mainChatRouting Main chat's routing: it stops a turn the pass could not settle
 * @param {SessionConversations} dependencies.sessionConversations the temporary chats: their reconciliation, and the
 *   same stop
 * @param {import("./types.js").ServerRun} dependencies.serverRun
 * @param {number} [dependencies.retryAfterMs] the wait before the one more try
 */
function createServiceTurnRecovery({
  state,
  logger,
  project,
  sessionAccess,
  assistantContext,
  ensureAgentSession,
  mainChatRouting,
  sessionConversations,
  serverRun,
  retryAfterMs = RECOVERY_RETRY_MS
}) {
  /** Stops a chat's turn the pass could not settle ("" is Main chat). */
  const stopUnrecoveredTurn = (sessionId, conversationId, input) => (conversationId
    ? sessionConversations.stopUnrecoveredTemporaryTurn(sessionId, { conversationId }, input)
    : mainChatRouting.stopUnrecovered(sessionId, {}, input));

  async function actorFor(request) {
    const sender = request?.submittedBy || null;
    return sender
      ? state.assistantRuntime.authorizeProjectMessage(sender, sessionAccess.projectRuntimeContext().projectSlug)
      : null;
  }

  /**
   * A request an earlier server still running sent is that server's: the chat's own reconcile settles it later. Only
   * the first try is tried again, so the message promises no further try.
   */
  async function stillRunning(request) {
    if (await serverRun.isRunning(request?.serverRunId || "")) {
      throw Object.assign(
        new Error("The server that sent this turn is still stopping."),
        { code: "vibe64_turn_previous_server_running" }
      );
    }
  }

  /**
   * A chat's second try failed: it is reported and stopped, unless the server before still runs it.
   * @returns {Promise<Record<string, any>>} its result row
   */
  async function failedTwice(sessionId, chat, request, error) {
    const stops = error?.code !== "vibe64_turn_previous_server_running";
    const stopped = stops && await stopUnrecoveredTurn(sessionId, chat === "main" ? "" : chat, {
      messageId: request?.messageId || "",
      error: String(error?.message || "The turn could not be recovered.").slice(0, 500)
    }).catch(() => false);
    return { sessionId, chat, ok: false, code: error?.code, error: error?.message, ...(stopped ? { stopped: true } : {}) };
  }

  /**
   * Settles each chat of a session whose turn was at work, as the person it ran for. A chat its first try cannot
   * settle is left for the pass's one more try (`retry`), while the session's other chats go on.
   * @param {string} sessionId
   * @param {(retry: { sessionId: string, chat: string, request: object | null, attempt: () => Promise<object> }) => void} retry
   */
  async function recoverSessionTurns(sessionId, retry) {
    const context = await assistantContext.assistantSessionOptions(sessionId);
    const session = context.session;
    if (sessionIsClosing(session) || session.status === VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
        session.status === VIBE64_SESSION_STATUS.ARCHIVED) {
      return [{ sessionId, skipped: true, reason: "session-not-open" }];
    }
    const results = [];
    let retried = false;
    // reconcile's result is what it did, or nothing when it reconciled the chat.
    const recover = async (chat, request, reconcile) => {
      const attempt = async () => {
        await stillRunning(request);
        return { sessionId, chat, ...(await reconcile(await actorFor(request)) || { reconciled: true }) };
      };
      try {
        results.push(await attempt());
      } catch {
        retry({ sessionId, chat, request, attempt });
        retried = true;
      }
    };
    // One chat at work is reconciled, which resumes or stops its turn; any other is left as it is.
    const settle = (chat, request, working, reconcile) => (working ? recover(chat, request, reconcile) : undefined);
    // A plan or a pass left Checking is visited too, whatever its request says: a message may have replaced the check's
    // request (E81), and the chat's reconcile runs that check again after an orderly restart, or stops it after a crash.
    // 26 Dec 2026: a pass's final check, its AI idle, sat Checking after a restart until a person carried it on. So is a
    // pass that waited for fix checks: a check the server before left running ends, and the pass is carried on
    // (passCheckWake.js). So is a pass whose conversation's zap an editor claimed and never carried on: the zap is
    // finished and the pass carried on (passConversationZap.js).
    const mainWorking = sessionWasWorking(session) || passWaitsForFixChecks(session) || passZapClaimed(session) ||
      await planChecking(context) || await passChecking(context);
    await settle("main", assistantRoutingRequestForDisplay(session.metadata), mainWorking, async actor => {
      const result = await ensureAgentSession(sessionId, actor ? { vibe64User: actor } : {});
      if (result?.ok === false) {
        throw Object.assign(new Error(result.error || "The session's AI could not be reconciled."), { code: result.code });
      }
    });
    for (const record of await context.runtime.store.listSessionConversations(sessionId)) {
      if (record.state === "closing" || record.task) continue;
      const { conversationId, routingMetadata } = record;
      const request = assistantRoutingRequestForDisplay(routingMetadata);
      await settle(conversationId, request, requestWasWorking(routingMetadata), async actor => {
        await sessionConversations.reconcileTemporaryConversation(sessionId, { conversationId, ...(actor ? { vibe64User: actor } : {}) });
      });
    }
    return results.length || retried ? results : [{ sessionId, skipped: true, reason: "nothing-working" }];
  }

  async function recoverTurnsPass() {
    const results = [];
    const reportFailure = result => {
      results.push(result);
      logOperationalEvent(logger, "warn", {
        ...result,
        event: "vibe64.turn_resume.recovery_failed",
        component: "vibe64.turn_resume"
      }, "A turn interrupted by the previous server needs attention after restart.");
    };
    const failure = (error, target) => ({ ...target, ok: false, code: error?.code, error: error?.message });
    const listed = await project.listProjects();
    if (listed?.ok === false) throw new Error(listed.error || "Turn recovery could not list projects.");
    const openProjects = openProjectRuntimeRecords(listed);
    // What this pass listed, which the usage-limit sweep that follows it at server start reads instead of listing again
    // (serviceTurnLimitResume.js).
    const listing = { projects: openProjects, sessions: new Map() };
    // The chats the first try could not settle, each tried once more after one wait.
    const retries = [];
    logRecoveryPass(logger, "vibe64.turn_resume", "recovery_started", {
      serverRunId: serverRun.id, openProjects: openProjects.map(record => record.slug)
    }, "Vibe64 is checking the open projects for AI turns the previous server was running.");
    for (const projectRecord of openProjects) {
      if (state.lifecycle.closing) break;
      try {
        await project.runInProjectContext(projectRecord.slug, async () => {
          const sessions = await sessionAccess.listOpenProjectRuntimeSessions();
          listing.sessions.set(projectRecord.slug, sessions);
          for (const session of sessions) {
            if (state.lifecycle.closing) break;
            try {
              const retry = (entry) => retries.push({ projectSlug: projectRecord.slug, ...entry });
              for (const result of await recoverSessionTurns(session.sessionId, retry)) {
                const row = { projectSlug: projectRecord.slug, ...result };
                if (row.ok === false) reportFailure(row);
                else results.push(row);
              }
            } catch (error) {
              reportFailure(failure(error, { projectSlug: projectRecord.slug, sessionId: session.sessionId }));
            }
          }
        });
      } catch (error) {
        reportFailure(failure(error, { projectSlug: projectRecord.slug }));
      }
    }
    if (retries.length && !state.lifecycle.closing) {
      // Shutdown ends the wait, and with it the pass.
      await delay(retryAfterMs, undefined, { signal: state.shutdownSignal?.signal }).catch(() => {});
    }
    for (const { projectSlug, sessionId, chat, request, attempt } of retries) {
      if (state.lifecycle.closing) break;
      try {
        await project.runInProjectContext(projectSlug, async () => {
          try {
            results.push({ projectSlug, ...await attempt() });
          } catch (error) {
            reportFailure({ projectSlug, ...await failedTwice(sessionId, chat, request, error) });
          }
        });
      } catch (error) {
        reportFailure(failure(error, { projectSlug, sessionId }));
      }
    }
    logRecoveryResults(logger, "vibe64.turn_resume", results, result => result.reason === "nothing-working");
    return { ok: results.every(result => result.ok !== false), results, listing };
  }

  /**
   * Run once per server after every feature has booted, beside goal recovery: one pass, whose one more try of the chats
   * it could not settle is its own end, and which nothing repeats.
   * Shutdown stops it between sessions.
   */
  function recoverInterruptedTurns() {
    if (!state.lifecycle.turnRecovery) state.lifecycle.turnRecovery = recoverTurnsPass();
    return state.lifecycle.turnRecovery;
  }

  return recoverInterruptedTurns;
}

export {
  createServiceTurnRecovery,
  logRecoveryPass,
  logRecoveryResults,
  requestWasWorking,
  sessionWasWorking
};
