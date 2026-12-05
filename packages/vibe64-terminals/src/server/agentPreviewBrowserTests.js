import crypto from "node:crypto";
import { chmod, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  browserTestNeedsCleanup,
  drainBrowserTestExecutions
} from "./browserTestCleanup.js";
import {
  runRegisteredPlaywrightCommand
} from "./agentPreviewBrowserWorker.js";
import { waitForPreviewReady } from "./agentPreviewStatusText.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { commandFailure } from "./commandFailure.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

// Why Preview still shows the test target after a run (outputTargetPreviewTests.js), in the run's own output.
const PREVIEW_RESTORE_PENDING_NOTE = "\nVibe64 keeps the test target in Preview for your next run. The previous Preview " +
  "returns when this turn ends, or as soon as Preview is ensured, restarted or stopped.\n";

/** @typedef {import("./types.js").AgentPreviewCommandState} AgentPreviewCommandState */
/** @typedef {import("./types.js").AgentPreviewWorkerRegistry} AgentPreviewWorkerRegistry */
/** @typedef {import("./types.js").OutputTargetTerminalController} OutputTargetTerminalController */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {typeof import("@local/vibe64-execution/server").vibe64ManagedExecutionProvider} Vibe64ManagedExecutionProvider */
/** @typedef {import("./types.js").StopVibe64Execution} StopVibe64Execution */

/**
 * A session's browser tests: the one run a session may have at a time, its
 * status and cancellation, and the wait for resources a test asks the person
 * to approve before it runs.
 * @param {object} dependencies
 * @param {AgentPreviewCommandState} dependencies.state
 * @param {AgentPreviewWorkerRegistry} dependencies.workerRegistry
 * @param {OutputTargetTerminalController} dependencies.launchTarget
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {Vibe64ManagedExecutionProvider} dependencies.resourceProvider
 * @param {StopVibe64Execution} dependencies.stopManagedExecution
 * @param {(projectRoot: string) => Promise<object>} [dependencies.readBrowserSuites] the session source's Stack-declared
 *   browser suites; Genesis's inspection of them when absent
 */
function createAgentPreviewBrowserTests({
  state,
  workerRegistry,
  launchTarget,
  publishSessionChanged,
  resourceProvider,
  stopManagedExecution,
  readBrowserSuites
}) {
  function testApprovalStatus(sessionId) {
    const pending = state.browserTestRuns.get(sessionId);
    return pending?.admissionId ? { admissionId: pending.admissionId, state: pending.state, expiresAt: pending.expiresAt } : null;
  }

  function playwrightStatus(sessionId) {
    const pending = state.browserTestRuns.get(sessionId);
    return {
      ok: true,
      run: pending ? {
        id: pending.id,
        targetId: pending.targetId,
        state: pending.state,
        startedAt: pending.startedAt,
        elapsedMs: Date.now() - Date.parse(pending.startedAt)
      } : null
    };
  }

  async function cancelPlaywrightRun(sessionId, runId) {
    const pending = state.browserTestRuns.get(sessionId);
    if (!pending || pending.id !== runId) return commandFailure("That browser test is no longer active. Check playwright status before cancelling another run.", "vibe64_test_run_unavailable");
    pending.cancelling ||= finishCancellation(sessionId, pending).finally(() => {
      pending.cancelling = null;
    });
    return pending.cancelling;
  }

  async function finishCancellation(sessionId, pending) {
    pending.interrupt();
    let result = await pending.completion;
    if (result?.previewRecoveryRequired) {
      if (pending.targetId) {
        result = await launchTarget.retryPreviewTestCleanup(sessionId);
      } else {
        pending.cleanupExecutionIds ||= new Set(result.cleanupExecutionIds || [result.execution?.id]);
        await drainBrowserTestExecutions(pending.cleanupExecutionIds, stopManagedExecution);
        result = { ...result, previewRecoveryRequired: pending.cleanupExecutionIds.size > 0 };
      }
      if (!result.previewRecoveryRequired && state.browserTestRuns.get(sessionId) === pending) {
        state.browserTestRuns.delete(sessionId);
        await publishSessionChanged(sessionId, { projectSlug: pending.projectSlug });
      }
    }
    if (result?.previewRecoveryRequired) return result;
    return { ok: true, cancelled: true, runId: pending.id, message: "Browser test finished and Preview cleanup completed." };
  }

  function cancelTestApproval({ projectSlug, sessionId, admissionId }, reason = "cancelled") {
    const pending = state.browserTestRuns.get(sessionId);
    if (!pending || pending.projectSlug !== projectSlug || pending.admissionId !== admissionId || pending.state !== "waiting") {
      return commandFailure("This test request is no longer waiting for approval.", "vibe64_test_approval_unavailable");
    }
    pending.cancel(reason);
    return { ok: true, cancelled: true, sessionId };
  }

  /**
   * Hands a waiting browser test the start its retry authorizes.
   * @param {{ projectSlug: string, sessionId: string, admissionId: string }} identity
   * @param {(start: object) => Promise<object>} authorizeStart
   */
  async function resumeTestApproval({ projectSlug, sessionId, admissionId }, authorizeStart) {
    const pending = state.browserTestRuns.get(sessionId);
    if (!pending || pending.projectSlug !== projectSlug || pending.admissionId !== admissionId) {
      return commandFailure("The original test request has ended. Run the test command again.", "vibe64_test_approval_request_ended");
    }
    if (["resuming", "running"].includes(pending.state)) return { ok: true, accepted: true, replayed: true, sessionId };
    if (pending.state !== "waiting" || Date.now() >= Date.parse(pending.expiresAt)) {
      return commandFailure("This test approval has expired or is no longer available.", "vibe64_test_approval_expired");
    }
    // The command's promise remains its result owner. HTTP only acknowledges
    // the handoff; a lost dashboard response never launches a second test.
    pending.resume(authorizeStart);
    await publishSessionChanged(sessionId, { projectSlug });
    return { ok: true, accepted: true, sessionId };
  }

  async function withTestApproval(sessionId, input, options, targetId, operation, validate) {
    // A browser test's progress text has nowhere to go when its caller streams none.
    const { onOutput = doNothing } = options;
    const run = (startTarget) => launchTarget.withPreviewTarget(sessionId, targetId, async (token, { testData = false } = {}) => {
      const pending = state.browserTestRuns.get(sessionId);
      if (pending) {
        // A Stack-declared suite's target is the Stack's, which status shows as any run's.
        pending.targetId ||= targetId;
        // What the run's suite, started by its wrapper with the run's token, may open: its target's test database or
        // none; and on a test-data target the port of its first app server ({port}, worker i's being {port}+i).
        pending.testData = testData;
        pending.appPort = testData
          ? Number((await launchTarget.launchStatus(sessionId))?.activeTerminal?.metadata?.port) || 0
          : 0;
      }
      if (pending?.admissionId) {
        pending.state = "running";
        await publishSessionChanged(sessionId, { projectSlug: pending.projectSlug });
      }
      options.signal.throwIfAborted();
      return operation(token);
    }, {
      startTarget: startTarget ? (start) => startTarget(async () => {
        options.signal.throwIfAborted();
        await validate();
        options.signal.throwIfAborted();
        return start();
      }) : undefined,
      signal: options.signal,
      workers: Number.isSafeInteger(input.workers) && input.workers > 0 ? input.workers : 0,
      onState: (targetState) => {
        const pending = state.browserTestRuns.get(sessionId);
        if (pending) pending.state = targetState;
      },
      waitUntilReady: async (terminal, { restoring = false } = {}) => {
        const waited = await waitForPreviewReady(launchTarget, sessionId, {
          terminal,
          signal: restoring ? null : options.signal
        });
        if (!waited.ok) {
          throw new Error(waited.status?.error || (waited.timeout
            ? "Timed out waiting for Preview readiness." : "Preview failed to become ready."));
        }
      }
    });
    const result = await run();
    const admission = result?.details?.admission;
    if (result?.code !== "vibe64_capacity_rejected" || admission?.outcome !== "unavailable" ||
        !admission.actions?.includes("recheck")) return result;
    options.signal.throwIfAborted();
    const { descriptor } = await validate();
    const provider = resourceProvider();
    const identity = { projectSlug: descriptor.project.slug, sessionId, admissionId: admission.id };
    const wait = await provider.beginWorkflowApprovalWait({
      ...identity,
      parentExecutionId: input.parentExecutionId,
      controlGenerationId: descriptor.controlGenerationId
    });
    let outcome = "interrupted";
    let timer;
    const pending = state.browserTestRuns.get(sessionId);
    Object.assign(pending, identity, { state: "waiting", expiresAt: wait.expiresAt });
    const decision = new Promise((resolve) => {
      pending.cancel = (reason) => {
        if (pending.state !== "waiting") return;
        pending.state = reason;
        outcome = reason;
        resolve(null);
      };
      pending.resume = (authorize) => {
        if (pending.state !== "waiting") return;
        pending.state = "resuming";
        clearTimeout(timer);
        resolve(authorize);
      };
    });
    const abort = () => pending.cancel("interrupted");
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    timer = setTimeout(() => pending.cancel("expired"), Math.max(0, Date.parse(wait.expiresAt) - Date.now()));
    try {
      onOutput(
        "Waiting for resources. Normal Preview has been restored. Retry or Cancel in Vibe64 within five minutes; tests have not run.\n"
      );
      await publishSessionChanged(sessionId, { projectSlug: pending.projectSlug });
      const authorizeStart = await decision;
      if (!authorizeStart) {
        return commandFailure(
          outcome === "expired" ? "The resource wait expired. Tests were not run."
            : outcome === "cancelled" ? "The resource wait was cancelled. Tests were not run."
              : "The original test command ended. Tests were not run.",
          `vibe64_test_approval_${outcome}`,
          { details: result.details }
        );
      }
      options.signal.throwIfAborted();
      await validate();
      outcome = "resumed";
      return await run(authorizeStart);
    } catch (error) {
      if (options.signal.aborted) outcome = "interrupted";
      error.details = { ...error.details, admission };
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      await provider.endWorkflowApprovalWait({ ...identity, outcome });
    }
  }

  async function playwrightRun(sessionId, input, options = {}) {
    input = structuredClone(input);
    if (state.browserTestRuns.has(sessionId) && !input.testRunToken) {
      return commandFailure(
        "A browser test still owns this session. Use vibe64-helper playwright status, then cancel its run ID or wait for completion.",
        "vibe64_test_approval_busy"
      );
    }
    const admission = launchTarget.previewTestRunAdmission(sessionId, normalizeText(input.testRunToken));
    if (admission) return admission;
    const parent = input.testRunToken ? state.browserTestRuns.get(sessionId) : null;
    const cancellation = new AbortController();
    const completion = Promise.withResolvers();
    const pending = !input.testRunToken ? {
      id: crypto.randomUUID(),
      projectSlug: workerRegistry.sessionProjectSlug(sessionId),
      targetId: input.targetId || "",
      state: "starting",
      startedAt: new Date().toISOString(),
      completion: completion.promise,
      children: [],
      interrupt: () => cancellation.abort()
    } : null;
    if (pending) {
      state.browserTestRuns.set(sessionId, pending);
    }
    let result;
    try {
      // A run with a target gets its own directory for its sign-in states, removed when the run ends however its
      // wrapper and suite ended. Its wrapper and the managed browser run as executions of their own: the session's
      // group, which they share, reaches it.
      if (pending && (input.targetId || input.restorePreview === true)) {
        pending.stateDirectory = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-run-"));
        await chmod(pending.stateDirectory, 0o770);
      }
    } catch (error) {
      state.browserTestRuns.delete(sessionId);
      return commandFailure(`Vibe64 could not make the browser test's own directory: ${error.message}`, "vibe64_managed_playwright_run_failed");
    }
    options = {
      ...options,
      signal: AbortSignal.any([options.signal, cancellation.signal, parent?.signal].filter(Boolean))
    };
    if (pending) pending.signal = options.signal;
    if (parent) parent.children.push(completion.promise);
    const stopping = () => {
      if (pending && ["starting", "running"].includes(pending.state)) pending.state = "stopping";
    };
    options.signal.addEventListener("abort", stopping, { once: true });
    try {
      result = await runRegisteredPlaywrightCommand(sessionId, input, {
        browserWorkers: state.browserWorkers,
        onOutput: options.onOutput,
        signal: options.signal,
        stateDirectory: pending?.stateDirectory || parent?.stateDirectory || "",
        appPort: input.testRunToken ? parent?.appPort || 0 : 0,
        ...(readBrowserSuites ? { readBrowserSuites } : {}),
        // A suite that serves itself opens the browser-test database, as a test target's suite does.
        runCommand: async (request, { servesItself = false } = {}) => {
          if (pending && !input.targetId) pending.state = "running";
          const commandResult = await workerRegistry.runBrowserCommand(request, {
            testData: servesItself || (Boolean(input.testRunToken) && parent?.testData === true)
          });
          // The scoped wrapper may exit before its independently managed child.
          // Restoration must wait for every registered child to finish draining.
          const children = pending ? await Promise.all(pending.children) : [];
          const incomplete = [...children, commandResult].filter(browserTestNeedsCleanup);
          return incomplete.length ? {
            ...incomplete[0],
            cleanupExecutionIds: [...new Set(incomplete.flatMap(entry => entry.cleanupExecutionIds || [entry.execution?.id]))]
          } : commandResult;
        },
        // A declared suite's run asks for its own worker count: one app server unless --workers asks for more.
        withTarget: (targetId, operation, validate, overrides = {}) => {
          const runInput = { ...input, ...overrides };
          return withTestApproval(sessionId, runInput, options, targetId, operation, validate);
        }
      });
      if (browserTestNeedsCleanup(result)) {
        result = { ...result, previewRecoveryRequired: true };
        if (pending) pending.state = "cleanup_required";
      }
      if (result?.previewRestorePending) (options.onOutput || doNothing)(PREVIEW_RESTORE_PENDING_NOTE);
      return result;
    } catch (error) {
      result = commandFailure(error.message, error.code || "vibe64_managed_playwright_run_failed");
      return result;
    } finally {
      options.signal.removeEventListener("abort", stopping);
      if (pending?.stateDirectory) await removeTree(pending.stateDirectory);
      completion.resolve(result);
      if (pending && !result?.previewRecoveryRequired && state.browserTestRuns.get(sessionId) === pending) {
        state.browserTestRuns.delete(sessionId);
        await publishSessionChanged(sessionId, { projectSlug: pending.projectSlug });
      }
    }
  }

  return Object.freeze({
    cancelPlaywrightRun,
    cancelTestApproval,
    playwrightRun,
    playwrightStatus,
    resumeTestApproval,
    testApprovalStatus
  });
}

export {
  createAgentPreviewBrowserTests
};
