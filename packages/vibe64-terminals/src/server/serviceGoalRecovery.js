/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { openProjectRuntimeRecords } from "./serviceSessionAccess.js";
import { logRecoveryPass, logRecoveryResults } from "./serviceTurnRecovery.js";

// After a restart the AI can still be busy or slow to start, so a pass that
// could not continue every goal runs again after each of these delays. A goal
// continued at its usage limit's reset that cannot continue waits them too.
const GOAL_RECOVERY_RETRY_DELAYS_MS = Object.freeze([30_000, 2 * 60_000, 10 * 60_000]);

/**
 * Restart recovery of the open projects' active goals, which continues saved
 * intent and never repairs history.
 * @param {object} dependencies
 * @param {ServiceState} dependencies.state
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceAssistantContext} dependencies.assistantContext
 * @param {(sessionId: string) => Promise<object>} dependencies.recoverSessionGoal Continues one session's goal, or says why not.
 * @param {(session: object) => any} dependencies.readGoalIntent
 * @param {(sessionId: string, context: object, change: (latest: any) => any) => Promise<unknown>} dependencies.changeGoalIntent
 * @param {(sessionId: string, context: object, intent: object, error: string) => Promise<void>} dependencies.stopUnrecoverableGoal
 *   Writes the red entry of a goal the last pass stopped.
 * @param {(sessionId: string, context: object, intent: object, error: Error) => Promise<boolean>} dependencies.waitForAccountAfterRestart
 *   Leaves a goal its AI account refused waiting for an account its person can use (serviceGoalAccountWait.js), saying
 *   whether it was that.
 */
function createServiceGoalRecovery({
  state,
  logger,
  project,
  sessionAccess,
  assistantContext,
  recoverSessionGoal,
  readGoalIntent,
  changeGoalIntent,
  stopUnrecoverableGoal,
  waitForAccountAfterRestart
}) {
  /**
   * One pass over the open projects' goals. This is continuation of saved
   * intent, never history repair; a goal this server already continued is skipped.
   * The last pass stops a goal it could not continue: its intent ends, so no
   * later restart tries it again unseen, and its error and red entry say why and
   * that the person's Continue carries it on. One its AI account refused instead waits for an
   * account its person can use, which continues it once it is set. A goal the server
   * before still runs is left to it, its intent kept; after the last pass its error
   * says to choose Continue if it does not carry on, never that Vibe64 tries again.
   * @param {boolean} retrying Whether another pass follows a failure.
   */
  async function recoverGoalsPass(retrying) {
    const results = [];
    const reportFailure = (error, target) => {
      const result = { ...target, ok: false, code: error.code, error: error.message };
      results.push(result);
      logOperationalEvent(logger, "warn", {
        ...result,
        event: "vibe64.agent_goal.recovery_failed",
        component: "vibe64.agent_goal"
      }, "An active goal needs attention after server restart.");
    };
    /**
     * A failure names its project and the person who set the goal: session
     * IDs repeat across projects, so the operator needs both.
     */
    const recoverCurrentProject = async projectSlug => {
      for (const session of await sessionAccess.listOpenProjectRuntimeSessions()) {
        if (state.lifecycle.closing) break;
        try {
          // The intent the listing carries rules out a session with no active goal without reading it again.
          const listed = readGoalIntent(session);
          if (!listed?.active) {
            results.push({ projectSlug, sessionId: session.sessionId, skipped: true, reason: "no-active-goal" });
            continue;
          }
          results.push({ projectSlug, ...await recoverSessionGoal(session.sessionId) });
        } catch (error) {
          let actor = "";
          try {
            actor = String(readGoalIntent(session)?.actor?.username || "");
          } catch { /* An unreadable intent names no one. */ }
          const stops = !retrying && error.code !== "vibe64_goal_previous_server_running";
          const reason = String(error.message || "Recovery could not be verified.").slice(0, 500);
          // What follows: the person's Continue (stopped), another pass, or, left to the server that still runs it
          // after the last pass, the person's Continue should it not carry on.
          const next = stops ? " Choose Continue to try again." : retrying ? " Vibe64 tries again shortly." :
            " Choose Continue if the goal does not carry on.";
          let stopped = null;
          let waiting = false;
          try {
            const context = await assistantContext.assistantSessionOptions(session.sessionId);
            const expected = readGoalIntent(session);
            waiting = stops && await waitForAccountAfterRestart(session.sessionId, context, expected, error);
            if (!waiting) {
              await changeGoalIntent(session.sessionId, context, latest => {
                if (!latest?.active || (latest.id !== expected?.id && latest.restartOf !== expected?.id)) return null;
                stopped = stops ? latest : null;
                return {
                  ...latest,
                  ...(stops ? { active: false } : {}),
                  error: `Goal continuation after restart failed: ${reason}${next}`
                };
              });
            }
            if (stopped) await stopUnrecoverableGoal(session.sessionId, context, stopped, reason);
          } catch { /* The original recovery failure remains visible in the operational log. */ }
          const target = { projectSlug, sessionId: session.sessionId, ...(actor ? { actor } : {}) };
          if (waiting) {
            results.push({ ...target, waiting: true });
            continue;
          }
          reportFailure(error, { ...target, ...(stopped ? { stopped: true } : {}) });
          if (stopped) {
            logOperationalEvent(logger, "warn", {
              ...target,
              event: "vibe64.agent_goal.recovery_stopped",
              component: "vibe64.agent_goal",
              code: error.code
            }, "A goal no attempt after the restart could continue was stopped; the person's Continue carries it on.");
          }
        }
      }
    };
    const listed = await project.listProjects();
    if (listed?.ok === false) throw new Error(listed.error || "Goal recovery could not list projects.");
    const openProjects = openProjectRuntimeRecords(listed);
    logRecoveryPass(
      logger,
      "vibe64.agent_goal",
      "recovery_started",
      { retrying, openProjects: openProjects.map(record => record.slug) },
      "Vibe64 is checking the open projects for goals the previous server was running."
    );
    for (const projectRecord of openProjects) {
      if (state.lifecycle.closing) break;
      try {
        await project.runInProjectContext(projectRecord.slug, () => recoverCurrentProject(projectRecord.slug));
      } catch (error) {
        reportFailure(error, { projectSlug: projectRecord.slug });
      }
    }
    logRecoveryResults(logger, "vibe64.agent_goal", results, result => result.reason === "no-active-goal");
    return { ok: results.every(result => result.ok !== false), results };
  }

  /**
   * Run once per daemon after all host admission and execution facilities are
   * configured. A goal it could not continue is tried again after each retry
   * delay; every pass skips a goal this server already continued, so none is
   * sent twice, and shutdown cancels the next pass.
   */
  function recoverActiveGoals({ retryDelaysMs = GOAL_RECOVERY_RETRY_DELAYS_MS } = {}) {
    if (state.lifecycle.goalRecovery) return state.lifecycle.goalRecovery;
    const retryAfter = (failed, delays) => {
      if (!failed || !delays.length || state.lifecycle.closing) return;
      const [delay, ...later] = delays;
      state.lifecycle.goalRecoveryTimer = setTimeout(() => {
        if (state.lifecycle.closing) return;
        state.lifecycle.goalRecoveryRetry = recoverGoalsPass(later.length > 0).then(result => retryAfter(!result.ok, later), error => {
          logOperationalEvent(logger, "warn", {
            component: "vibe64.agent_goal",
            event: "vibe64.agent_goal.recovery_failed",
            code: error.code,
            error: error.message
          }, "Active goals could not be recovered after server restart.");
          retryAfter(true, later);
        });
      }, delay);
      state.lifecycle.goalRecoveryTimer.unref();
    };
    state.lifecycle.goalRecovery = recoverGoalsPass(retryDelaysMs.length > 0);
    state.lifecycle.goalRecovery.then(result => retryAfter(!result.ok, retryDelaysMs), () => retryAfter(true, retryDelaysMs));
    return state.lifecycle.goalRecovery;
  }

  return recoverActiveGoals;
}

export {
  GOAL_RECOVERY_RETRY_DELAYS_MS,
  createServiceGoalRecovery
};
