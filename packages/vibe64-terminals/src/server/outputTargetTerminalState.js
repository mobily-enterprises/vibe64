import { createLaunchPreviewProxyRegistry } from "./launchPreviewProxy.js";
import { createSharedOperations } from "@local/vibe64-core/server/keyedOperations";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

/**
 * The state one controller's concerns share: its Preview proxies, the launch
 * readiness and result writes still running, and the browser test run that
 * owns each session's Preview.
 * @param {object} dependencies
 * @param {RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger where a sleeping Preview's failed
 *   wake is logged
 */
function createOutputTargetTerminalState({ env, logger }) {
  const launchPreviewProxies = createLaunchPreviewProxyRegistry({ env, logger });
  const launchReadyWrites = createSharedOperations();
  const previewTestRuns = new Map();
  const outputResultWrites = createSharedOperations();

  return Object.freeze({
    launchPreviewProxies,
    launchReadyWrites,
    previewTestRuns,
    outputResultWrites
  });
}

export {
  createOutputTargetTerminalState
};
