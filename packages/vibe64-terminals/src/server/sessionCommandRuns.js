/**
 * The running commands of each session's agent, each cancelled by its caller's signal or by the session's close. A
 * session's id is unique only within its project, so each run is kept with the project its command server was prepared
 * in: a close cancels its own project's runs, and runs whose project is unknown, never another project's session's of
 * the same id (as the session's command servers close, unixJsonCommand.js closeForSession). A close that knows no
 * project cancels every run of that id.
 */
function createSessionCommandRuns() {
  /** @type {Set<{ sessionId: string, projectSlug: string, abortController: AbortController }>} */
  const runs = new Set();

  /**
   * A command run of the session's: its signal aborts when the caller's does or the session closes; end() forgets it.
   * @param {string} sessionId
   * @param {AbortSignal} [signal]
   * @param {string} [projectSlug] the project the session's command server was prepared in
   */
  function track(sessionId, signal, projectSlug = "") {
    const run = {
      sessionId: String(sessionId || ""),
      projectSlug: String(projectSlug || ""),
      abortController: new AbortController()
    };
    runs.add(run);
    const abort = () => run.abortController.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return {
      signal: run.abortController.signal,
      end() {
        signal?.removeEventListener("abort", abort);
        runs.delete(run);
      }
    };
  }

  /**
   * Cancels every command the session is running in its project.
   * @param {string} sessionId
   * @param {string} [projectSlug] the closing session's project; without one, every run of that id
   */
  function cancelSession(sessionId, projectSlug = "") {
    const id = String(sessionId || "");
    const slug = String(projectSlug || "");
    for (const run of [...runs]) {
      if (run.sessionId !== id || (slug && run.projectSlug && run.projectSlug !== slug)) continue;
      runs.delete(run);
      run.abortController.abort();
    }
  }

  return Object.freeze({
    cancelSession,
    track
  });
}

export { createSessionCommandRuns };
