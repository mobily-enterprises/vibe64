import { setTimeout as delay } from "node:timers/promises";
import { beginTerminalNamespaceOperation, readTerminalSession } from "@local/vibe64-execution/server/terminalSessions";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { sessionClosingReason } from "@local/vibe64-runtime/server/sessionLifecycle";
import { snapshotDeclaredOutputResults } from "./outputResults.js";
import { normalizeOpenTarget } from "./outputTargetMetadata.js";
import { outputTargetTerminalNamespace } from "./terminalShared.js";
import {
  ensureLaunchPreviewProxy,
  launchPrepareUnfinished,
  launchTerminalIsRunning,
  markLaunchTerminalReady
} from "./launchPreviewReadiness.js";
import { resolveLaunchPreviewStatus } from "./launchPreviewStatus.js";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

// How often a restart waiting for a run's Prepare steps looks whether they ended.
const PREPARE_POLL_MS = 200;

/** @typedef {import("./types.js").OutputTargetTerminalState} OutputTargetTerminalState */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

/**
 * The coordination every launch shares: one start at a time per session,
 * the session's admission, the Preview status read, the readiness and result
 * writes a running launch makes, the eager Preview proxy and the cleanup
 * announcements.
 * @param {object} dependencies
 * @param {OutputTargetTerminalState} dependencies.state
 * @param {RuntimeEnv} dependencies.env
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {typeof import("@local/vibe64-execution/server").runVibe64Command} dependencies.runCommand
 * @param {typeof import("@local/vibe64-execution/server").setVibe64WorkflowPhase} dependencies.setWorkflowPhase
 * @param {(sessionId: string) => object | null} dependencies.sessionAdmissionFailure
 * @param {() => Promise<object>} [dependencies.noteProjectRuntimeActivity] records activity in the current project's
 *   open runtime, which each Preview's proxy calls when someone looks at it
 */
function createOutputTargetLaunchCoordination({
  state,
  env,
  project,
  noteProjectRuntimeActivity,
  publishSessionChanged,
  runCommand,
  setWorkflowPhase,
  sessionAdmissionFailure
}) {
  // Every map below is kept by project and session (projectSessionKey): a session's id is unique only within its
  // project, so a Stop or close in one project never interrupts, and a start never queues behind, another project's
  // session of the same id.
  const sessionKey = (sessionId) => projectSessionKey(String(sessionId || "global"));
  const launchStarts = createKeyedQueue();
  // Each session's Stops and closes, counted, so a start that waited for the workspace preparation outside the
  // launch lock knows whether one came meanwhile.
  const interruptions = new Map();
  // Each session's starts queued for or holding the launch lock: while one is, the outputs read and Stop answer without
  // queuing behind its slow steps (the preparation check, the project's services, the admission, the spawn).
  const startsInLock = new Map();
  // Each session's restarts waiting, outside the launch lock, for the run they replace to end its Prepare steps, so
  // the outputs read says so meanwhile.
  const prepareWaits = new Map();

  /**
   * The environment, project and command runner a Preview status read or
   * proxy start runs with, after the caller's own options.
   */
  function launchCommandOptions(options = {}) {
    return {
      ...options,
      env,
      noteProjectRuntimeActivity,
      project,
      runCommand
    };
  }

  function publishLaunchCleanup(sessionId, projectSlug, reason = "output-target-stale-cleared") {
    // Process cleanup must not wait for realtime delivery or its access checks.
    void Promise.resolve().then(() => publishSessionChanged(sessionId, {
      projectSlug,
      reason
    })).catch((error) => {
      vibe64SessionDebugLog("server.outputTargetTerminal.cleanupPublication.error", {
        error: vibe64SessionDebugError(error),
        sessionId
      }, { level: "warn" });
    });
  }

  async function ensureReadyLaunchPreviewProxy(context = {}, terminal = {}, {
    source = "ready"
  } = {}) {
    const metadata = terminal.metadata || {};
    const targetHref = String(
      normalizeOpenTarget(metadata.openTarget || {}).href || metadata.targetUrl || ""
    ).trim();
    const previewPublicOrigin = String(metadata.previewPublicOrigin || "").trim();
    if (
      metadata.outputPresentationKind !== "web" ||
      !targetHref ||
      !previewPublicOrigin
    ) {
      return false;
    }
    try {
      await ensureLaunchPreviewProxy({
        context,
        launchPreviewProxies: state.launchPreviewProxies,
        options: launchCommandOptions(),
        previewPublicOrigin,
        sessionId: context.session?.sessionId || metadata.sessionId || "",
        targetHref,
        terminal
      });
      return true;
    } catch (error) {
      vibe64SessionDebugLog("server.outputTargetTerminal.previewProxy.eagerEnsureError", {
        error: vibe64SessionDebugError(error),
        sessionId: String(context.session?.sessionId || metadata.sessionId || ""),
        source,
        terminalSessionId: String(terminal.id || "")
      }, {
        level: "warn"
      });
      return false;
    }
  }

  /**
   * Announces a capture's outcome. Its result is already stored or refused, so a failed announcement is logged and
   * never changes it.
   */
  async function publishOutputResults(context, reason) {
    try {
      await publishSessionChanged(context.session?.sessionId || "", {
        projectSlug: context.projectSlug,
        reason
      });
    } catch (error) {
      vibe64SessionDebugLog("server.outputTargetTerminal.results.publicationError", {
        error: vibe64SessionDebugError(error),
        reason,
        sessionId: context.session?.sessionId || ""
      }, {
        level: "warn"
      });
    }
  }

  function captureOutputResults({
    context = {},
    outputTarget = {},
    spec = {},
    terminalSessionId = "",
    updateMetadata
  }) {
    const downloads = Array.isArray(spec.metadata?.outputDownloads)
      ? spec.metadata.outputDownloads
      : [];
    if (downloads.length === 0 || !terminalSessionId) {
      return Promise.resolve({
        captured: false,
        ok: true,
        results: []
      });
    }
    const key = `${String(context.session?.sessionRoot || "")}:${terminalSessionId}`;
    return state.outputResultWrites.run(key, () => snapshotDeclaredOutputResults({
      downloads,
      outputTargetId: outputTarget.id,
      session: context.session,
      terminalSessionId
    }).then(async (snapshot) => {
      updateMetadata({
        outputResultError: null,
        outputResults: snapshot.results,
        outputResultsReady: true,
        outputRun: snapshot.run
      });
      await publishOutputResults(context, "output-results-ready");
      return {
        ...snapshot,
        ok: true
      };
    }).catch(async (error) => {
      const outputResultFailure = {
        code: String(error?.code || "vibe64_output_result_snapshot_failed"),
        message: String(error?.message || error || "Declared downloads could not be snapshotted.")
      };
      updateMetadata({
        outputResultError: outputResultFailure,
        outputResultsReady: false
      });
      await publishOutputResults(context, "output-results-failed");
      vibe64SessionDebugLog("server.outputTargetTerminal.results.error", {
        error: vibe64SessionDebugError(error),
        outputTargetId: outputTarget.id,
        sessionId: context.session?.sessionId || "",
        terminalSessionId
      }, {
        level: "warn"
      });
      return {
        error: outputResultFailure,
        ok: false,
        results: []
      };
    }));
  }

  function markLaunchReady(input = {}) {
    const terminalSessionId = String(input.terminalSession?.id || "").trim();
    const key = `${String(input.namespace || "")}:${terminalSessionId}`;
    return state.launchReadyWrites.run(key, async () => {
      const result = await markLaunchTerminalReady(input);
      const metadata = input.terminalSession?.metadata;
      if (result?.ready && metadata?.outputMode === "interactive") {
        await setWorkflowPhase(metadata.resourceWorkflowId, "running");
      }
      return result;
    });
  }

  function withLaunchStartLock(sessionId, operation) {
    return launchStarts.run(sessionKey(sessionId), operation);
  }

  /** Runs a start under the session's launch lock, counted while it is queued for or holds the lock. */
  async function withStartLock(sessionId, operation) {
    const key = sessionKey(sessionId);
    startsInLock.set(key, (startsInLock.get(key) || 0) + 1);
    try {
      return await launchStarts.run(key, operation);
    } finally {
      const left = startsInLock.get(key) - 1;
      if (left > 0) startsInLock.set(key, left);
      else startsInLock.delete(key);
    }
  }

  /** Whether a start is queued for or holds the session's launch lock. */
  function launchStartBusy(sessionId) {
    return startsInLock.has(sessionKey(sessionId));
  }

  /**
   * A Stop (`stopped`) or the session's close (`closed`) ends the starts waiting for its workspace preparation.
   * @param {string} sessionId
   * @param {"stopped" | "closed"} reason
   */
  function interruptLaunches(sessionId, reason) {
    const key = sessionKey(sessionId);
    interruptions.set(key, { count: (interruptions.get(key)?.count || 0) + 1, reason });
  }

  /** How many Stops and closes the session has had, for `launchInterruptedSince`. */
  function launchInterruptions(sessionId) {
    return interruptions.get(sessionKey(sessionId))?.count || 0;
  }

  /**
   * The refusal of a start that waited while the session's Preview was stopped or the session closed, or null.
   * @param {string} sessionId
   * @param {number} count `launchInterruptions` when the start began
   * @param {"workspace-preparation" | "prepare-step"} [waitingFor] what the start waited for
   */
  function launchInterruptedSince(sessionId, count, waitingFor = "workspace-preparation") {
    const latest = interruptions.get(sessionKey(sessionId));
    if (!latest || latest.count === count) return null;
    const meanwhile = waitingFor === "prepare-step"
      ? "the restart waited for the database step to finish"
      : "the workspace was being prepared";
    if (latest.reason === "closed") {
      return {
        ok: false,
        code: "vibe64_session_closing",
        error: `The session closed while ${meanwhile}, so Preview did not start.`
      };
    }
    return {
      ok: false,
      code: "vibe64_preview_stopped",
      error: `Preview was stopped while ${meanwhile}. Use Start preview to run it again.`
    };
  }

  /**
   * Waits, outside the launch lock, for a run a restart replaces to end its target's Prepare steps: they succeeded,
   * the run ended, a Stop or the session's close came, or `limitMs` passed. Answers false only for the last.
   * @param {string} sessionId
   * @param {string} terminalSessionId the run in its Prepare steps
   * @param {number} limitMs
   * @param {number} count `launchInterruptions` when the start began
   */
  async function waitForLaunchPrepare(sessionId, terminalSessionId, limitMs, count) {
    const key = sessionKey(sessionId);
    const namespace = outputTargetTerminalNamespace(sessionId);
    const deadline = Date.now() + limitMs;
    prepareWaits.set(key, (prepareWaits.get(key) || 0) + 1);
    try {
      for (;;) {
        const terminal = readTerminalSession(terminalSessionId, { namespace, outputLimit: 1 });
        if (terminal.ok === false || !launchTerminalIsRunning(terminal) || !launchPrepareUnfinished(terminal) ||
            launchInterruptedSince(sessionId, count)) {
          return true;
        }
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await delay(Math.min(PREPARE_POLL_MS, left));
      }
    } finally {
      const left = prepareWaits.get(key) - 1;
      if (left > 0) prepareWaits.set(key, left);
      else prepareWaits.delete(key);
    }
  }

  /** Whether a restart of the session's Preview waits for its run's Prepare steps to end. */
  function launchWaitsForPrepare(sessionId) {
    return prepareWaits.has(sessionKey(sessionId));
  }

  function launchAdmissionFailure(sessionId = "", session = null) {
    const frozen = sessionAdmissionFailure(sessionId);
    if (frozen?.ok === false) {
      return frozen;
    }
    const closingReason = sessionClosingReason(session || {});
    if (!closingReason) {
      return null;
    }
    const renewing = String(session?.status || "").trim() === "renewal_quiesced";
    return {
      code: renewing ? "vibe64_session_renewal_quiesced" : "vibe64_session_closing",
      error: renewing
        ? "Session renewal has frozen preview access."
        : `Session is ${closingReason} and preview access is unavailable.`,
      ok: false
    };
  }

  /**
   * Runs one launch operation inside the session's output terminal admission,
   * refusing it while the session is frozen for renewal or closing.
   */
  async function withLaunchAdmission(sessionId, operation) {
    const admission = beginTerminalNamespaceOperation(outputTargetTerminalNamespace(sessionId));
    if (admission.ok === false) {
      return launchAdmissionFailure(sessionId) || admission;
    }
    try {
      const frozen = launchAdmissionFailure(sessionId);
      if (frozen) {
        return frozen;
      }
      return await operation();
    } finally {
      admission.release();
    }
  }

  function resolvePreviewStatus(sessionId, context, outputTargets, options = {}) {
    return resolveLaunchPreviewStatus({
      context,
      launchPreviewProxies: state.launchPreviewProxies,
      outputTargets,
      markReady: markLaunchReady,
      options: launchCommandOptions(options),
      publishSessionChanged,
      sessionId
    });
  }

  /**
   * Throws the refusal of a start that a Stop or the session's close interrupted, at one of its steps inside the lock.
   * @param {string} sessionId
   * @param {number} count `launchInterruptions` when the start began
   */
  function throwIfLaunchInterrupted(sessionId, count) {
    const refusal = launchInterruptedSince(sessionId, count);
    if (refusal) throw Object.assign(new Error(refusal.error), { code: refusal.code });
  }

  return Object.freeze({
    publishLaunchCleanup,
    ensureReadyLaunchPreviewProxy,
    captureOutputResults,
    markLaunchReady,
    withLaunchStartLock,
    withStartLock,
    launchStartBusy,
    interruptLaunches,
    launchInterruptions,
    launchInterruptedSince,
    waitForLaunchPrepare,
    launchWaitsForPrepare,
    throwIfLaunchInterrupted,
    launchAdmissionFailure,
    withLaunchAdmission,
    resolvePreviewStatus
  });
}

export {
  createOutputTargetLaunchCoordination
};
