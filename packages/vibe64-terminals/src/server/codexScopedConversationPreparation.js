import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { beginTerminalNamespaceOperation } from "@local/vibe64-execution/server/terminalSessions";
import { codexAppServerReadOnlyThreadSettings } from "@jskit-ai/assistant-core/server/codex-configuration";
import {
  assertCodexAppServerHelperOutputWithinLimit,
  codexAppServerHelperIsolation,
  codexAppServerThreadSettings,
  codexAppServerTurnSettings,
  codexAppServerHelperThreadResumePreparation,
  codexAppServerHelperThreadStartPreparation,
  prepareCodexAppServerHelperTurn
} from "@local/vibe64-runtime/server/codexAppServerSessionBridge";
import {
  normalizeVibe64AgentTaskResult,
  effectiveVibe64AgentExecutionSettings,
  vibe64AgentExecutionProfileAuditSnapshot
} from "@local/vibe64-runtime/shared";
import { directoryExists, codexTerminalNamespace } from "./terminalShared.js";
import {
  codexAppServerAdmissionError,
  codexAppServerInterruptUnavailableResponse,
  codexAppServerFrozenThreadDeleteResponse,
  codexAppServerFrozenTurnInterruptResponse
} from "./codexSessionProviderHost.js";
import { hasOwn } from "./hasOwn.js";
import { isRecord, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("./types.js").CodexConversationPreparation} CodexConversationPreparation */
/** @typedef {import("./types.js").CodexHelperPreparation} CodexHelperPreparation */
/** @typedef {import("./types.js").CodexRuntimeHost} CodexRuntimeHost */
/** @typedef {import("./types.js").CodexSessionRuntimeHost} CodexSessionRuntimeHost */
/** @typedef {import("./types.js").CodexAccountPreparation} CodexAccountPreparation */
/** @typedef {import("./types.js").CodexSessionEnvironment} CodexSessionEnvironment */

const CODEX_APP_SERVER_EPHEMERAL_PROGRESS_LIMIT = 24;

function codexAppServerConversationResponse(text = "") {
  const rawText = String(text || "").trim();
  const outcome = normalizeVibe64AgentTaskResult(rawText);
  return {
    message: outcome?.message || rawText,
    outcome,
    rawText
  };
}

function codexAppServerExpiredEphemeralConversation(conversationId = "", input = {}) {
  return {
    conversationExpired: true,
    conversationId: normalizeText(conversationId),
    error: "This Temporary AI task ended when Vibe64 restarted. Send the message again to start a new task.",
    message: "",
    ok: true,
    progressUpdates: [],
    rawText: "",
    runId: normalizeText(input.runId),
    status: "failed"
  };
}

/**
 * A detached chat turn's failure with its request details appended. A refusal
 * (AppError) keeps its status, code and message code, so its caller still sees it.
 * @param {unknown} error
 * @param {{ agentSettings?: object, executionProfile?: object | null, status?: string }} [options]
 */
function codexDetachedChatTurnError(error, options = {}) {
  const {
    agentSettings = {},
    executionProfile = null,
    status = ""
  } = options;
  const profile = isRecord(executionProfile) ? executionProfile : null;
  const settings = profile || effectiveVibe64AgentExecutionSettings(agentSettings);
  const terminalStatus = ["failed", "interrupted"].includes(normalizeText(status))
    ? normalizeText(status)
    : "";
  const requestDetails = [
    settings.model ? `model ${settings.model}` : "",
    settings.request?.reasoning !== false && settings.thinking
      ? `reasoning effort ${settings.thinking}`
      : "",
    terminalStatus ? `turn status ${terminalStatus}` : ""
  ].filter(Boolean);
  const message = normalizeText(error?.error || error?.message || error) || "Codex app-server turn failed.";
  const contextualMessage = requestDetails.length && !message.includes("Request details:")
    ? `${message}\n\nRequest details: ${requestDetails.join("; ")}.`
    : message;
  if (error instanceof AppError) {
    return new AppError(error.status, contextualMessage, {
      cause: error,
      code: error.code,
      details: error.details,
      headers: error.headers,
      messageCode: error.messageCode,
      messageParams: error.messageParams,
      params: error.params
    });
  }
  const contextualError = new Error(contextualMessage, { cause: error });
  contextualError.code = error?.code;
  contextualError.statusCode = error?.statusCode;
  // What tells the caller whether and how the failure can be retried travels with it.
  for (const key of ["retryable", "status", "details", "workdir"]) {
    if (error?.[key] !== undefined) contextualError[key] = error[key];
  }
  return contextualError;
}


/**
 * @param {object} dependencies
 * @param {CodexConversationPreparation} dependencies.conversationPreparation
 * @param {CodexHelperPreparation} dependencies.helperPreparation
 * @param {CodexRuntimeHost} dependencies.runtimeHost
 * @param {CodexSessionRuntimeHost} dependencies.sessionRuntimeHost
 * @param {CodexAccountPreparation} dependencies.accountPreparation
 * @param {CodexSessionEnvironment} dependencies.sessionEnvironment
 * @param {(vibe64User: object | null) => Promise<object>} dependencies.actorMetadata
 */
function createCodexScopedConversationPreparation({
  conversationPreparation: codexConversationPreparation,
  helperPreparation,
  runtimeHost,
  sessionRuntimeHost,
  accountPreparation,
  sessionEnvironment,
  actorMetadata: currentConversationActorMetadata
}) {
  const { codexAppServerRuntimeOptions } = runtimeHost;
  const {
    codexAppServerManagedThreadIdentity,
    codexAppServerHelperRuntimeOptionsForSession,
    codexAppServerRuntimeOptionsForSession
  } = sessionRuntimeHost;
  const { codexToolHomeResult } = accountPreparation;
  const { vibe64SessionContextInput } = sessionEnvironment;
  const {
    restoration: prepareCodexAppServerHelperRestoration,
    ownershipError: codexAppServerHelperOwnershipError
  } = helperPreparation;

  async function codexAppServerEphemeralScopePreparation(sessionId = "", input = {}, scope = {}) {
    const normalizedSessionId = normalizeText(sessionId);
    if (normalizeText(scope.id) !== normalizedSessionId) {
      throw new TypeError("Codex ephemeral conversation scope does not match its provider binding.");
    }
    const requestedWorkdir = normalizeText(scope.workdir);
    if (!path.isAbsolute(requestedWorkdir)) {
      throw new TypeError("Codex ephemeral conversation workdir must be absolute.");
    }
    const workdir = path.resolve(requestedWorkdir);
    if (!await directoryExists(workdir)) {
      throw new AppError(409, "The working folder of this Temporary AI task is no longer there. Reopen or recreate the session, then try again.", {
        code: "vibe64_codex_ephemeral_workdir_unavailable"
      });
    }
    const toolHome = await codexToolHomeResult({ agentSettings: input.agentSettings });
    if (toolHome.ok === false) {
      return { result: toolHome };
    }
    const providerOptions = {
      ...codexAppServerRuntimeOptions({
        session: { sessionId: normalizedSessionId },
        executionRoot: workdir,
        terminalEnv: scope.environment || {},
        toolHomeSource: toolHome.toolHomeSource,
        workdir
      }),
      assistantScope: scope,
      routingModelProviderId: input.agentSettings?.modelProviderId || "openai"
    };
    return {
      providerOptions,
      context: { assistantScope: scope, workdir },
      project(provider) {
        return {
          agentSettings: isRecord(input.agentSettings) ? input.agentSettings : {},
          assistantScope: scope,
          actorMetadata: {},
          helperRestore: null,
          executionRoot: workdir,
          ok: true,
          provider,
          providerOptions,
          runtime: null,
          session: null,
          toolHomeSource: toolHome.toolHomeSource,
          workdir
        };
      }
    };
  }

  async function codexAppServerConversationPreparation(sessionId = "", input = {}, options = {}) {
    const {
      assistantScope = null,
      runtime: resolvedRuntime = null,
      session: resolvedSession = null
    } = options;
    if (assistantScope) {
      return codexAppServerEphemeralScopePreparation(sessionId, input, assistantScope);
    }
    const context = await codexConversationPreparation.context(sessionId, {
      runtime: resolvedRuntime,
      session: resolvedSession
    });
    if (context.ok === false) {
      return { result: context };
    }
    const {
      runtime,
      session,
      executionRoot,
      toolHomeSource,
      workdir
    } = context;
    if (hasOwn(input, "executionProfile") && !isRecord(input.executionProfile)) {
      throw codexAppServerHelperOwnershipError(
        "The low-cost assistant execution profile is invalid."
      );
    }
    const helperTurn = isRecord(input.executionProfile);
    return {
      context,
      helperTurn,
      get helperRestoration() {
        return prepareCodexAppServerHelperRestoration({ runtime, session });
      },
      get projectRuntimeRoot() {
        return runtime.stateRoot;
      },
      get managedIdentity() {
        return codexAppServerManagedThreadIdentity(session, { executionRoot, workdir });
      },
      get providerOptions() {
        return (helperTurn
          ? codexAppServerHelperRuntimeOptionsForSession
          : codexAppServerRuntimeOptionsForSession)(session, {
          runtime,
          executionRoot,
          toolHomeSource,
          workdir
        });
      },
      async project(provider, providerOptions, helperRestore) {
        const agentSettings = isRecord(input.agentSettings) ? input.agentSettings : {};
        return {
          ...context,
          agentSettings,
          actorMetadata: isRecord(input.executionProfile)
            ? {}
            : await currentConversationActorMetadata(input.vibe64User || null),
          helperRestore,
          provider,
          providerOptions
        };
      }
    };
  }

  function codexAppServerConversationThreadPreparation(context = {}) {
    if (context.assistantScope) {
      return {
        settings: () => codexAppServerReadOnlyThreadSettings(
          codexAppServerThreadSettings({
            agentSettings: context.agentSettings,
            config: context.isolationConfig,
            cwd: context.workdir,
            systemPrompt: context.assistantScope.stableContext
          })
        )
      };
    }
    return {
      workdir: context.workdir,
      projectHooks: true,
      settings: config => codexAppServerThreadSettings({
        agentSettings: context.agentSettings,
        config,
        cwd: context.workdir,
        hostContext: vibe64SessionContextInput("temporary")
      })
    };
  }

  function appendCodexAppServerEphemeralProgress(state = {}, classification = {}) {
    const rawText = normalizeText(classification.text);
    const taskResult = normalizeVibe64AgentTaskResult(rawText);
    const text = taskResult?.kind === "continue" ? taskResult.message : rawText;
    if (!text) {
      return;
    }
    const progressUpdates = Array.isArray(state.progressUpdates) ? state.progressUpdates : [];
    if (progressUpdates.at(-1)?.text === text) {
      return;
    }
    state.nextProgressSequence = Number(state.nextProgressSequence || 0) + 1;
    state.progressUpdates = [
      ...progressUpdates,
      {
        id: `progress:${state.nextProgressSequence}`,
        text
      }
    ].slice(-CODEX_APP_SERVER_EPHEMERAL_PROGRESS_LIMIT);
  }

  function codexAppServerConversationExecution(sessionId, input, options, context, conversationState, operation, identity = {}) {
    if (operation === "create") {
      const executionProfile = context.assistantScope && input.executionProfile
        ? vibe64AgentExecutionProfileAuditSnapshot(input.executionProfile) : null;
      if (executionProfile && input.ephemeral !== true) throw new Error("Scoped helpers require an ephemeral conversation.");
      return {
        executionProfile,
        get threadPreparation() {
          return executionProfile
            ? codexAppServerHelperThreadStartPreparation({
              executionProfile,
              systemPrompt: context.assistantScope.stableContext,
              ephemeral: true
            })
            : codexAppServerConversationThreadPreparation(context);
        }
      };
    }
    const { conversationId, prompt } = identity;
    const executionProfile = context.assistantScope ? conversationState?.executionProfile : null;
    if (executionProfile && (input.steer || input.attachments?.length)) throw new Error("Bounded helpers accept supplied text only.");
    if (context.assistantScope && JSON.stringify(executionProfile || null) !==
        JSON.stringify(input.executionProfile ? vibe64AgentExecutionProfileAuditSnapshot(input.executionProfile) : null)) {
      throw new Error("The scoped helper execution profile changed. Start a new helper.");
    }
    // A caller without an event subscriber passes none (null or absent).
    const forwardEvent = options.onEvent ?? doNothing;
    return {
      executionProfile,
      get threadPreparation() {
        return executionProfile
          ? codexAppServerHelperThreadResumePreparation({
            executionProfile,
            systemPrompt: context.assistantScope.stableContext
          })
          : codexAppServerConversationThreadPreparation(context);
      },
      prepareTurn: () => prepareCodexAppServerHelperTurn({
        executionProfile,
        outputSchema: input.outputSchema,
        prompt,
        provider: context.provider,
        threadId: conversationId
      }),
      authorized: {
        get turnSettings() {
          return codexAppServerTurnSettings({ agentSettings: context.agentSettings, cwd: context.workdir });
        }
      },
      readOnly: Boolean(context.assistantScope),
      actorMetadata: context.actorMetadata,
      onEvent: input.persistent ? options.onEvent : (classification, current) => {
        if (["live_progress", "thinking"].includes(classification.kind)) {
          appendCodexAppServerEphemeralProgress(current, classification);
        }
        forwardEvent({
          type: "notification",
          classification,
          threadId: conversationId,
          turnId: classification.turnId,
          scopeId: context.assistantScope?.id || ""
        });
      },
      projectResult(result) {
        if (executionProfile) {
          assertCodexAppServerHelperOutputWithinLimit({ executionProfile, rawOutput: result.text });
        }
        return codexAppServerConversationResponse(result.text);
      }
    };
  }

  function codexAppServerDetachedConversationPreparation(sessionId, input = {}) {
    const admission = beginTerminalNamespaceOperation(codexTerminalNamespace(sessionId));
    let prompt;
    return {
      admission,
      get result() {
        prompt = normalizeText(input.prompt || input.message);
        if (!prompt) {
          return { code: "vibe64_codex_detached_prompt_empty", error: "Codex prompt is empty.", ok: false };
        }
        return undefined;
      },
      get prompt() {
        return prompt;
      },
      execution(context) {
        const executionProfile = isRecord(input.executionProfile) ? input.executionProfile : null;
        return {
          threadPreparation: executionProfile ? null : codexAppServerConversationThreadPreparation(context),
          helperPreparation: executionProfile ? {
            isolation: codexAppServerHelperIsolation,
            start: () => codexAppServerHelperThreadStartPreparation({ executionProfile }),
            resume: () => codexAppServerHelperThreadResumePreparation({ executionProfile }),
            turn: threadId => prepareCodexAppServerHelperTurn({
              executionProfile,
              outputSchema: input.outputSchema,
              prompt,
              provider: context.provider,
              threadId
            })
          } : null,
          authorized: {
            get turnSettings() {
              return codexAppServerTurnSettings({ agentSettings: context.agentSettings, cwd: context.workdir });
            }
          },
          validateOutput: text => assertCodexAppServerHelperOutputWithinLimit({ executionProfile, rawOutput: text }),
          failure: (error, status) => codexDetachedChatTurnError(error, {
            agentSettings: context.agentSettings,
            executionProfile,
            status
          })
        };
      }
    };
  }

  function codexAppServerConversationControl(sessionId, input, operation) {
    const threadId = normalizeText(input.threadId || input.codexSessionId);
    const turnId = operation === "interrupt" ? normalizeText(input.turnId || input.codexTurnId) : "";
    const frozen = () => operation === "delete"
      ? codexAppServerFrozenThreadDeleteResponse(threadId)
      : codexAppServerFrozenTurnInterruptResponse({ threadId, turnId });
    if (operation === "delete" ? !threadId : !threadId || !turnId) {
      return {
        result: operation === "delete"
          ? { ok: true, status: "notFound" }
          : codexAppServerInterruptUnavailableResponse({ active: false, threadId, turnId })
      };
    }
    const admission = beginTerminalNamespaceOperation(codexTerminalNamespace(sessionId));
    if (admission.ok === false) return { result: frozen() };
    return {
      admission,
      threadId,
      turnId,
      unavailable: () => codexAppServerAdmissionError(sessionId) ? frozen() : null
    };
  }

  return Object.freeze({
    context: codexAppServerConversationPreparation,
    scope: codexAppServerEphemeralScopePreparation,
    execution: codexAppServerConversationExecution,
    detached: codexAppServerDetachedConversationPreparation,
    control: codexAppServerConversationControl
  });
}

export {
  codexDetachedChatTurnError,
  createCodexScopedConversationPreparation,
  codexAppServerConversationResponse,
  codexAppServerExpiredEphemeralConversation
};
