import {
  codexAppServerAgentRun,
  codexAppServerInterruptUnavailableResponse as nativeCodexAppServerInterruptUnavailableResponse,
  codexAppServerFrozenTurnInterruptResponse as nativeCodexAppServerFrozenTurnInterruptResponse
} from "@jskit-ai/assistant-core/server/codex-turn";
import { curatedCodexProvider } from "@local/vibe64-core/shared/curatedCodexProviders";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { captureProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { terminalNamespaceAdmissionFailure } from "@local/vibe64-execution/server/terminalSessions";
import { vibe64HostContextEnvironment, vibe64HostContextRegistry } from "@local/vibe64-genesis/server";
import {
  CODEX_APP_SERVER_EXECUTION_MODES, codexAppServerRuntimeBaseDir, codexAppServerRuntimeHost
} from "@local/vibe64-runtime/server/codexAppServerAgent";
import { codexAppServerThreadSettings } from "@local/vibe64-runtime/server/codexAppServerSessionBridge";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { agentSessionCommandEnvironmentIsHealthy } from "./agentCommandEnvironment.js";
import { codexThreadIdForWorkdir } from "./codexConversationStorage.js";
import { codexAgentSettingsFromSession, codexThreadModelProvider } from "./codexRuntimeHost.js";
import { codexTerminalNamespace } from "./terminalShared.js";
import { subscribeUnixCommandControlChanges } from "./unixJsonCommand.js";
import {
  readTestMachineChecks, reportGenesisGuidanceUnavailable, reportHostGuidanceCut, withTestMachineChecks
} from "./sessionGuidanceInput.js";
import { settledSessionGuidance } from "./settledSessionGuidance.js";
import { learningSessionExecutionRoot } from "./mainConversationContext.js";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-core/server/types").CodexProviderConnectionStore} CodexProviderConnectionStore */
/** @typedef {import("./types.js").CodexAppServerRunOwner} CodexAppServerRunOwner */
/** @typedef {import("./types.js").CodexRuntimeHost} CodexRuntimeHost */
/** @typedef {import("./types.js").CodexSessionRuntimeHost} CodexSessionRuntimeHost */
/** @typedef {import("./types.js").CodexSessionEnvironment} CodexSessionEnvironment */

const CODEX_AGENT_TURN_INTERRUPT_FAILED_CODE = "vibe64_codex_turn_interrupt_failed";

function codexAppServerInterruptUnavailableResponse(input = {}) {
  return nativeCodexAppServerInterruptUnavailableResponse(input, CODEX_AGENT_TURN_INTERRUPT_FAILED_CODE);
}

function codexAppServerFrozenThreadDeleteResponse(threadId = "") {
  return {
    deleted: false,
    ok: true,
    status: "notFound",
    threadId: normalizeText(threadId)
  };
}

function codexAppServerFrozenTurnInterruptResponse(input = {}) {
  return nativeCodexAppServerFrozenTurnInterruptResponse(input);
}

/**
 * The refusal for a session whose Codex admission is frozen (a renewal or
 * stop holds it), with the freeze's own code and sentence; null when admitted.
 * @param {string} sessionId
 */
function codexAppServerAdmissionError(sessionId = "") {
  const failure = terminalNamespaceAdmissionFailure(
    codexTerminalNamespace(sessionId)
  );
  if (!failure) {
    return null;
  }
  return Object.assign(vibe64Error(failure.error, failure.code, { status: 409 }), { retryable: false });
}

function assistantSessionClosingError() {
  return vibe64Error("The assistant session is closing.", "vibe64_assistant_session_closing", { status: 409 });
}

/**
 * @param {object | null} projectContext the request's project context
 * @param {() => Promise<unknown>} operation
 */
function runWithCodexAppServerProjectContext(projectContext, operation) {
  if (projectContext?.targetRoot || projectContext?.learningScope) {
    return runWithProjectRequestContext(projectContext, operation);
  }
  return operation();
}

/**
 * Application account, session and guidance preparation. Native acquisition and
 * recovery remain in the supplied existing run/provider owner.
 * @param {object} host
 * @param {CodexRuntimeHost} host.runtimeHost
 * @param {CodexSessionRuntimeHost} host.sessionRuntimeHost
 * @param {CodexSessionEnvironment} host.sessionEnvironment
 * @param {CodexProviderConnectionStore} host.providerConnections
 * @param {RuntimeEnv} host.env
 * @param {RuntimeLogger} host.logger
 * @param {import("./types.js").CheckRunner | null} [host.checkRunner] the host's, asked as a thread's context is bound
 *   and its instructions read whether a test machine takes the workspace's checks (sessionGuidanceInput.js): Codex
 *   builds the context in synchronous getters, and every one of them reaches it here
 * @param {CodexAppServerRunOwner} host.runOwner read when a preparation runs, after the owner exists
 */
function createCodexSessionProviderHost(host) {
  const { runtimeHost, sessionRuntimeHost, sessionEnvironment, providerConnections, env, logger, checkRunner } = host;
  const { codexAppServerProviderKey, codexAppServerProviderKeyFields } = runtimeHost;
  const { createRuntimeForSession, createStoreForSession } = sessionRuntimeHost;
  const { codexManagedCommandEnv, vibe64SessionContextInput } = sessionEnvironment;
  // host.runOwner is intentionally lazy: this inert facility is constructed
  // before the native owner that will later invoke its preparations.

  async function prepareCodexAppServerSessionProvider(sessionId, options, providerKey, identity) {
    const { learningRuntime, ...nativeOptions } = options;
    const projectContext = captureProjectRequestContext();
    const runtimeRoot = codexAppServerRuntimeBaseDir({ env });
    /** @param {Vibe64SessionRuntime} runtime */
    async function readProviderSession(runtime) {
      if (options.renewalId) {
        const session = await runtime.getSessionForRenewalWithoutSource(sessionId);
        if ([VIBE64_SESSION_STATUS.RENEWAL_PENDING, VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING].includes(session.status)) {
          if (normalizeText(session.metadata?.renewal_id) !== options.renewalId) {
            throw vibe64Error("The assistant belongs to a different renewal reservation.", "vibe64_session_renewal_private", {
              messageCode: "vibe64_session_renewal_assistant_private"
            });
          }
          return session;
        }
      }
      return runtime.getSessionWithoutSource(sessionId);
    }
    const hostEnvironment = await vibe64HostContextEnvironment(runtimeRoot);
    return {
      preserveProcessExitProof: options.executionMode !== CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      owner: {
        sessionKey: codexTerminalNamespace(sessionId),
        sessionId,
        projectContext,
        workdir: identity.workdir
      },
      observation: codexAppServerObservation({ sessionId, providerKey, projectContext }),
      resources: host.runOwner.runtimeLifecycle.resources(providerKey),
      get parameters() {
        return {
          ...nativeOptions,
          terminalEnv: { ...options.terminalEnv, ...hostEnvironment },
          logger,
          readInstructions: async (params, threadId) => {
            // Scoped consumers supply the current prompt on start/resume. Reading
            // the provider's construction options here would restore an old prompt
            // during an unrelated control check after their catalogue changes.
            if (options.assistantScope) return undefined;
            // A source-less learning root has no project guidance to read.
            if (await learningSessionExecutionRoot(learningRuntime, sessionId)) return undefined;
            const registry = await vibe64HostContextRegistry(runtimeRoot);
            const binding = params.hostContext
              ? { promptContext: params.hostContext, workdir: params.cwd }
              : registry.get(threadId);
            if (!binding) return undefined;
            const promptContext = withTestMachineChecks(binding.promptContext, await readTestMachineChecks(checkRunner));
            return await settledSessionGuidance({ ...binding, promptContext }, {
              onGenesisUnavailable: reportGenesisGuidanceUnavailable(logger, { engineId: "codex", sessionId }),
              onHostGuidanceCut: reportHostGuidanceCut(logger, { engineId: "codex", sessionId })
            });
          },
          bindThreadContext: async (threadId, hostContext, params) => {
            if (await learningSessionExecutionRoot(learningRuntime, sessionId)) return;
            const registry = await vibe64HostContextRegistry(runtimeRoot);
            await registry.register(threadId, withTestMachineChecks(hostContext, await readTestMachineChecks(checkRunner)), params.cwd);
          },
          prepareAuth: (requestedProvider) => runWithCodexAppServerProjectContext(projectContext, async () => {
            if (curatedCodexProvider(requestedProvider)) {
              await providerConnections.threadConfig(requestedProvider);
              return "external";
            }
            if (options.assistantScope) return "native";
            const runtime = await createRuntimeForSession();
            const session = await readProviderSession(runtime);
            const selection = vibe64AssistantSelectionFromMetadata(session.metadata, { required: false });
            if (session.metadata?.codex_routing_home_provider && curatedCodexProvider(selection?.modelProviderId)) {
              await providerConnections.runtimeOptions(selection.modelProviderId);
              return "external";
            }
            return "native";
          }),
          prepareThreadParams: async (params) => {
            const modelProvider = codexThreadModelProvider(params, options.routingModelProviderId);
            return { ...params, modelProvider, config: { ...params.config, ...await providerConnections.threadConfig(modelProvider) } };
          },
          prepareThreadEnvironment: (threadEnv) => runWithCodexAppServerProjectContext(projectContext, async () => {
            host.runOwner.runtimeLifecycle.assertOpen();
            if (host.runOwner.runtimeLifecycle.sessionClosures.has(codexTerminalNamespace(sessionId))) {
              throw assistantSessionClosingError();
            }
            const admissionError = codexAppServerAdmissionError(sessionId);
            if (admissionError) throw admissionError;
            if (options.assistantScope) return threadEnv;
            if (await agentSessionCommandEnvironmentIsHealthy(threadEnv)) return threadEnv;
            const runtime = await createRuntimeForSession();
            const session = await readProviderSession(runtime);
            if (sessionIsClosing(session) || session.status === VIBE64_SESSION_STATUS.ARCHIVED) {
              throw assistantSessionClosingError();
            }
            const current = { ...threadEnv, ...await codexManagedCommandEnv({ runtime, session, sessionId }) };
            if (!await agentSessionCommandEnvironmentIsHealthy(current)) {
              throw new Error("The assistant's current tool connections did not pass their health checks.");
            }
            return current;
          })
        };
      },
      async prepareResumeGuard() {
        if (host.runOwner.runtimeLifecycle.sessionClosures.has(codexTerminalNamespace(sessionId))) {
          throw assistantSessionClosingError();
        }
        if (options.assistantScope) return null;
        // Renewal owns a hidden successor before its first handover turn.
        // Keep the normal high-frequency read bounded; only that exact
        // reservation uses its internal snapshot for the observation guard.
        const session = options.renewalId ? await readProviderSession(await createRuntimeForSession()) : null;
        const run = session
          ? codexAppServerAgentRun(session)
          : await host.runOwner.readAgentRunForSession(await createStoreForSession(sessionId), sessionId);
        return { run };
      },
      async prepareResume(threadId, params) {
        host.runOwner.runtimeLifecycle.assertOpen();
        if (options.assistantScope) return null;
        const runtime = await createRuntimeForSession();
        const session = await readProviderSession(runtime);
        if (sessionIsClosing(session) || session.status === VIBE64_SESSION_STATUS.ARCHIVED) {
          throw assistantSessionClosingError();
        }
        const learningRoot = await learningSessionExecutionRoot(runtime, sessionId);
        if (learningRoot && normalizeText(params.cwd) && normalizeText(params.cwd) !== learningRoot) {
          throw new Error("The learning thread belongs to a different native execution root.");
        }
        const workdir = learningRoot || normalizeText(params.cwd || options.workdir) || sessionSourcePath(session);
        if (!learningRoot) {
          const registry = await vibe64HostContextRegistry(runtimeRoot);
          const kind = threadId === codexThreadIdForWorkdir(session, workdir) ? "main" : "temporary";
          const promptContext = withTestMachineChecks(vibe64SessionContextInput(kind), await readTestMachineChecks(checkRunner));
          await registry.register(threadId, promptContext, workdir);
        }
        const agentSettings = codexAgentSettingsFromSession(session);
        return {
          workdir,
          get settings() {
            return codexAppServerThreadSettings({ agentSettings, cwd: workdir });
          }
        };
      },
      runInContext: operation => runWithCodexAppServerProjectContext(projectContext, operation),
      controls: {
        subscribe: subscribeUnixCommandControlChanges,
        get available() {
          return !host.runOwner.runtimeLifecycle.closing &&
            !host.runOwner.runtimeLifecycle.sessionClosures.has(codexTerminalNamespace(sessionId));
        }
      }
    };
  }

  function codexAppServerSessionProviderContext(sessionId, options) {
    return {
      sessionId,
      providerOptions: options,
      get providerKey() {
        return codexAppServerProviderKey(sessionId, options);
      },
      keyFields: codexAppServerProviderKeyFields,
      assertAdmission() {
        const error = codexAppServerAdmissionError(sessionId);
        if (error) throw error;
      },
      prepare: (providerKey, identity) =>
        prepareCodexAppServerSessionProvider(sessionId, options, providerKey, identity),
      get closing() {
        return host.runOwner.runtimeLifecycle.closing;
      },
      runOwner: host.runOwner,
      get runtimeHost() {
        return codexAppServerRuntimeHost({ ...options, preserveProcessExitProof: false });
      }
    };
  }

  function codexAppServerRecoveryEvent(owner, event, error) {
    const sessionId = owner.sessionId;
    if (event === "lost") {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.codex_observation",
        event: "vibe64.codex_observation.lost",
        sessionId,
        code: error.code,
        error: error.message,
        cause: error.cause?.message || ""
      }, "Codex observation was lost; verifying that work stops.");
    } else if (event === "stopFailed") {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.codex_observation",
        event: "vibe64.codex_observation.stop_failed",
        sessionId,
        code: error.code,
        error: error.message,
        cause: error.cause?.message || ""
      }, "Codex stop remains unconfirmed; connection checks will retry.");
    }
    if (event !== "lost") {
      vibe64SessionDebugLog(`server.codexTerminal.observation.${event}`, {
        sessionId,
        error: vibe64SessionDebugError(error)
      });
    }
  }

  function codexAppServerObservation({ sessionId, providerKey, projectContext }) {
    let recovery;
    function target(error) {
      if (recovery?.error !== error) {
        const controlFailure = error.cause?.code === "vibe64_agent_control_recovery_failed";
        recovery = {
          error,
          ...host.runOwner.runtimeLifecycle.managedSession(providerKey),
          message: controlFailure ? error.message
            : "Codex observation was lost. Work is stopped; use Resume or Send to continue.",
          pendingMessage: controlFailure ? "Assistant tool recovery is waiting for a verified stop."
            : "Codex observation was lost. A stop is not yet confirmed."
        };
      }
      return recovery;
    }
    return host.runOwner.createObservation(sessionId, {
      projectContext,
      providerKey,
      target
    });
  }

  function codexAppServerConnectionPolicy(sessionId, connection) {
    const sessionKey = codexTerminalNamespace(sessionId);
    return {
      assertCurrent(session = null) {
        host.runOwner.runtimeLifecycle.assertOpen();
        if (
          host.runOwner.runtimeLifecycle.sessionClosures.has(sessionKey) || !connection.current ||
          (session && (sessionIsClosing(session) || session.status === VIBE64_SESSION_STATUS.ARCHIVED ||
            codexThreadIdForWorkdir(session, connection.workdir) !== connection.threadId))
        ) {
          throw Object.assign(vibe64Error(
            "The assistant session changed while its connection was being checked.",
            "vibe64_agent_session_changed",
            { status: 409 }
          ), { retryable: true });
        }
      },
      async readSession() {
        // A status request may outlive closure or renewal. Never attach its late
        // result to a removed/replaced session or reconnect a stopped provider.
        host.runOwner.runtimeLifecycle.assertOpen();
        const admissionError = codexAppServerAdmissionError(sessionId);
        if (admissionError) {
          throw admissionError;
        }
        const runtime = await createRuntimeForSession();
        const session = await runtime.getSessionWithoutSource(sessionId);
        return session;
      }
    };
  }

  return Object.freeze({
    codexAppServerSessionProviderContext,
    codexAppServerConnectionPolicy,
    codexAppServerRecoveryEvent,
    codexAppServerObservation
  });
}

export {
  CODEX_AGENT_TURN_INTERRUPT_FAILED_CODE,
  codexAppServerInterruptUnavailableResponse,
  codexAppServerFrozenThreadDeleteResponse,
  codexAppServerFrozenTurnInterruptResponse,
  createCodexSessionProviderHost, codexAppServerAdmissionError, runWithCodexAppServerProjectContext
};
