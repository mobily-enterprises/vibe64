import crypto from "node:crypto";
import { chmod, mkdtemp } from "node:fs/promises";
import path from "node:path";
import {
  browserTestNeedsCleanup,
  drainBrowserTestExecutions
} from "./browserTestCleanup.js";
import {
  runRegisteredPlaywrightCommand
} from "./agentPreviewBrowserWorker.js";
import { waitForPreviewReady } from "./agentPreviewStatusText.js";
import { targetTreeNote } from "./launchTree.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { commandFailure } from "./commandFailure.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { hostBrowserRunSlots } from "./browserRunSlots.js";
import { projectBrowserWorker, testRunKey } from "./agentPreviewCommandState.js";
import { prepareSessionTempFolder } from "@local/vibe64-runtime/server/sessionTempFolder";

// Why Preview still shows the test target after a run (outputTargetPreviewTests.js), in the run's own output.
const PREVIEW_RESTORE_PENDING_NOTE = "\nVibe64 keeps the test target in Preview for your next run. The previous Preview " +
  "returns when this turn ends, or as soon as Preview is ensured, restarted or stopped.\n";

/** @typedef {import("./types.js").AgentPreviewCommandState} AgentPreviewCommandState */
/** @typedef {import("./types.js").AgentPreviewWorkerRegistry} AgentPreviewWorkerRegistry */
/** @typedef {import("./types.js").OutputTargetTerminalController} OutputTargetTerminalController */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {typeof import("@local/vibe64-execution/server").vibe64ManagedExecutionProvider} Vibe64ManagedExecutionProvider */
/** @typedef {import("./types.js").StopVibe64Execution} StopVibe64Execution */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * A session's browser tests: the one run a session may have at a time, its
 * status and cancellation, and the wait for resources a test asks the person
 * to approve before it runs. A session's id is unique only in its project, so
 * each run is its project's (testRunKey): a command through a session's
 * control names the project it was prepared in (`projectSlug`), any other the
 * request's.
 * @param {object} dependencies
 * @param {AgentPreviewCommandState} dependencies.state
 * @param {AgentPreviewWorkerRegistry} dependencies.workerRegistry
 * @param {OutputTargetTerminalController} dependencies.launchTarget
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {Vibe64ManagedExecutionProvider} dependencies.resourceProvider
 * @param {StopVibe64Execution} dependencies.stopManagedExecution
 * @param {RuntimeLogger} dependencies.logger told when a run's own directory could not be removed
 * @param {(projectRoot: string) => Promise<object>} [dependencies.readBrowserSuites] the session source's Stack-declared
 *   browser suites; Genesis's inspection of them when absent
 * @param {ReturnType<typeof hostBrowserRunSlots>} [dependencies.browserRunSlots] the host's browser slots, which every
 *   session's run takes one of before it starts (browserRunSlots.js); the host's own shared slots when absent
 */
function createAgentPreviewBrowserTests({
  state,
  workerRegistry,
  launchTarget,
  publishSessionChanged,
  resourceProvider,
  stopManagedExecution,
  logger,
  readBrowserSuites,
  // readable-check: allow dependency-default - optional operation: a caller that gives no slots takes the host's shared ones
  browserRunSlots = hostBrowserRunSlots()
}) {
  /**
   * The session source of the browser worker the command names, as the editor registered it for the project's session
   * of the id (a session's id is unique only in its project); "" when none is.
   */
  function registeredSessionSource(sessionId, input, projectSlug) {
    return normalizeText(projectBrowserWorker(state, sessionId, input.browserSocketPath, projectSlug)?.worktreePath);
  }

  /** The session's browser test run, of the project named, the request's, or the session's registered one. */
  function sessionTestRun(sessionId, projectSlug = "") {
    return state.browserTestRuns.get(testRunKey(workerRegistry.sessionProjectSlug(sessionId, projectSlug), sessionId));
  }

  /** The waiting run a test approval names, by its project, session and admission. */
  function approvalRun({ projectSlug, sessionId, admissionId }) {
    return [...state.browserTestRuns.values()].find((run) => run.sessionId === sessionId && run.projectSlug === projectSlug &&
      run.admissionId === admissionId) || null;
  }

  /** Forgets the run, unless another took its place meanwhile, and tells the session's pages. */
  async function forgetRun(pending) {
    if (state.browserTestRuns.get(pending.key) !== pending) return;
    state.browserTestRuns.delete(pending.key);
    await publishSessionChanged(pending.sessionId, { projectSlug: pending.projectSlug });
  }

  /**
   * A listed run's end, however it ended: its own directory removed, its result given to whoever waits for it (a cancel
   * among them), and the run forgotten unless Preview still needs its cleanup. A directory that can't be removed is only
   * logged and left in the temporary folder: it never keeps the run listed, which would refuse the session's every later
   * browser test as busy and leave a cancel waiting until a restart.
   * @param {object | null} pending the listed run; null for a test command a run's suite started
   * @param {{ resolve: (result: object) => void }} completion
   * @param {object} result
   */
  async function endRun(pending, completion, result) {
    if (pending?.stateDirectory) {
      try {
        await removeTree(pending.stateDirectory);
      } catch (error) {
        logOperationalEvent(logger, "warn", {
          component: "vibe64.agent_preview",
          event: "vibe64.agent_preview.browser_test_directory_kept",
          code: String(error?.code || ""),
          error: String(error?.message || error),
          sessionId: pending.sessionId,
          projectSlug: pending.projectSlug,
          runId: pending.id,
          directory: pending.stateDirectory
        }, "A browser test's own directory could not be removed; the run ended all the same.");
      }
    }
    completion.resolve(result);
    if (pending && !result?.previewRecoveryRequired) await forgetRun(pending);
  }

  function testApprovalStatus(sessionId, projectSlug = "") {
    const pending = sessionTestRun(sessionId, projectSlug);
    return pending?.admissionId ? { admissionId: pending.admissionId, state: pending.state, expiresAt: pending.expiresAt } : null;
  }

  function playwrightStatus(sessionId, projectSlug = "") {
    const pending = sessionTestRun(sessionId, projectSlug);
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

  async function cancelPlaywrightRun(sessionId, runId, projectSlug = "") {
    const pending = sessionTestRun(sessionId, projectSlug);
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
      if (!result.previewRecoveryRequired) await forgetRun(pending);
    }
    if (result?.previewRecoveryRequired) return result;
    return { ok: true, cancelled: true, runId: pending.id, message: "Browser test finished and Preview cleanup completed." };
  }

  function cancelTestApproval({ projectSlug, sessionId, admissionId }, reason = "cancelled") {
    const pending = approvalRun({ projectSlug, sessionId, admissionId });
    if (!pending || pending.state !== "waiting") {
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
    const pending = approvalRun({ projectSlug, sessionId, admissionId });
    if (!pending) {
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

  async function withTestApproval(key, sessionId, input, options, targetId, operation, validate) {
    // A browser test's progress text has nowhere to go when its caller streams none.
    const { onOutput = doNothing } = options;
    const run = (startTarget) => launchTarget.withPreviewTarget(sessionId, targetId, async (token, {
      testData = false,
      targetTree = null
    } = {}) => {
      // Every run on a test-data target says which tree it tests, and whether its target was reused or started again.
      if (targetTree) onOutput(targetTreeNote(targetTree));
      const pending = state.browserTestRuns.get(key);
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
        const pending = state.browserTestRuns.get(key);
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
    const pending = state.browserTestRuns.get(key);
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

  /**
   * @param {string} sessionId
   * @param {object} input
   * @param {{ projectSlug?: string, signal?: AbortSignal, onOutput?: (chunk: string) => void }} [options] projectSlug:
   *   the project the session's control was prepared in
   */
  async function playwrightRun(sessionId, input, options = {}) {
    input = structuredClone(input);
    const projectSlug = workerRegistry.sessionProjectSlug(sessionId, options.projectSlug);
    const key = testRunKey(projectSlug, sessionId);
    if (state.browserTestRuns.has(key) && !input.testRunToken) {
      return commandFailure(
        "A browser test still owns this session. Use vibe64-helper playwright status, then cancel its run ID or wait for completion.",
        "vibe64_test_approval_busy"
      );
    }
    const admission = launchTarget.previewTestRunAdmission(sessionId, normalizeText(input.testRunToken));
    if (admission) return admission;
    const parent = input.testRunToken ? state.browserTestRuns.get(key) : null;
    const cancellation = new AbortController();
    const completion = Promise.withResolvers();
    const pending = !input.testRunToken ? {
      id: crypto.randomUUID(),
      key,
      projectSlug,
      sessionId,
      targetId: input.targetId || "",
      state: "starting",
      startedAt: new Date().toISOString(),
      completion: completion.promise,
      children: [],
      interrupt: () => cancellation.abort()
    } : null;
    if (pending) {
      state.browserTestRuns.set(key, pending);
    }
    let result;
    try {
      // A run with a target gets its own directory for its sign-in states, removed when the run ends however its
      // wrapper and suite ended. Its wrapper and the managed browser run as executions of their own: the session's
      // group, which they share, reaches it. It is in the session's own temporary folder, which only units of the
      // sessions its person made see, never in the workspace's, where another person's units could list it.
      if (pending && (input.targetId || input.restorePreview === true)) {
        const sessionTemp = await prepareSessionTempFolder(registeredSessionSource(sessionId, input, projectSlug));
        if (!sessionTemp) throw new Error("this session's browser is not registered, or its folder is gone");
        pending.stateDirectory = await mkdtemp(path.join(sessionTemp, "vibe64-playwright-run-"));
        await chmod(pending.stateDirectory, 0o770);
      }
    } catch (error) {
      result = commandFailure(`Vibe64 could not make the browser test's own directory: ${error.message}`, "vibe64_managed_playwright_run_failed");
      // The run was already listed (status showed it, a cancel may be waiting for it): it ends like any other run,
      // its directory removed when it was made and only its mode failed.
      await endRun(pending, completion, result);
      return result;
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
    // A session's own run takes one of the host's browser slots (browserRunSlots.js) and holds it to its end; a test
    // command its suite starts runs in its run's slot.
    let freeSlot = () => {};
    try {
      if (pending) {
        const say = options.onOutput || doNothing;
        const onWait = (line) => {
          pending.state = "queued";
          say(`Vibe64 is ${line}\n`);
        };
        const slot = await browserRunSlots.take({ signal: options.signal, onWait });
        if (!slot) {
          const message = "The browser test was stopped while it waited for a browser slot on this host. Tests were not run.";
          result = commandFailure(message, "vibe64_managed_playwright_run_cancelled");
          return result;
        }
        freeSlot = slot;
        if (pending.state === "queued") pending.state = "starting";
      }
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
          return withTestApproval(key, sessionId, runInput, options, targetId, operation, validate);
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
      freeSlot();
      options.signal.removeEventListener("abort", stopping);
      await endRun(pending, completion, result);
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
