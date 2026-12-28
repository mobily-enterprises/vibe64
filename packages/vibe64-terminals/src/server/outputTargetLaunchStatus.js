import { managedPreviewTarget } from "@local/studio-terminal-core/shared";
import {
  createPreviewIdentityGrant,
  previewAuthIdentityAvailable
} from "@local/vibe64-core/server/previewAuth";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";
import { vibe64Result } from "./terminalShared.js";
import { inspectVibe64OutputsForContext, normalizedRuntimeRequirements } from "./vibe64OutputTargets.js";
import { listOutputResults } from "./outputResults.js";
import {
  previewAuthForLaunchTerminal,
  previewIdentityCommandRunnerForLaunchTerminal,
  previewIdentitySelection
} from "./launchPreviewAuth.js";
import { outputTargetFromMetadata, previewSleepState, previewStopState } from "./outputTargetMetadata.js";
import { launchTerminalIsRunning } from "./launchPreviewReadiness.js";
import { signInAppServer, signedInStorageState } from "./previewSignIn.js";
import { latestLaunchTerminal, outputStatusResponseFromPreviewStatus } from "./launchPreviewStatus.js";
import { readLatestPreviewDiagnostic } from "./launchPreviewDiagnostics.js";
import { readLaunchContext, listOutputTargets } from "./outputTargetLaunchContext.js";
import { PREVIEW_ASLEEP_MESSAGE } from "../shared/projectRuntimeDormancy.js";

/** @typedef {import("./types.js").OutputTargetTerminalState} OutputTargetTerminalState */
/** @typedef {import("./types.js").OutputTargetLaunchCoordination} OutputTargetLaunchCoordination */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

/**
 * What a session's outputs show: the launch status, the open target, the
 * Preview identity grant, a browser test's signed-in state and the targets a usage recording may launch.
 * @param {object} dependencies
 * @param {OutputTargetTerminalState} dependencies.state
 * @param {OutputTargetLaunchCoordination} dependencies.launchCoordination
 * @param {ProjectService} dependencies.project
 */
function createOutputTargetLaunchStatus({
  state,
  launchCoordination,
  project,
  runCommand
}) {
  /**
   * What the outputs read says of the Preview while a start holds the launch lock: the latest run, if any, as
   * starting, read without the lock or any readiness repair, so the read never waits for the start's slow steps.
   */
  function startingPreviewStatus(sessionId, context) {
    const terminal = latestLaunchTerminal(sessionId) || null;
    return {
      activeTerminal: terminal,
      lastOutputTarget: outputTargetFromMetadata(context.session?.metadata || {}),
      openTarget: null,
      preview: {
        canRestart: false,
        canShowLog: Boolean(terminal?.id),
        canStart: false,
        message: "Preparing preview.",
        reason: "launch_starting",
        state: "starting",
        terminalId: String(terminal?.id || "")
      }
    };
  }

  /**
   * The launch status of the session's outputs; launchStatus reads it under
   * the start lock and the session's admission, or, while a start holds that
   * lock (`starting`), under the admission alone.
   */
  async function readLaunchStatus(sessionId, options, starting = false) {
    const context = await readLaunchContext(project, sessionId);
    const unavailable = launchCoordination.launchAdmissionFailure(sessionId, context.session);
    if (unavailable) {
      return unavailable;
    }
    const outputTargets = await listOutputTargets(context);
    const [previewStatus, outputRuns] = await Promise.all([
      starting
        ? startingPreviewStatus(sessionId, context)
        : launchCoordination.resolvePreviewStatus(sessionId, context, outputTargets, options),
      listOutputResults(context.session)
    ]);
    const response = outputStatusResponseFromPreviewStatus({
      outputRuns,
      outputTargets,
      previewStatus,
      previewApplicationIdentities: context.previewApplicationIdentities,
      previewApplicationIdentityProblems: context.previewApplicationIdentityProblems
    });
    const stopState = previewStopState(context.session.metadata);
    if (stopState.stopped) response.preview.stoppedIntent = true;
    if (stopState.stopped && !launchTerminalIsRunning(previewStatus.activeTerminal || {})) {
      // A Stop during the run's Prepare steps cut one: say so, since a migration or seed may be half done.
      const prepareCut = !stopState.error && previewStatus.activeTerminal?.metadata?.launchPrepareCut === true;
      response.preview.state = stopState.error ? "failed" : "stopped";
      // Vibe64's own stop (a restart after workspace preparation was refused) says why.
      response.preview.message = stopState.error || stopState.reason || (prepareCut
        ? "Preview was stopped during its database step (Prepare), which may be half done. Start it to run the application."
        : "Preview is stopped. Start it to run the application.");
      if (prepareCut) response.preview.reason = "prepare_cut";
    }
    // Idle cleanup put a running Preview to sleep: no Stop, so it opens again when someone looks at it, or on Start.
    // It says so only while nothing else goes on: a start under way says starting until its run ends the sleep, and a
    // wake whose run failed says failed, with its error.
    const asleepSince = previewSleepState(context.session.metadata).asleepSince;
    if (
      asleepSince &&
      !stopState.stopped &&
      response.preview.state === "idle" &&
      !launchTerminalIsRunning(previewStatus.activeTerminal || {})
    ) {
      response.preview.state = "asleep";
      response.preview.asleepSince = asleepSince;
      response.preview.message = PREVIEW_ASLEEP_MESSAGE;
      response.preview.reason = "asleep";
    }
    // A restart waits for the run it replaces to finish its Prepare steps rather than cut one.
    if (response.preview.state === "starting" && launchCoordination.launchWaitsForPrepare(sessionId)) {
      response.preview.message = "Waiting for the database step to finish, then Preview restarts.";
      response.preview.reason = "restart_waiting_for_prepare";
    }
    const testRun = state.previewTestRuns.get(sessionId);
    if (testRun) response.previewTestRun = { targetId: testRun.targetId, state: testRun.state };
    if (!["ready", "starting"].includes(response.preview.state) && !launchTerminalIsRunning(previewStatus.activeTerminal || {})) {
      const diagnostic = await readLatestPreviewDiagnostic(context.session);
      if (diagnostic?.sessionId === sessionId && diagnostic.status === "failed" &&
          diagnostic.error?.code === "vibe64_capacity_rejected" &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(diagnostic.error.resourceAdmissionId || "") &&
          outputTargets.some((target) => target.id === diagnostic.outputTargetId)) {
        response.resourceAdmissionId = diagnostic.error.resourceAdmissionId;
        response.preview.state = "failed";
        response.preview.message = diagnostic.error.message;
      }
    }
    return response;
  }

  // The outputs reads waiting for a session's launch lock, by project, session and request: a read that arrives while
  // another runs shares the one that runs next, which still starts after it asked, so pages polling a busy session no
  // longer queue one whole read per poll behind the lock. A session's id is unique only within its project, and a read
  // answers its own project's session (its Preview address and access), so another project's session of the same id
  // never shares it.
  const queuedReads = new Map();

  async function launchStatus(sessionId, options = {}) {
    if (launchCoordination.launchStartBusy(sessionId)) {
      return vibe64Result(async () => launchCoordination.withLaunchAdmission(sessionId, () => (
        readLaunchStatus(sessionId, options, true)
      )));
    }
    const key = JSON.stringify([currentProjectScopeKey(), String(sessionId || ""), options]);
    const queued = queuedReads.get(key);
    if (queued) return queued.result;
    const read = {};
    const forget = () => {
      if (queuedReads.get(key) === read) queuedReads.delete(key);
    };
    queuedReads.set(key, read);
    read.result = vibe64Result(async () => launchCoordination.withLaunchStartLock(sessionId, () => {
      forget();
      return launchCoordination.withLaunchAdmission(sessionId, () => readLaunchStatus(sessionId, options));
    }));
    read.result.then(forget, forget);
    return read.result;
  }

  async function selectPreviewIdentity(sessionId, input = {}, options = {}) {
    return vibe64Result(async () => {
      const status = await launchStatus(sessionId, options);
      if (status?.ok === false) {
        const error = new Error(status.error || "Preview identity is unavailable.");
        error.code = status.code || "vibe64_preview_identity_unavailable";
        throw error;
      }
      const unavailable = launchCoordination.launchAdmissionFailure(sessionId);
      if (unavailable) {
        return unavailable;
      }
      if (!["ready", "stale"].includes(String(status.preview?.state || ""))) {
        throw vibe64Error(
          status.preview?.message || "Run the preview before selecting an identity.",
          "vibe64_preview_identity_preview_not_ready"
        );
      }
      const previewAuth = previewAuthForLaunchTerminal(status.activeTerminal || {}, {
        sessionId,
        targetHref: status.preview.targetHref
      });
      if (!previewAuthIdentityAvailable(previewAuth || {})) {
        throw vibe64Error(
          "This preview does not support application identity switching.",
          "vibe64_preview_application_identity_unsupported"
        );
      }
      const identity = previewIdentitySelection(input, {
        identities: status.previewIdentity?.identities || [],
        skippedIdentities: status.previewIdentity?.skippedIdentities || []
      });
      return {
        grant: createPreviewIdentityGrant(previewAuth, identity.selection),
        ok: true,
        requestedIdentity: identity.requestedIdentity
      };
    });
  }

  /**
   * Playwright's signed-in state for app server `worker` of the Preview's target (previewSignIn.js): once the target
   * printed its own ready line, the app's identity command signs `input`'s identity in on that server itself.
   * @param {string} sessionId
   * @param {{ identityName?: string, mode: string, worker?: number }} input
   */
  async function signedInState(sessionId, input) {
    return vibe64Result(async () => {
      const status = await launchStatus(sessionId);
      if (status?.ok === false) {
        throw vibe64Error(status.error || "Preview identity is unavailable.", status.code || "vibe64_preview_identity_unavailable");
      }
      const unavailable = launchCoordination.launchAdmissionFailure(sessionId);
      if (unavailable) {
        return unavailable;
      }
      const terminal = status.activeTerminal || null;
      const href = signInAppServer(status, input.worker ?? 0);
      const runner = previewIdentityCommandRunnerForLaunchTerminal({
        context: await readLaunchContext(project, sessionId),
        runCommand,
        targetHref: href,
        terminal
      });
      if (!runner) {
        throw vibe64Error(
          "This preview does not support application identity switching.",
          "vibe64_preview_application_identity_unsupported"
        );
      }
      const identity = previewIdentitySelection(input, {
        identities: status.previewIdentity?.identities || [],
        skippedIdentities: status.previewIdentity?.skippedIdentities || []
      });
      const result = await runner(identity.selection);
      if (result?.ok !== true) {
        throw vibe64Error(
          String(result?.error || "Application preview identity was rejected."),
          String(result?.code || "vibe64_preview_identity_application_rejected")
        );
      }
      return { ok: true, storageState: signedInStorageState(result.setCookie, href) };
    });
  }

  /**
   * Runs the application's identity command for a configured identity, as the preview's sign-in does, and
   * says whether the application accepted it. An AI task's check uses it, so no browser takes part.
   * @param {string} sessionId
   * @param {{ identityName: string }} input
   */
  async function verifyPreviewIdentity(sessionId, { identityName }) {
    return vibe64Result(async () => {
      const status = await launchStatus(sessionId);
      if (status?.ok === false) {
        throw vibe64Error(status.error || "Preview identity is unavailable.", status.code || "vibe64_preview_identity_unavailable");
      }
      if (!["ready", "stale"].includes(String(status.preview?.state || ""))) {
        throw vibe64Error(
          status.preview?.message || "Run the preview before selecting an identity.",
          "vibe64_preview_identity_preview_not_ready"
        );
      }
      const runner = previewIdentityCommandRunnerForLaunchTerminal({
        context: await readLaunchContext(project, sessionId),
        runCommand,
        targetHref: status.preview.targetHref,
        terminal: status.activeTerminal || null
      });
      if (!runner) {
        throw vibe64Error(
          "This preview does not support application identity switching.",
          "vibe64_preview_application_identity_unsupported"
        );
      }
      const identity = previewIdentitySelection({ identityName, mode: "identity" }, {
        identities: status.previewIdentity?.identities || [],
        skippedIdentities: status.previewIdentity?.skippedIdentities || []
      });
      const result = await runner(identity.selection);
      if (result?.ok !== true) {
        throw vibe64Error(
          String(result?.error || "Application preview identity was rejected."),
          String(result?.code || "vibe64_preview_identity_application_rejected")
        );
      }
      return { ok: true };
    });
  }

  /**
   * The Output targets a usage recording may launch, with their declared
   * runtimes, and which web target a Preview restart runs.
   */
  async function usageRecordingTargets(sessionId) {
    return vibe64Result(async () => {
      const context = await readLaunchContext(project, sessionId);
      // One composition of the Stack's outputs serves the declared targets and their launch views.
      const inspection = inspectVibe64OutputsForContext(context);
      const [outputs, targets] = await Promise.all([
        inspection,
        listOutputTargets(context, { outputs: inspection })
      ]);
      const declared = new Map((outputs.targets || []).map((target) => [target.id, target]));
      const saved = outputTargetFromMetadata(context.session?.metadata || {});
      const isWeb = (target) => target?.presentation?.kind === "web";
      const previewTarget = targets.find((target) => target.id === saved?.id && isWeb(target) && target.available !== false) ||
        managedPreviewTarget(targets);
      return {
        ok: true,
        previewTargetId: String(previewTarget?.id || ""),
        targets: targets.map((target) => ({
          available: target.available !== false,
          disabledReason: target.disabledReason || "",
          id: target.id,
          label: target.label,
          parameters: (declared.get(target.id)?.parameters || []).map(({ default: defaultValue, id, label, required }) => ({
            ...(defaultValue !== undefined ? { default: defaultValue } : {}),
            id,
            label,
            required: required === true
          })),
          runtimes: normalizedRuntimeRequirements(declared.get(target.id)?.runtimeRequirements),
          web: isWeb(target)
        }))
      };
    });
  }

  async function openOutputTarget(sessionId) {
    return vibe64Result(async () => {
      const status = await launchStatus(sessionId);
      if (status?.ok === false) {
        return status;
      }
      const unavailable = launchCoordination.launchAdmissionFailure(sessionId);
      if (unavailable) {
        return unavailable;
      }
      if (!status.openTarget.available) {
        return {
          ok: false,
          error: status.openTarget.disabledReason
        };
      }
      return {
        ok: true,
        target: status.openTarget
      };
    });
  }

  return Object.freeze({
    launchStatus,
    selectPreviewIdentity,
    signedInState,
    verifyPreviewIdentity,
    usageRecordingTargets,
    openOutputTarget
  });
}

export {
  createOutputTargetLaunchStatus
};
