import { vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";

const NO_OTHER_SESSION =
  "Fix it with AI for this archive runs in another open session. Start one with New session, then choose Fix it with AI here again.";

/**
 * Fix it with AI for a session its archive keeps closed: the closed session has no AI of its own, so the fix starts
 * as an AI task of another open session of the project (one whose archive has not stopped), which is then selected
 * with the task's window open. Once the server has started the task, the result says so even if its window cannot open.
 * @param {object} options
 * @param {string} options.sessionId the closed session
 * @param {Array<{ sessionId: string, archiving?: boolean, archiveError?: string }>} options.sessions the listed sessions
 * @param {string} options.sessionsApiPath
 * @param {(path: string, options: object) => Promise<{ task: { id: string } }>} options.request
 * @param {(sessionId: string) => void} options.selectSession
 * @param {(taskId: string) => Promise<void>} options.openTask opens the selected session's task window
 * @returns {Promise<{ ok: boolean, error?: string, sessionId?: string }>}
 */
async function startClosedArchiveFix({ sessionId, sessions, sessionsApiPath, request, selectSession, openTask }) {
  const host = sessions.find((session) => session.sessionId !== sessionId && !session.archiving && !session.archiveError);
  if (!host) return { ok: false, error: NO_OTHER_SESSION };
  let task;
  try {
    ({ task } = await request(vibe64SessionPath(sessionsApiPath, host.sessionId, "/ai-tasks"), {
      method: "POST",
      body: { kind: "session-archive", input: { sessionId } }
    }));
  } catch (error) {
    return { ok: false, error: String(error?.message || "Fix it with AI could not start.") };
  }
  // The task runs from here on: a window that fails to open must not say it did not start, which would send the person
  // to start it again. The session now selected shows the task in its AI task tray, which opens the window.
  selectSession(host.sessionId);
  try {
    await openTask(task.id);
  } catch {
    // The window stays closed; the task goes on.
  }
  return { ok: true, sessionId: host.sessionId };
}

export { NO_OTHER_SESSION, startClosedArchiveFix };
