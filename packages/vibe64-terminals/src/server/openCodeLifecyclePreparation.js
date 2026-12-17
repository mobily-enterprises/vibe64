import { randomUUID } from "node:crypto";
import { VIBE64_ASSISTANT_ENGINE_IDS } from "@local/vibe64-runtime/shared";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import {
  closeTerminalSessionsForNamespace,
  listTerminalSessions,
  terminalNamespaceAdmissionFailure
} from "@local/vibe64-execution/server/terminalSessions";
import { requireOpenCodeConnection } from "./openCodeHostPreparation.js";
import { upstreamMessageId } from "./openCodeConversationStorage.js";
import { OPENCODE_AGENT_RUN_ID } from "./openCodeConversationPresentation.js";
import {
  openCodeError, throwVibe64OpenCodeError,
  openCodeSessionId, opencodeTerminalNamespace
} from "./terminalShared.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").OpenCodeSharedRuntime} OpenCodeSharedRuntime */
/** @typedef {import("./types.js").OpenCodeHostPreparation} OpenCodeHostPreparation */
/** @typedef {import("./types.js").OpenCodeMainMessagePreparation} OpenCodeMainMessagePreparation */
/** @typedef {import("./types.js").OpenCodeConversationEvents} OpenCodeConversationEvents */
/** @typedef {import("./types.js").OpenCodeConversationPresentation} OpenCodeConversationPresentation */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").ResolveAssistantConnection} ResolveAssistantConnection */

/**
 * Authorized application facts and awaited product cleanup. The supplied native
 * owner retains process/turn state, readiness, stopping and retry coordination.
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {() => SessionAgentManager} dependencies.getAssistantManager
 * @param {OpenCodeSharedRuntime} dependencies.sharedRuntime
 * @param {OpenCodeHostPreparation} dependencies.hostPreparation
 * @param {OpenCodeMainMessagePreparation} dependencies.mainMessagePreparation
 * @param {OpenCodeConversationEvents} dependencies.events
 * @param {OpenCodeConversationPresentation} dependencies.presentation
 * @param {ResolveAssistantConnection} dependencies.resolveConnection
 */
function createOpenCodeLifecyclePreparation({
  project,
  getAssistantManager,
  sharedRuntime,
  hostPreparation,
  mainMessagePreparation,
  events,
  presentation,
  resolveConnection
}) {
  const { temporaryConversations } = sharedRuntime;
  const {
    prepareProcess,
    storedUpstreamSessionId,
    upstreamSessionOptions,
    sessionEnvironments,
    writeSessionEnvironmentRegistry
  } = hostPreparation;
  const { contextFor } = mainMessagePreparation;
  const { writeRun, messageMonitorProjection } = events;
  const { cleanupReasoningSummary, disposeReasoningSummary } = presentation;

  const processRelease = {
    assertConnectionChange() {
      if (listTerminalSessions({ namespacePrefix: "vibe64-opencode:" }).some(terminal => terminal.status !== "exited")) {
        throw openCodeError(
          "vibe64_opencode_connection_in_use",
          "Close OpenCode native terminals, then retry this connection change. The saved connection has not changed.",
          {},
          409
        );
      }
    },
    async beforeRelease(target) {
      await closeTerminalSessionsForNamespace(
        opencodeTerminalNamespace(target.sessionId)
      );
      for (const entry of temporaryConversations.values()) {
        if (entry.reasoningSummary && entry.target?.abortController === target.abortController) {
          await disposeReasoningSummary(entry);
        }
      }
    },
    async onRemoved(target) {
      sessionEnvironments.delete(target.key);
      await writeSessionEnvironmentRegistry();
    },
    failure: throwVibe64OpenCodeError
  };

  function prepareSessionCleanup(sessionId = "", options = {}) {
    const id = openCodeSessionId(sessionId);
    return {
      sessionId: id,
      /**
       * Helpers retain the original warm shared-service policy.
       */
      options: {
        get retainSharedProcess() {
          return Boolean(options.assistantScope);
        }
      },
      application: {
        ...processRelease,
        closeTerminals: () => closeTerminalSessionsForNamespace(opencodeTerminalNamespace(id)),
        async afterRelease() {
          if (getAssistantManager() && !options.assistantScope) {
            const runtime = options.runtime || await project.createRuntimeWithoutSource();
            await cleanupReasoningSummary({
              sessionId: id,
              runtime,
              session: options.session,
              renewalCleanup: options.renewalCleanup,
              vibe64User: options.vibe64User || null
            });
          }
        }
      }
    };
  }

  async function prepareInterruption(sessionId, options = {}) {
    const context = await contextFor(sessionId, { ...options, allowClosing: true });
    return {
      key: context.key,
      get threadId() {
        return storedUpstreamSessionId(context);
      },
      writeRun: (turn, state, error) => writeRun(context, turn, state, error),
      failure: throwVibe64OpenCodeError
    };
  }

  async function prepareSessionReadiness(sessionId, options = {}) {
    let context = await contextFor(sessionId, { ...options, session: null });
    const admissionFailure = terminalNamespaceAdmissionFailure(opencodeTerminalNamespace(sessionId));
    if (admissionFailure) return { value: admissionFailure };
    const changed = () => openCodeError(
      "vibe64_agent_session_changed",
      "The assistant session changed while its connection was being checked.",
      {},
      409
    );
    return {
      get key() {
        return context.key;
      },
      get selection() {
        return upstreamSessionOptions(context).selection;
      },
      get workdir() {
        return context.workdir;
      },
      async connection() {
        return requireOpenCodeConnection(await resolveConnection({
          engineId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
          modelProviderId: context.selection.modelProviderId,
          sessionId,
          vibe64User: options.vibe64User || null
        }), context.selection.modelProviderId);
      },
      changed,
      async refresh() {
        context = await contextFor(sessionId, { ...options, session: null });
        if (sharedRuntime.closed || sessionIsClosing(context.session) || context.session.status === "archived") throw changed();
        return context;
      },
      prepare(operation) {
        return runVibe64AgentWriteExclusive(context.runtime, sessionId, async () => {
          context = await contextFor(sessionId, { ...options, session: null });
          const failure = terminalNamespaceAdmissionFailure(opencodeTerminalNamespace(sessionId));
          if (failure) return failure;
          if (sharedRuntime.closed || sessionIsClosing(context.session) || context.session.status === "archived") {
            throw openCodeError("vibe64_session_closing", "This session cannot prepare its assistant now.", {}, 409);
          }
          return operation({
            get key() {
              return context.key;
            },
            configuration() {
              const current = context;
              return {
                process: () => prepareProcess(current, options),
                get session() {
                  return upstreamSessionOptions(current);
                }
              };
            }
          }).catch(throwVibe64OpenCodeError);
        }, { operation: "prepare-agent-session", waitMs: 10_000 });
      },
      observation: {
        get run() {
          return (context.session.agentRuns || []).find(agentRun => agentRun.id === OPENCODE_AGENT_RUN_ID);
        },
        write(operation) {
          return runVibe64AgentWriteExclusive(context.runtime, sessionId, async () => {
            context = await contextFor(sessionId, { ...options, session: null });
            const run = (context.session.agentRuns || []).find(agentRun => agentRun.id === OPENCODE_AGENT_RUN_ID);
            await operation(run, async commit => {
              await context.runtime.store.mutateSession(sessionId, async () => {
                const latest = await context.runtime.getSessionWithoutSource(sessionId);
                const currentRun = (latest.agentRuns || []).find(value => value.id === OPENCODE_AGENT_RUN_ID);
                if (JSON.stringify(currentRun) !== JSON.stringify(run)) return;
                await commit((turn, state, error) => writeRun(context, turn, state, error));
              });
            });
          }, { operation: "recover-opencode-observation", waitMs: 10_000 });
        }
      }
    };
  }

  async function prepareSessionReconciliation(sessionId, session, options) {
    const context = await contextFor(sessionId, { ...options, session });
    const activeRun = (Array.isArray(session?.agentRuns) ? session.agentRuns : [])
      .find((run) => run?.id === OPENCODE_AGENT_RUN_ID && run.active === true);
    return {
      activeRun,
      get key() {
        return context.key;
      },
      process: () => prepareProcess(context, options),
      session: () => upstreamSessionOptions(context),
      get observation() {
        return {
          // The id OpenCode's afterCompaction names this Main turn by: its session.
          conversationId: context.sessionId,
          writeRun: (turn, state, error) => writeRun(context, turn, state, error),
          monitor: messageMonitorProjection(context),
          get fallbackTurnId() {
            return upstreamMessageId(randomUUID());
          }
        };
      },
      failure: throwVibe64OpenCodeError
    };
  }

  return Object.freeze({
    processRelease,
    prepareSessionCleanup,
    prepareInterruption,
    prepareSessionReadiness,
    prepareSessionReconciliation
  });
}

export { createOpenCodeLifecyclePreparation };
