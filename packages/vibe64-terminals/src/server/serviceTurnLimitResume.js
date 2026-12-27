/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("./types.js").AssistantRouting} AssistantRouting */
/** @typedef {import("./types.js").SessionConversations} SessionConversations */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { openProjectRuntimeRecords } from "./serviceSessionAccess.js";
import { LIMIT_RESET_MARGIN_MS } from "./serviceGoalLimitReset.js";
import { limitWaitOf } from "./turnInterruptions.js";

/**
 * F54: the host's side of resuming the chat turns an AI account's usage limit cut (assistantRoutingInterruptions.js
 * resumeAfterLimit, which decides and claims each under the session's lock, so a turn resumes once whoever asks):
 * - `schedule`: one timer per chat, in this server, that asks again a minute after the limit's reset (as a goal's
 *   continuation waits, LIMIT_RESET_MARGIN_MS, so a clock slightly ahead of the AI's does not meet the limit again);
 * - `sweep`: every open session's Main chat and temporary chats whose saved request waits at a usage limit are asked
 *   again, as an AI account is set (vibe64-accounts tells it) and as a server starts, which also schedules again the
 *   resets the previous server's timers were waiting for: the wait itself is in the shared session store.
 * The saved request each listing carries rules every other chat out without taking a lock.
 * @param {ServiceState} state the service's state: its shutdown, and its lifecycle, which keeps this for shutdown
 * @param {() => { logger: RuntimeLogger, project: ProjectService, sessionAccess: ServiceSessionAccess,
 *   assistantContext: ServiceAssistantContext, mainChatRouting: AssistantRouting, sessionConversations: SessionConversations }}
 *   openChats the open projects' chats (service.js), read when first used: Main chat's routing and the temporary chats are
 *   made after this, with it
 * @param {() => number} [now]
 */
function createServiceTurnLimitResume(state, openChats, now = Date.now) {
  /** @type {Map<string, { at: number, timer: NodeJS.Timeout }>} */
  const timers = new Map();

  const warn = (error, fields, message) => logOperationalEvent(openChats().logger, "warn", {
    component: "vibe64.turn_resume",
    event: "vibe64.turn_resume.limit_resume_failed",
    code: error?.code,
    error: error?.message,
    ...fields
  }, message);

  /** Asks the chat's routing to resume its turn the usage limit cut, and logs one it resumed. */
  async function resumeChat(projectSlug, sessionId, conversationId) {
    const result = conversationId
      ? await openChats().sessionConversations.resumeLimitedTemporaryTurn(sessionId, { conversationId })
      : await openChats().mainChatRouting.resumeAfterLimit(sessionId, {});
    if (result?.resumed) {
      logOperationalEvent(openChats().logger, "warn", {
        component: "vibe64.turn_resume",
        event: "vibe64.turn_resume.limit_resumed",
        projectSlug,
        sessionId,
        ...(conversationId ? { conversationId } : {}),
        reason: result.reason
      }, "A turn its AI account's usage limit cut was resumed.");
    }
    return result;
  }

  /**
   * Starts, or keeps, the timer that asks a chat again once its usage limit has reset. Called inside the chat's project.
   * @param {string} sessionId
   * @param {string} conversationId "" for Main chat
   * @param {number} resetAt the reset, in epoch milliseconds
   */
  function schedule(sessionId, conversationId, resetAt) {
    if (state.lifecycle.closing || !Number.isFinite(resetAt)) return;
    const { project, sessionAccess } = openChats();
    const projectSlug = sessionAccess.projectRuntimeContext().projectSlug;
    const key = JSON.stringify([projectSlug, sessionId, conversationId]);
    const at = resetAt + LIMIT_RESET_MARGIN_MS;
    if (timers.get(key)?.at === at) return;
    clearTimeout(timers.get(key)?.timer);
    const timer = setTimeout(() => {
      if (timers.get(key)?.timer !== timer || state.lifecycle.closing) return;
      timers.delete(key);
      state.trackShutdownWork(project.runInProjectContext(projectSlug, () => resumeChat(projectSlug, sessionId, conversationId))
        .catch(error => warn(error, { projectSlug, sessionId, conversationId }, "A turn its usage limit cut could not be resumed at the limit's reset.")));
    }, Math.max(0, at - now()));
    timer.unref();
    timers.set(key, { at, timer });
  }

  /** Asks each chat of a listed session whose saved request waits at a usage limit. */
  async function sweepSession(projectSlug, session) {
    const { sessionId } = session;
    if (limitWaitOf(assistantRoutingRequestForDisplay(session.metadata))) await resumeChat(projectSlug, sessionId, "");
    const context = await openChats().assistantContext.assistantSessionOptions(sessionId);
    for (const record of await context.runtime.store.listSessionConversations(sessionId)) {
      if (record.state === "closing" || record.task || !limitWaitOf(assistantRoutingRequestForDisplay(record.routingMetadata))) continue;
      await resumeChat(projectSlug, sessionId, record.conversationId);
    }
  }

  async function listProjects() {
    const listed = await openChats().project.listProjects();
    if (listed?.ok === false) throw new Error(listed.error || "The projects could not be listed.");
    return listed;
  }

  /**
   * Visits every open session of every open project, inside its project: as an AI account is set, and as a server
   * starts. Its work is tracked, so shutdown waits for a resume it began.
   * @param {{ projects: Array<{ slug: string }>, sessions: Map<string, Array<Record<string, any>>> }} [listing] the open
   *   projects and each one's open sessions as the server start's turn recovery listed them just before
   *   (serviceTurnRecovery.js), so the start lists them once; a project it could not list is listed here
   * @returns {Promise<void>}
   */
  function sweep(listing) {
    if (state.lifecycle.closing) return Promise.resolve();
    const { project, sessionAccess } = openChats();
    return state.trackShutdownWork((async () => {
      const openProjects = listing ? listing.projects : openProjectRuntimeRecords(await listProjects());
      for (const projectRecord of openProjects) {
        if (state.lifecycle.closing) return;
        const projectSlug = projectRecord.slug;
        await project.runInProjectContext(projectSlug, async () => {
          const sessions = listing?.sessions.get(projectSlug) ?? await sessionAccess.listOpenProjectRuntimeSessions();
          for (const session of sessions) {
            if (state.lifecycle.closing) return;
            await sweepSession(projectSlug, session)
              .catch(error => warn(error, { projectSlug, sessionId: session.sessionId }, "A session's turns its usage limit cut could not be resumed."));
          }
        }).catch(error => warn(error, { projectSlug }, "A project's turns its usage limit cut could not be read."));
      }
    })().catch(error => warn(error, {}, "The turns a usage limit cut could not be read.")));
  }

  /** Shutdown cancels every timer; the next server's sweep schedules them again. */
  function close() {
    for (const { timer } of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  const service = Object.freeze({
    schedule,
    sweep,
    close
  });
  // Shutdown cancels its timers (serviceShutdown.js).
  state.lifecycle.turnLimitResume = service;
  return service;
}

export { createServiceTurnLimitResume };
