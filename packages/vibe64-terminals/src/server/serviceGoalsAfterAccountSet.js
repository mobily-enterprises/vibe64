/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("./types.js").ServiceGoals} ServiceGoals */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { openProjectRuntimeRecords } from "./serviceSessionAccess.js";
import { goalWaitsForAccount } from "./serviceGoalAccountWait.js";

/**
 * The Main chat goals an AI account stopped while they ran (signed out, or switched to an account their person couldn't
 * use), continued once an AI account is set: every open session whose goal waits for an account (goalWaitsForAccount)
 * is told to continue it, through the goal's own resume as the person who set it (serviceGoalAccountWait.js). The saved
 * intent rules every other session out without taking a lock; under the goal's lock it checks again, so each continues
 * once however many events, passes or servers reach it. A chat's request is never continued here: an interrupted
 * request waits for the person's next message (assistantRoutingInterruptions.js).
 * @param {object} dependencies
 * @param {ServiceState} dependencies.state
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceAssistantContext} dependencies.assistantContext
 * @param {ServiceGoals} dependencies.goals
 */
function createServiceGoalsAfterAccountSet({ state, logger, project, sessionAccess, assistantContext, goals }) {
  const warn = (error, fields, message) => logOperationalEvent(logger, "warn", {
    component: "vibe64.turn_resume",
    event: "vibe64.turn_resume.account_set_failed",
    code: error?.code,
    error: error?.message,
    ...fields
  }, message);

  /** Continues a session's goal that waits for an account; one that fails is reported. */
  async function continueSession(projectSlug, sessionId) {
    const context = await assistantContext.assistantSessionOptions(sessionId);
    if (!goalWaitsForAccount(goals.readGoalIntent(context.session))) return;
    const fields = { projectSlug, sessionId, goal: true };
    try {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.turn_resume",
        event: "vibe64.turn_resume.account_set",
        ...fields,
        ...await goals.continueGoalAfterAccountSet(sessionId)
      }, "A goal its AI account stopped, after an AI account was set.");
    } catch (error) {
      warn(error, fields, "A goal its AI account stopped could not be continued; the person's Continue carries it on.");
    }
  }

  /**
   * Visits every open session of every open project, inside its project. Started by an AI account being set; its work
   * is tracked, so shutdown waits for a resume it began.
   * @returns {Promise<void>}
   */
  function continueGoalsAfterAccountSet() {
    if (state.lifecycle.closing) return Promise.resolve();
    return state.trackShutdownWork((async () => {
      const listed = await project.listProjects();
      if (listed?.ok === false) throw new Error(listed.error || "The projects could not be listed.");
      for (const projectRecord of openProjectRuntimeRecords(listed)) {
        if (state.lifecycle.closing) return;
        const projectSlug = projectRecord.slug;
        await project.runInProjectContext(projectSlug, async () => {
          for (const session of await sessionAccess.listOpenProjectRuntimeSessions()) {
            if (state.lifecycle.closing) return;
            await continueSession(projectSlug, session.sessionId)
              .catch(error => warn(error, { projectSlug, sessionId: session.sessionId }, "A session's goal could not be read after an AI account was set."));
          }
        }).catch(error => warn(error, { projectSlug }, "A project's goals could not be read after an AI account was set."));
      }
    })().catch(error => warn(error, {}, "The goals could not be read after an AI account was set.")));
  }

  return continueGoalsAfterAccountSet;
}

export { createServiceGoalsAfterAccountSet };
