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
import {
  OUTPUT_METADATA,
  previewSleepState,
  previewStopState,
  writePreviewRestore,
  writePreviewSleepState,
  writePreviewStopState,
  writeSavedOutputTarget
} from "./outputTargetMetadata.js";
import { launchPrepareUnfinished, launchTerminalIsRunning } from "./launchPreviewReadiness.js";
import { latestLaunchTerminal } from "./launchPreviewStatus.js";
import { readLaunchContext } from "./outputTargetLaunchContext.js";

/** @typedef {import("./types.js").OutputTargetTerminalState} OutputTargetTerminalState */
/** @typedef {import("./types.js").OutputTargetLaunchCoordination} OutputTargetLaunchCoordination */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

/**
 * The output target terminals of a session: reading, writing, resizing,
 * subscribing, stopping and closing them, the Preview idle cleanup puts to
 * sleep, their results, and the controller's shutdown.
 * @param {object} dependencies
 * @param {OutputTargetTerminalState} dependencies.state
 * @param {OutputTargetLaunchCoordination} dependencies.launchCoordination
 * @param {ProjectService} dependencies.project
 * @param {(sessionId: string) => Promise<object>} dependencies.stopPreviewBrowsers
 * @param {(projectSlug: string, sessionId: string) => Promise<object>} dependencies.wakePreview starts a sleeping
 *   Preview someone opened again
 */
function createOutputTargetTerminalSessions({
  state,
  launchCoordination,
  project,
  stopPreviewBrowsers,
  wakePreview
}) {
  async function close() {
    for (const testRun of state.previewTestRuns.values()) testRun.closing = true;
    await Promise.allSettled([
      ...state.launchReadyWrites.pending(),
      ...state.outputResultWrites.pending()
    ]);
    await state.launchPreviewProxies.closeAll();
  }

  /**
   * Idle cleanup's close (`dormant`) puts a running Preview to sleep rather than stopping it (sleepRunningPreview), and
   * it, like a read that finds the project closed (`keepAsleep`), leaves a Preview already asleep listening. Any other
   * close retires the session's Preview and, when the listed session (`session`) says it sleeps, ends the sleep.
   * @param {string} sessionId
   * @param {{ dormant?: boolean, keepAsleep?: boolean, session?: { metadata?: Record<string, string> } }} [options]
   */
  async function closeAllForSession(sessionId, { dormant = false, keepAsleep = false, session = null } = {}) {
    const testRun = state.previewTestRuns.get(sessionId);
    if (testRun) testRun.closing = true;
    // A finished run's restore, waiting or failed, has nothing left to restore once the session's Preview closes.
    const waiting = testRun?.restoreLater && !testRun.restoreRun ? testRun : null;
    if (waiting) state.previewTestRuns.delete(sessionId);
    // A start waiting for the workspace preparation, outside the lock, starts nothing once the session closes.
    launchCoordination.interruptLaunches(sessionId, "closed");
    await stopActiveUsageRecording(currentProjectScopeKey(), sessionId, "session-ended");
    return launchCoordination.withLaunchStartLock(sessionId, async () => {
      // The Preview is the person's again before it closes or sleeps: their saved target, which a wake starts, and no
      // restore left in the record for a later read to hand back.
      if (waiting) {
        const { savedTarget, store } = waiting.previous;
        if (savedTarget) await writeSavedOutputTarget(store, sessionId, savedTarget);
        await writePreviewRestore(store, sessionId, null);
      }
      if (!dormant || !await sleepRunningPreview(sessionId, session)) {
        // The session ends, so its Preview access token ends with it. A restart,
        // Stop or closed terminal keeps it, so open Preview tabs come back.
        const keepSleeping = dormant || keepAsleep;
        await state.launchPreviewProxies.retire({
          keepSleeping,
          sessionId
        });
        if (!keepSleeping && previewSleepState(session?.metadata).asleepSince) {
          const runtime = await project.createRuntimeWithoutSource();
          await writePreviewSleepState(runtime.store, sessionId, {});
        }
      }
      return closeTerminalSessionsForNamespace(outputTargetTerminalNamespace(sessionId));
    });
  }

  /**
   * Idle cleanup closes the session while its Preview runs and no Stop ended it: the Preview falls asleep. Since when,
   * and the hash of the access token it had, are recorded before its run stops, and its address keeps listening, with
   * no app behind it (the registry's `sleep`). A browser test's Preview while its run tests, or one that does not run,
   * is closed as any; a test target its finished run left waiting for the person's restore sleeps as their Preview, which
   * closeAllForSession has handed back to them, so the wake starts their target.
   * @param {string} sessionId
   * @param {{ metadata?: Record<string, string> } | null} session the listed session, when the close has it
   * @returns {Promise<boolean>} whether the Preview fell asleep
   */
  async function sleepRunningPreview(sessionId, session) {
    const running = latestLaunchTerminal(sessionId);
    if (
      state.previewTestRuns.has(sessionId) ||
      !launchTerminalIsRunning(running || {}) ||
      running.metadata?.outputPresentationKind !== "web"
    ) {
      return false;
    }
    const runtime = await project.createRuntimeWithoutSource();
    const metadata = session?.metadata || (await runtime.getSessionWithoutSource(sessionId)).metadata;
    if (previewStopState(metadata).stopped) {
      return false;
    }
    const publicOrigin = String(running.metadata?.previewPublicOrigin || "").trim();
    const tokenHash = state.launchPreviewProxies.accessTokenHash({ previewPublicOrigin: publicOrigin, sessionId });
    await writePreviewSleepState(runtime.store, sessionId, { asleepSince: new Date().toISOString(), publicOrigin, tokenHash });
    await state.launchPreviewProxies.sleep({
      ...sleepingPreviewWake(sessionId, metadata),
      previewPublicOrigin: publicOrigin,
      sessionId
    });
    return true;
  }

  /**
   * What a sleeping Preview needs to wake when someone opens it: its name, for the waking page, and its wake, in the
   * project it fell asleep in, which the request that opens it does not carry.
   * @param {string} sessionId
   * @param {Record<string, string>} metadata the session's
   */
  function sleepingPreviewWake(sessionId, metadata) {
    const projectSlug = currentProjectSlug(project);
    return {
      label: String(metadata?.[OUTPUT_METADATA.label] || "").trim(),
      wake: () => wakePreview(projectSlug, sessionId)
    };
  }

  /**
   * After a server restart, a Preview idle cleanup left asleep at `previewPublicOrigin` listens there again, admitting
   * the access token it had (its recorded hash), so the first visit from a browser that held it finds its address
   * answering and wakes it. One that runs again by now is left as it is.
   * @param {string} sessionId
   * @param {{ previewPublicOrigin: string }} asleep
   */
  function reopenSleepingPreview(sessionId, { previewPublicOrigin }) {
    return launchCoordination.withLaunchStartLock(sessionId, async () => {
      if (launchTerminalIsRunning(latestLaunchTerminal(sessionId) || {})) {
        return { ok: true, listening: false };
      }
      const runtime = await project.createRuntimeWithoutSource();
      const { metadata } = await runtime.getSessionWithoutSource(sessionId);
      return {
        ok: true,
        listening: await state.launchPreviewProxies.sleep({
          ...sleepingPreviewWake(sessionId, metadata),
          formerTokenHash: previewSleepState(metadata).tokenHash,
          previewPublicOrigin,
          sessionId
        })
      };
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
    reopenSleepingPreview,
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
