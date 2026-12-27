import { CODEX_APP_SERVER_EXECUTION_MODES } from "@local/vibe64-runtime/server/codexAppServerAgent";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { captureProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { codexTerminalNamespace } from "./terminalShared.js";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

function createCodexHelperPreparation({
  runtimeHost,
  sessionRuntimeHost,
  accountPreparation,
  providerHost,
  runOwner
}) {
  const { codexAppServerProviderKey, codexAppServerProviderKeyFields } = runtimeHost;
  const { createRuntimeForSession, codexAppServerHelperRuntimeOptionsForSession } = sessionRuntimeHost;
  const { codexToolHomeResult } = accountPreparation;
  const { codexAppServerSessionProviderContext, codexAppServerObservation } = providerHost;
  const {
    assertOpen: assertCodexAppServerControllerOpen,
    resources: codexAppServerProviderResources
  } = runOwner.runtimeLifecycle;
  const { ownershipError: codexAppServerHelperOwnershipError } = runOwner.helperThreads;

  function prepareCodexAppServerHelperThreadRestore(record = {}, options = {}) {
    const {
      ledger = null,
      runtime = null,
      session = null
    } = options;
    const projectRuntimeRoot = normalizeText(runtime?.stateRoot);
    if (
      !projectRuntimeRoot ||
      record.projectRuntimeRoot !== projectRuntimeRoot ||
      normalizeText(session?.sessionId) !== record.sessionId ||
      normalizeText(runtime?.projectContextRoot) !== record.projectContextRoot ||
      sessionSourcePath(session) !== record.workdir
    ) {
      throw codexAppServerHelperOwnershipError(
        "Persisted Codex helper ownership does not match the current project session.",
        {
          sessionId: record.sessionId,
          threadId: record.threadId
        }
      );
    }
    return {
      ledger,
      get retiring() {
        return session.status === VIBE64_SESSION_STATUS.ARCHIVED || sessionIsClosing(session);
      },
      async prepareProvider() {
        const toolHome = await codexToolHomeResult(session);
        if (toolHome.ok === false) {
          throw codexAppServerHelperOwnershipError(toolHome.error, {
            retryable: toolHome.retryable !== false,
            sessionId: record.sessionId,
            threadId: record.threadId
          });
        }
        const providerOptions = await codexAppServerHelperRuntimeOptionsForSession(session, {
          runtime,
          executionRoot: sessionSourcePath(session),
          toolHomeSource: toolHome.toolHomeSource,
          workdir: record.workdir
        });
        const providerKey = codexAppServerProviderKey(record.sessionId, providerOptions);
        return {
          providerOptions,
          providerKey,
          get restoreProvider() {
            assertCodexAppServerControllerOpen();
            const projectContext = captureProjectRequestContext();
            return {
              preserveProcessExitProof: providerOptions.executionMode !== CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
              owner: {
                sessionKey: codexTerminalNamespace(record.sessionId),
                sessionId: record.sessionId,
                projectContext,
                workdir: codexAppServerProviderKeyFields(providerKey).workdir
              },
              observation: codexAppServerObservation({ sessionId: record.sessionId, providerKey, projectContext }),
              resources: codexAppServerProviderResources(providerKey)
            };
          }
        };
      }
    };
  }

  async function prepareCodexAppServerHelperRestoration({
    runtime = null,
    session = null,
    sessionId = ""
  } = {}) {
    const effectiveRuntime = runtime || await createRuntimeForSession();
    const projectRuntimeRoot = normalizeText(effectiveRuntime?.stateRoot);
    if (!projectRuntimeRoot) {
      throw codexAppServerHelperOwnershipError(
        "Vibe64 project runtime state is unavailable for Codex helper ownership."
      );
    }
    // Each session the records name is read once in this restoration, however many of its helper records there are.
    const sessionReads = new Map();
    const readSession = (id) => {
      if (!sessionReads.has(id)) sessionReads.set(id, effectiveRuntime.getSessionWithoutSource(id));
      return sessionReads.get(id);
    };
    return {
      projectRuntimeRoot,
      context: {
        get sessionId() {
          return sessionId || session?.sessionId;
        },
        async prepareRecord(record, ledger) {
          const currentSession = normalizeText(session?.sessionId) === record.sessionId
            ? session
            : await readSession(record.sessionId);
          return prepareCodexAppServerHelperThreadRestore(record, {
            ledger,
            runtime: effectiveRuntime,
            session: currentSession
          });
        },
        async publish({ records, failed, retiredBySession, normalizedSessionId }) {
          const sessionIds = new Set(records.map((record) => record.sessionId));
          if (normalizedSessionId) {
            sessionIds.add(normalizedSessionId);
          }
          // Each session's notice is written on its own: one refused notice does not
          // hide the others, and an archived or missing session has no one to tell.
          const refused = [];
          for (const id of sessionIds) {
            const failures = failed.filter((failure) => !failure.sessionId || failure.sessionId === id);
            const retired = retiredBySession.get(id) || [];
            if (!failures.length && !retired.length) {
              continue;
            }
            const status = failures.length ? "failed" : "ready";
            const message = failures.length
              ? `${failures.length} helper cleanup record(s) still need attention: ${failures[0].error}`
              : `Cleaned up ${retired.length} stale helper ownership record(s).`;
            try {
              await effectiveRuntime.store.writeBackgroundTaskEvent(id, "codex-helper-cleanup", {
                event: {
                  kind: "cleanup-reconciled",
                  message,
                  status,
                  failed: failures,
                  retiredThreadIds: retired
                },
                patch: {
                  label: "Low-cost assistant cleanup",
                  message,
                  error: failures[0]?.error || "",
                  code: failures[0]?.code || "",
                  details: { failed: failures },
                  status,
                  retryable: failures.some((failure) => failure.retryable !== false)
                }
              });
            } catch (error) {
              if (!["vibe64_session_archived", "vibe64_session_not_found"].includes(error?.code)) {
                refused.push({ error, sessionId: id });
              }
            }
          }
          if (refused.length) {
            const error = new Error(`Low-cost assistant cleanup could not be recorded for ${refused
              .map(({ error: reason, sessionId: refusedId }) => `session ${refusedId} (${normalizeText(reason?.message || reason)})`)
              .join("; ")}.`);
            error.code = normalizeText(refused[0].error?.code);
            error.retryable = true;
            throw error;
          }
        }
      }
    };
  }

  function prepareCodexAppServerHelperInventory({
    runtime = null,
    session = null
  } = {}) {
    const sessionId = normalizeText(session?.sessionId);
    const projectRuntimeRoot = normalizeText(runtime?.stateRoot);
    if (!sessionId || !projectRuntimeRoot) {
      throw codexAppServerHelperOwnershipError(
        "Vibe64 cannot inventory helper threads without project/session ownership."
      );
    }
    return {
      sessionId,
      projectRuntimeRoot,
      async prepareProvider() {
        const executionRoot = sessionSourcePath(session);
        const workdir = sessionSourcePath(session);
        const toolHome = await codexToolHomeResult(session);
        if (toolHome.ok === false) {
          throw codexAppServerHelperOwnershipError(toolHome.error, { retryable: toolHome.retryable !== false, sessionId });
        }
        const providerOptions = await codexAppServerHelperRuntimeOptionsForSession(session, {
          executionRoot,
          runtime,
          toolHomeSource: toolHome.toolHomeSource,
          workdir
        });
        const providerKey = codexAppServerProviderKey(sessionId, providerOptions);
        return {
          providerOptions,
          providerKey,
          get sessionContext() {
            return codexAppServerSessionProviderContext(sessionId, providerOptions);
          }
        };
      }
    };
  }

  return Object.freeze({
    restoration: prepareCodexAppServerHelperRestoration,
    inventory: prepareCodexAppServerHelperInventory,
    ownershipError: codexAppServerHelperOwnershipError
  });
}

export { createCodexHelperPreparation };
