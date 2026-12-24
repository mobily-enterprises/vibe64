import crypto from "node:crypto";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("./types.js").CodexAppServerRunOwner} CodexAppServerRunOwner */
/** @typedef {import("./types.js").CodexSessionRuntimeHost} CodexSessionRuntimeHost */
/** @typedef {import("./types.js").CodexStartupHealth} CodexStartupHealth */
/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

const CODEX_APP_SERVER_TASK_ID = "codex_app_server";

/**
 * What went wrong, as text: a string itself, or an error's or result's `error` or `message`; `fallback` when there is
 * none (an object is never written as its "[object Object]").
 * @param {unknown} value
 * @param {string} [fallback]
 */
export function errorMessage(value, fallback = "Codex could not be prepared.") {
  return normalizeText(typeof value === "string" ? value : value?.error || value?.message) || fallback;
}

function createCodexAppServerHealthAttempt() {
  return {
    id: crypto.randomUUID(),
    startedAt: new Date().toISOString()
  };
}

/**
 * The Codex app-server health task a session shows; native readiness stays in JSKIT.
 * @param {PublishSessionChanged} publishSessionChanged
 */
export function createCodexStartupHealth(publishSessionChanged) {
  /**
   * @param {Vibe64SessionRuntime} runtime
   * @param {string} sessionId
   * @param {object} [options]
   * @param {string} [options.error]
   * @param {object | null} [options.healthAttempt]
   * @param {string} [options.kind]
   * @param {string} [options.message]
   * @param {string} [options.publishReason]
   * @param {boolean} [options.retryable]
   * @param {string} [options.status]
   * @param {string} [options.terminalSessionId]
   */
  async function writeCodexAppServerTaskEvent(runtime, sessionId, options = {}) {
    const {
      error = "",
      healthAttempt = null,
      kind = "",
      message = "",
      publishReason = "",
      retryable = true,
      status = "running",
      terminalSessionId = ""
    } = options;
    const normalizedStatus = normalizeText(status) || "running";
    const healthAttemptId = normalizeText(healthAttempt?.id);
    const healthAttemptStartedAt = normalizeText(healthAttempt?.startedAt);
    const patch = {
      error: normalizeText(error),
      kind: "codex_app_server",
      label: "Codex app-server",
      message: normalizeText(message),
      retryable: normalizedStatus === "failed" && retryable !== false,
      status: normalizedStatus,
      terminalSessionId: normalizeText(terminalSessionId)
    };
    if (healthAttemptId) {
      patch.healthAttemptId = healthAttemptId;
    }
    if (healthAttemptStartedAt && normalizedStatus === "running") {
      patch.healthAttemptStartedAt = healthAttemptStartedAt;
    }
    const task = await runtime.store.writeBackgroundTaskEvent(sessionId, CODEX_APP_SERVER_TASK_ID, {
      event: {
        error: normalizeText(error),
        healthAttemptId,
        kind: normalizeText(kind || normalizedStatus),
        message: normalizeText(message),
        status: normalizedStatus
      },
      patch,
      shouldWrite: ({ previous = {} } = {}) => {
        if (normalizedStatus === "running" || !healthAttemptId) {
          return true;
        }
        return normalizeText(previous.healthAttemptId) === healthAttemptId &&
          normalizeText(previous.status) === "running";
      }
    });
    const publishedStatus = normalizeText(task?.status) || normalizedStatus;
    await publishSessionChanged(sessionId, {
      reason: normalizeText(publishReason) || `codex-app-server-${publishedStatus}`
    });
    return task;
  }

  async function writeCodexAppServerRunning(runtime, sessionId, options = {}) {
    const {
      healthAttempt = createCodexAppServerHealthAttempt(),
      kind = "running",
      message,
      terminalSessionId = ""
    } = options;
    const task = await writeCodexAppServerTaskEvent(runtime, sessionId, {
      healthAttempt,
      kind,
      message,
      status: "running",
      terminalSessionId
    });
    return {
      healthAttempt,
      task
    };
  }

  /**
   * @param {Vibe64SessionRuntime} runtime
   * @param {string} sessionId
   * @param {string} terminalSessionId
   * @param {object} [options]
   * @param {object | null} [options.healthAttempt]
   */
  async function writeCodexAppServerReady(runtime, sessionId, terminalSessionId, options = {}) {
    const {
      healthAttempt = null
    } = options;
    if (!healthAttempt && runtime) {
      const currentSession = await runtime.getSession(sessionId).catch(() => null);
      const currentTask = (Array.isArray(currentSession?.backgroundTasks)
        ? currentSession.backgroundTasks
        : [])
        .find((task) => String(task?.id || "").trim() === CODEX_APP_SERVER_TASK_ID) || null;
      if (
        currentTask?.status === "ready" &&
        normalizeText(currentTask?.message) === "Codex is ready." &&
        !normalizeText(currentTask?.error) &&
        normalizeText(currentTask?.terminalSessionId) === normalizeText(terminalSessionId)
      ) {
        return currentTask;
      }
    }
    const task = await writeCodexAppServerTaskEvent(runtime, sessionId, {
      healthAttempt,
      kind: "ready",
      message: "Codex is ready.",
      status: "ready",
      terminalSessionId
    });
    return task;
  }

  async function writeCodexAppServerFailure(runtime, sessionId, result, options = {}) {
    const {
      healthAttempt = null,
      terminalSessionId = ""
    } = options;
    await writeCodexAppServerTaskEvent(runtime, sessionId, {
      error: errorMessage(result),
      healthAttempt,
      kind: "failed",
      message: "Codex app-server preparation failed.",
      retryable: result?.retryable !== false,
      status: "failed",
      terminalSessionId
    });
    return result;
  }

  async function writeCodexAppServerBlocked(runtime, sessionId, result, options = {}) {
    const {
      terminalSessionId = ""
    } = options;
    const reason = errorMessage(result, "Codex cannot start for this session clone.");
    await writeCodexAppServerTaskEvent(runtime, sessionId, {
      error: reason,
      kind: "blocked",
      message: reason,
      publishReason: "codex-app-server-blocked",
      retryable: false,
      status: "ready",
      terminalSessionId
    });
    return result;
  }

  return Object.freeze({
    running: writeCodexAppServerRunning,
    ready: writeCodexAppServerReady,
    failure: writeCodexAppServerFailure,
    blocked: writeCodexAppServerBlocked
  });
}

/**
 * A session whose worktree is unavailable: its native run is retired through the run owner, then the
 * blocked health result is written and published.
 * @param {object} dependencies
 * @param {CodexAppServerRunOwner} dependencies.runOwner
 * @param {CodexSessionRuntimeHost} dependencies.sessionRuntimeHost
 * @param {CodexStartupHealth} dependencies.health
 */
export function createCodexUnavailableWorktreeHandler({
  runOwner,
  sessionRuntimeHost,
  health
}) {
  const { codexAppServerRuntimeOptionsForSession } = sessionRuntimeHost;
  const { blocked: writeCodexAppServerBlocked } = health;

  function retireAndCloseCodexAppServerProviderForSession(sessionId = "", options = null) {
    return runOwner.retireProviderForSession(sessionId, options);
  }

  /**
   * @param {Vibe64SessionRuntime} runtime
   * @param {string} sessionId
   * @param {object} result
   */
  async function blockCodexAppServerForUnavailableWorktree(runtime, sessionId, result) {
    // Detach the unavailable session's client from its shared app-server runtime.
    const session = await runtime.getSession(sessionId).catch(() => null);
    if (session) {
      await retireAndCloseCodexAppServerProviderForSession(
        sessionId,
        await codexAppServerRuntimeOptionsForSession(session, {
          runtime
        })
      );
    }
    return writeCodexAppServerBlocked(runtime, sessionId, result);
  }

  return blockCodexAppServerForUnavailableWorktree;
}

function dateValueMs(value = "") {
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function codexAppServerBackgroundTasks(session = {}) {
  return Array.isArray(session.backgroundTasks) ? session.backgroundTasks : [];
}

export function codexAppServerTaskFinishedAfterRun(session, run) {
  const runUpdatedMs = dateValueMs(run?.updatedAt || run?.startedAt || run?.at);
  if (!runUpdatedMs) {
    return false;
  }
  return codexAppServerBackgroundTasks(session).some((task) => (
    normalizeText(task?.id) === CODEX_APP_SERVER_TASK_ID &&
    ["failed", "ready"].includes(normalizeText(task?.status)) &&
    dateValueMs(task?.updatedAt || task?.finishedAt || task?.at) > runUpdatedMs
  ));
}
