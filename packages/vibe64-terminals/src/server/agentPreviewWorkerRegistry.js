import {
  startRegisteredBrowserWorker,
  stopRegisteredBrowserWorker,
  stopRegisteredBrowserWorkerForInput
} from "./agentPreviewBrowserWorker.js";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("./types.js").AgentPreviewCommandState} AgentPreviewCommandState */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").RunVibe64Command} RunVibe64Command */
/** @typedef {ReturnType<typeof import("./unixJsonCommand.js").createSessionCommandServers>} SessionCommandServers */
/** @typedef {import("./types.js").StopVibe64Execution} StopVibe64Execution */
/** @typedef {import("./types.js").StopVibe64OwnedExecutions} StopVibe64OwnedExecutions */

/**
 * Each session's registered Preview browser workers: registering a worker's
 * generation, running the browser's managed commands in the session's
 * project, starting and stopping workers, and tearing a session's workers and
 * command servers down.
 * @param {object} dependencies
 * @param {AgentPreviewCommandState} dependencies.state
 * @param {SessionCommandServers} dependencies.commandServers
 * @param {ProjectService} dependencies.project
 * @param {RunVibe64Command} dependencies.runManagedCommand
 * @param {StopVibe64Execution} dependencies.stopManagedExecution
 * @param {StopVibe64OwnedExecutions} dependencies.stopOwnedExecutions
 */
function createAgentPreviewWorkerRegistry({
  state,
  commandServers,
  project,
  runManagedCommand,
  stopManagedExecution,
  stopOwnedExecutions
}) {
  /**
   * The project a session's Preview command acts in: the one named (the project its control was prepared in, which a
   * command through that control carries); else the one project whose browser workers are registered for the id; else,
   * none or two projects' sessions of the id having registered some, the request's; "" when none is known (a session's
   * id is unique only in its project: the catch-up review, 23 Dec 2026, found blog's commands taking shop's project, the
   * first registered). A browser test's changes name it, because its command can arrive outside any request, as after a
   * restart.
   * @param {string} sessionId
   * @param {string} [projectSlug]
   */
  function sessionProjectSlug(sessionId, projectSlug = "") {
    const named = normalizeText(projectSlug);
    if (named) return named;
    const requested = normalizeText(currentProjectRequestContext()?.slug);
    const registered = [...new Set([...(state.browserWorkers.get(normalizeText(sessionId))?.values() || [])]
      .map(workerProjectSlug).filter(Boolean))];
    return registered.length === 1 ? registered[0] : requested;
  }

  function workerProjectSlug(descriptor) {
    return normalizeText(descriptor?.project?.slug || descriptor?.project?.name);
  }

  // Whether a worker or browser test run of project `slug` belongs to `projectSlug`'s session of the id: every one when
  // no project is named, and one of no project to every project.
  const ofProject = (slug, projectSlug) => !projectSlug || !slug || slug === projectSlug;

  /** The session's registered workers of the project, by socket path. */
  function projectWorkers(sessionId, projectSlug) {
    return new Map([...(state.browserWorkers.get(sessionId) || new Map())]
      .filter(([, descriptor]) => ofProject(workerProjectSlug(descriptor), projectSlug)));
  }

  /** The session's browser test runs of the project (one, unless no project is named). */
  function projectTestRuns(sessionId, projectSlug) {
    return [...state.browserTestRuns.values()].filter((run) => run.sessionId === sessionId && ofProject(run.projectSlug, projectSlug));
  }

  /**
   * Runs a browser test's command with the project's Env, as a suite's process gets it: its databases reach only its
   * test-data target's test database (`testData`), or none, whatever the app's generated .env says.
   * @param {object} request
   * @param {{ testData?: boolean }} [options]
   */
  async function runBrowserCommand(request, { testData = false } = {}) {
    const runtimeConfigEnv = await project.runInProjectContext(request.project.slug, () => (
      project.projectInspectionEnvironment({
        browserSuiteData: testData ? "test" : "development",
        sessionId: request.session.sessionId,
        target: "preview"
      })
    ));
    return runManagedCommand({
      ...request,
      project: { ...request.project, runtimeConfigEnv }
    });
  }

  function registerBrowserWorker(sessionId = "", descriptor = {}) {
    const normalizedSessionId = normalizeText(sessionId);
    const socketPath = normalizeText(descriptor.socketPath);
    if (!normalizedSessionId || !socketPath) {
      return false;
    }
    const sessionWorkers = state.browserWorkers.get(normalizedSessionId) || new Map();
    const existing = sessionWorkers.get(socketPath);
    const sameGeneration = normalizeText(existing?.token) === normalizeText(descriptor.token);
    if (existing && !sameGeneration) {
      for (const run of projectTestRuns(normalizedSessionId, workerProjectSlug(descriptor))) run.interrupt();
    }
    sessionWorkers.set(socketPath, {
      ...descriptor,
      executionId: sameGeneration ? normalizeText(existing?.executionId) : "",
      retiredDescriptors: sameGeneration
        ? (existing?.retiredDescriptors || [])
        : [
            ...(existing?.retiredDescriptors || []),
            ...(existing ? [existing] : [])
          ],
      sessionId: normalizedSessionId,
      socketPath
    });
    state.browserWorkers.set(normalizedSessionId, sessionWorkers);
    return true;
  }

  /**
   * Interrupts a pending browser test, stops every registered worker and
   * closes the session's command servers. Answers how many workers stopped,
   * or the first one's failure; a forgotten session keeps each worker that did
   * not stop, so the next teardown stops it again. A session's id is unique
   * only in its project: run in a project's request, it tears down that
   * project's workers and servers (and any of no project), never another
   * project's session of the same id.
   */
  async function teardownSession(sessionId = "", options = {}) {
    const { forget = false, reason = "" } = options;
    const normalizedSessionId = normalizeText(sessionId);
    const projectSlug = normalizeText(currentProjectRequestContext()?.slug);
    const pending = projectTestRuns(normalizedSessionId, projectSlug);
    for (const run of pending) run.interrupt();
    await Promise.all(pending.map((run) => run.completion));
    const registered = state.browserWorkers.get(normalizedSessionId) || new Map();
    const sessionWorkers = projectWorkers(normalizedSessionId, projectSlug);
    if (forget) {
      for (const socketPath of sessionWorkers.keys()) registered.delete(socketPath);
      if (registered.size === 0) state.browserWorkers.delete(normalizedSessionId);
    }
    let closed = 0;
    let failure = null;
    const unstopped = new Map();
    for (const [socketPath, descriptor] of sessionWorkers) {
      const result = await stopRegisteredBrowserWorker(descriptor, {
        reason,
        stopExecution: stopManagedExecution,
        stopOwnedExecutions
      });
      if (result?.ok === false) {
        failure ||= result;
        unstopped.set(socketPath, descriptor);
      } else {
        closed += 1;
      }
    }
    if (forget && unstopped.size) {
      // A generation registered meanwhile retires the one that did not stop, as registerBrowserWorker does.
      const current = state.browserWorkers.get(normalizedSessionId) || new Map();
      for (const [socketPath, descriptor] of unstopped) {
        const replacement = current.get(socketPath);
        if (replacement) replacement.retiredDescriptors = [...(replacement.retiredDescriptors || []), descriptor];
        else current.set(socketPath, descriptor);
      }
      state.browserWorkers.set(normalizedSessionId, current);
    }
    await commandServers.closeForSession(normalizedSessionId, { projectSlug });
    return failure ? { ...failure, closed } : { closed, ok: true };
  }

  function closeAllForSession(sessionId = "") {
    return teardownSession(sessionId, { forget: true, reason: "session-close" });
  }

  /**
   * Stops the session's browsers: run in a project's request, that project's (and any of no project), never another
   * project's session of the same id.
   */
  async function stopBrowsersForSession(sessionId = "") {
    const sessionWorkers = projectWorkers(normalizeText(sessionId), normalizeText(currentProjectRequestContext()?.slug));
    if (!sessionWorkers.size) return { ok: true, closed: 0 };
    let closed = 0;
    for (const descriptor of sessionWorkers.values()) {
      const result = await stopRegisteredBrowserWorker(descriptor, {
        reason: "preview-stop",
        stopExecution: stopManagedExecution,
        stopOwnedExecutions
      });
      if (result?.ok === false) return result;
      closed += 1;
    }
    // Preview owns browser processes, not the assistant's command registration.
    // Keep it usable for the next launch; session closure retires it separately.
    return { ok: true, closed };
  }

  async function releaseControlForSession(sessionId = "") {
    const result = await teardownSession(sessionId, { reason: "control-release" });
    return result.ok === false ? result : { ok: true };
  }

  function browserStart(sessionId, input) {
    return startRegisteredBrowserWorker(sessionId, input, {
      browserWorkers: state.browserWorkers,
      runCommand: runBrowserCommand,
      stopExecution: stopManagedExecution,
      stopOwnedExecutions
    });
  }

  function browserStop(sessionId, input) {
    return stopRegisteredBrowserWorkerForInput(sessionId, input, {
      browserWorkers: state.browserWorkers,
      stopExecution: stopManagedExecution,
      stopOwnedExecutions
    });
  }

  return Object.freeze({
    browserStart,
    browserStop,
    closeAllForSession,
    registerBrowserWorker,
    releaseControlForSession,
    runBrowserCommand,
    sessionProjectSlug,
    stopBrowsersForSession
  });
}

export {
  createAgentPreviewWorkerRegistry
};
