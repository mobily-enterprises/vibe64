import { createLaunchPreviewProxyRegistry } from "./launchPreviewProxy.js";
import { createSharedOperations } from "@local/vibe64-core/server/keyedOperations";
import { NO_PREVIEW_LAUNCH_HOST } from "./previewLaunchHost.js";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

/**
 * Each session's browser test run, by project and session (projectSessionKey): a session's id is unique only within
 * its project, so another project's session of the same id never sees this run, waits for it or is refused by it.
 * Read and written by session id in the current project, as a Map is.
 */
function createPreviewTestRuns() {
  const runs = new Map();
  const testRuns = Object.freeze({ get, has, set, delete: remove, values });
  function get(sessionId) {
    return runs.get(projectSessionKey(sessionId));
  }
  function has(sessionId) {
    return runs.has(projectSessionKey(sessionId));
  }
  function set(sessionId, testRun) {
    runs.set(projectSessionKey(sessionId), testRun);
    return testRuns;
  }
  function remove(sessionId) {
    return runs.delete(projectSessionKey(sessionId));
  }
  function values() {
    return runs.values();
  }
  return testRuns;
}

/**
 * The state one controller's concerns share: its Preview proxies, the launch
 * readiness and result writes still running, and the browser test run that
 * owns each session's Preview.
 * @param {object} dependencies
 * @param {RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger where a sleeping Preview's failed
 *   wake is logged
 * @param {import("./previewLaunchHost.js").PreviewLaunchHost} [dependencies.previewLaunchHost] the host's part in a web
 *   Preview's launch: the headers each Preview proxy sets on what it forwards, and what a launch gives its process
 */
function createOutputTargetTerminalState({ env, logger, previewLaunchHost = NO_PREVIEW_LAUNCH_HOST }) {
  const launchPreviewProxies = createLaunchPreviewProxyRegistry({ env, logger, previewLaunchHost });
  const launchReadyWrites = createSharedOperations();
  const previewTestRuns = createPreviewTestRuns();
  const outputResultWrites = createSharedOperations();

  return Object.freeze({
    launchPreviewProxies,
    previewLaunchHost,
    launchReadyWrites,
    previewTestRuns,
    outputResultWrites
  });
}

export {
  createOutputTargetTerminalState
};
