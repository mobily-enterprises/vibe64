import {
  closeTerminalSession,
  closeTerminalSessionsForNamespace,
  readTerminalSession,
  resizeTerminalSession,
  stopTerminalSessionAndWait,
  subscribeTerminalSession,
  updateTerminalSessionMetadata,
  writeTerminalSession
} from "@local/vibe64-execution/server/terminalSessions";
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";
import { stopActiveUsageRecording } from "@local/vibe64-usage-recording/server/activeRecordings";
import { currentProjectSlug, vibe64Result, outputTargetTerminalNamespace } from "./terminalShared.js";
import { readOutputResult, removeOutputResults } from "./outputResults.js";
import { writePreviewStopState } from "./outputTargetMetadata.js";
import { launchPrepareUnfinished, launchTerminalIsRunning } from "./launchPreviewReadiness.js";
import { latestLaunchTerminal } from "./launchPreviewStatus.js";
import { readLaunchContext } from "./outputTargetLaunchContext.js";

/** @typedef {import("./types.js").OutputTargetTerminalState} OutputTargetTerminalState */
/** @typedef {import("./types.js").OutputTargetLaunchCoordination} OutputTargetLaunchCoordination */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

/**
 * The output target terminals of a session: reading, writing, resizing,
 * subscribing, stopping and closing them, their results, and the controller's
 * shutdown.
 * @param {object} dependencies
 * @param {OutputTargetTerminalState} dependencies.state
 * @param {OutputTargetLaunchCoordination} dependencies.launchCoordination
 * @param {ProjectService} dependencies.project
 * @param {(sessionId: string) => Promise<object>} dependencies.stopPreviewBrowsers
 */
function createOutputTargetTerminalSessions({
  state,
  launchCoordination,
  project,
  stopPreviewBrowsers
}) {
  async function close() {
    for (const testRun of state.previewTestRuns.values()) testRun.closing = true;
    await Promise.allSettled([
      ...state.launchReadyWrites.pending(),
      ...state.outputResultWrites.pending()
    ]);
    await state.launchPreviewProxies.closeAll();
  }

  async function closeAllForSession(sessionId) {
    const testRun = state.previewTestRuns.get(sessionId);
    if (testRun) testRun.closing = true;
    // A finished run's restore, waiting or failed, has nothing left to restore once the session's Preview closes.
    if (testRun?.restoreLater && !testRun.restoreRun) state.previewTestRuns.delete(sessionId);
    // A start waiting for the workspace preparation, outside the lock, starts nothing once the session closes.
    launchCoordination.interruptLaunches(sessionId, "closed");
    await stopActiveUsageRecording(currentProjectScopeKey(), sessionId, "session-ended");
    return launchCoordination.withLaunchStartLock(sessionId, async () => {
      // The session ends, so its Preview access token ends with it. A restart,
      // Stop or closed terminal keeps it, so open Preview tabs come back.
      await state.launchPreviewProxies.retire({
        sessionId
      });
      return closeTerminalSessionsForNamespace(outputTargetTerminalNamespace(sessionId));
    });
  }

  async function removeResultsForSession(sessionId) {
    const context = await readLaunchContext(project, sessionId);
    await removeOutputResults(context.session);
    return {
      ok: true,
      removed: true,
      sessionId: String(sessionId || "")
    };
  }

  async function closeTerminal(sessionId, terminalSessionId) {
    if (state.previewTestRuns.has(sessionId)) {
      return {
        ok: false,
        code: "vibe64_preview_test_busy",
        error: "Browser tests own this Preview. Stop the test command before closing Preview."
      };
    }
    // The Preview stops with its terminal: the app cookies it held go (launchPreviewAccess.js).
    await state.launchPreviewProxies.stop({
      sessionId,
      terminalSessionId
    });
    return closeTerminalSession(terminalSessionId, {
      namespace: outputTargetTerminalNamespace(sessionId)
    });
  }

  async function readResult(sessionId, resultId) {
    const context = await readLaunchContext(project, sessionId);
    return readOutputResult(context.session, resultId);
  }

  function readTerminal(sessionId, terminalSessionId) {
    return readTerminalSession(terminalSessionId, {
      namespace: outputTargetTerminalNamespace(sessionId)
    });
  }

  async function stopTerminal(sessionId, terminalSessionId) {
    if (state.previewTestRuns.has(sessionId)) return stopTerminalInLock(sessionId, terminalSessionId);
    // A start waiting for the workspace preparation, or holding the lock, starts nothing once Preview is stopped.
    launchCoordination.interruptLaunches(sessionId, "stopped");
    if (!launchCoordination.launchStartBusy(sessionId)) return stopTerminalInLock(sessionId, terminalSessionId);
    // A start holds the launch lock in a slow step and ends at its next one: Stop records the choice and answers at
    // once, and stops whatever runs once the start lets the lock go.
    return vibe64Result(async () => {
      const runtime = await project.createRuntime();
      await writePreviewStopState(runtime.store, sessionId, { stopped: true });
      void stopTerminalInLock(sessionId, "");
      return { ok: true, running: false, status: "stopping", stopping: true };
    });
  }

  /**
   * Stops the session's Preview run that a workspace preparation left serving what it built before it, when that run
   * is still the one running, and records `reason` as why Preview is stopped. It waits for a start in progress
   * instead of interrupting it, and a newer run that start began is left alone.
   * @param {string} sessionId
   * @param {string} terminalSessionId the run started before the preparation finished
   * @param {string} reason
   */
  function stopRunAfterWorkspaceSetup(sessionId, terminalSessionId, reason) {
    return stopTerminalInLock(sessionId, terminalSessionId, { reason });
  }

  /**
   * @param {string} sessionId
   * @param {string} terminalSessionId the run to stop, "" for whichever runs
   * @param {{ reason?: string }} [options] why Vibe64 stopped the Preview itself, for the Preview to show
   */
  function stopTerminalInLock(sessionId, terminalSessionId, { reason = "" } = {}) {
    return vibe64Result(async () => launchCoordination.withLaunchStartLock(sessionId, async () => {
      if (state.previewTestRuns.has(sessionId)) {
        return {
          ok: false,
          code: "vibe64_preview_test_busy",
          error: "Browser tests own this Preview. Stop the test command before stopping Preview."
        };
      }
      const active = latestLaunchTerminal(sessionId);
      const requestedId = String(terminalSessionId || "").trim();
      if (requestedId && active?.id && active.id !== requestedId && launchTerminalIsRunning(active)) {
        return {
          ok: false,
          code: "vibe64_preview_run_changed",
          error: "A newer Preview run is active. Refresh its status before stopping it."
        };
      }
      const runtime = await project.createRuntime();
      const projectSlug = currentProjectSlug(project);
      await writePreviewStopState(runtime.store, sessionId, { reason, stopped: true });
      const activeId = active?.id && (!requestedId || active.id === requestedId) ? active.id : "";
      let result = { ok: true, id: requestedId, running: false, status: "exited" };
      try {
        if (activeId && launchTerminalIsRunning(active)) {
          // Stop is immediate, in a Prepare step too: the stopped run then says that step was cut.
          if (launchPrepareUnfinished(active)) {
            updateTerminalSessionMetadata(activeId, { launchPrepareCut: true }, {
              namespace: outputTargetTerminalNamespace(sessionId)
            });
          }
          result = await stopTerminalSessionAndWait(activeId, {
            namespace: outputTargetTerminalNamespace(sessionId)
          });
          if (result?.ok === false) throw new Error(result.error || "Preview process did not stop.");
        }
        await state.launchPreviewProxies.stop({ sessionId });
        const browserCleanup = await stopPreviewBrowsers(sessionId);
        if (browserCleanup?.ok === false) throw new Error(browserCleanup.error || "Managed Preview browser did not stop.");
        await writePreviewStopState(runtime.store, sessionId, { reason, stopped: true });
        launchCoordination.publishLaunchCleanup(sessionId, projectSlug, "preview-stopped");
        return result;
      } catch (error) {
        const message = String(error?.message || error || "Preview cleanup failed.");
        await writePreviewStopState(runtime.store, sessionId, { error: message, reason, stopped: true });
        launchCoordination.publishLaunchCleanup(sessionId, projectSlug, "preview-stop-failed");
        return { ok: false, code: "vibe64_preview_stop_incomplete", error: message };
      }
    }));
  }

  function subscribeTerminal(sessionId, terminalSessionId, subscriber) {
    return subscribeTerminalSession(terminalSessionId, subscriber, {
      namespace: outputTargetTerminalNamespace(sessionId)
    });
  }

  function writeTerminal(sessionId, terminalSessionId, data) {
    return writeTerminalSession(terminalSessionId, data, {
      namespace: outputTargetTerminalNamespace(sessionId)
    });
  }

  function resizeTerminal(sessionId, terminalSessionId, size) {
    return resizeTerminalSession(terminalSessionId, size, {
      namespace: outputTargetTerminalNamespace(sessionId)
    });
  }

  return Object.freeze({
    close,
    closeAllForSession,
    removeResultsForSession,
    closeTerminal,
    readResult,
    readTerminal,
    stopRunAfterWorkspaceSetup,
    stopTerminal,
    subscribeTerminal,
    writeTerminal,
    resizeTerminal
  });
}

export {
  createOutputTargetTerminalSessions
};
