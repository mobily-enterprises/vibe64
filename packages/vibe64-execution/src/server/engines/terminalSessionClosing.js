import path from "node:path";

import { pathInsideOrEqual } from "../normalize.js";
import { signalProcessGroup } from "./detached.js";
import {
  beginTerminalStop,
  markTerminalExited,
  reportTerminalLifecycleFailure,
  terminalCloseAggregateFailure,
  terminalSessionCloseFailure
} from "./terminalSessionLifecycle.js";
import {
  forgetTerminalSession,
  listStoredSessions,
  sessionsForNamespace
} from "./terminalSessionRegistry.js";
import {
  clearDetachedCleanupTimer,
  detachedIdleForMs,
  normalizeDetachedIdleTimeoutMs,
  normalizeNamespace,
  sessionUsesDetachedCleanup
} from "./terminalSessionViews.js";

function scheduleDetachedCleanup(session = {}, namespace = "default") {
  clearDetachedCleanupTimer(session);
  if (!sessionUsesDetachedCleanup(session) || session.subscribers?.size) {
    return;
  }
  const timeoutMs = normalizeDetachedIdleTimeoutMs(session.detachedIdleTimeoutMs);
  if (timeoutMs < 1) {
    return;
  }
  const remainingMs = Math.max(0, timeoutMs - detachedIdleForMs(session));
  session.detachedCleanupTimer = setTimeout(() => {
    session.detachedCleanupTimer = null;
    void closeDetachedTerminalSessions({
      namespace
    });
  }, remainingMs);
}

/**
 * Closes a terminal session: stops its process, waits for its hooks and forgets it.
 * @param {string} id
 * @param {{ namespace?: string, reason?: string }} [options] reason: why it closes, which its stop and close hooks
 *   receive (`close` by default; a Preview run another start replaces closes `superseded:<that start's id>`)
 */
async function closeTerminalSession(id, options = {}) {
  const {
    namespace = "default",
    reason = "close"
  } = options;
  const sessions = sessionsForNamespace(namespace);
  const session = sessions.get(id);
  if (!session) {
    return {
      ok: true,
      closed: false
    };
  }
  if (session.closePromise) {
    return session.closePromise;
  }

  const closing = (async () => {
    const fatalFailures = [];
    clearDetachedCleanupTimer(session);
    if (!session.processExited) {
      const stopped = await beginTerminalStop(session, reason);
      if (stopped.failures.length) {
        throw terminalCloseAggregateFailure(session, stopped.failures);
      }
    }
    try {
      await session.exitCompletion;
    } catch (error) {
      fatalFailures.push(reportTerminalLifecycleFailure(session, error));
    }
    try {
      await session.scopeDrainCompletion;
    } catch (error) {
      fatalFailures.push(reportTerminalLifecycleFailure(session, error));
    }

    const hookResults = await Promise.all([
      session.stopHookCompletion,
      session.closeHookCompletion
    ]);
    const cleanupWarnings = hookResults.filter(Boolean);

    if (session.processExited) {
      markTerminalExited(session);
    }

    if (fatalFailures.length > 0) {
      throw terminalCloseAggregateFailure(session, [
        ...fatalFailures,
        ...cleanupWarnings
      ]);
    }
    forgetTerminalSession(sessions, namespace, id);

    return {
      ok: true,
      closed: true,
      ...(cleanupWarnings.length > 0 ? {
        cleanupErrors: cleanupWarnings.map((error) => String(error?.message || error))
      } : {})
    };
  })();
  session.closePromise = closing;
  try {
    return await closing;
  } finally {
    if (session.closePromise === closing) {
      session.closePromise = null;
    }
  }
}

async function closeTerminalSessionTargets(targets = []) {
  const uniqueTargets = [...new Map(targets.map((target) => {
    const normalizedTarget = {
      id: String(target?.id || ""),
      namespace: normalizeNamespace(target?.namespace)
    };
    return [`${normalizedTarget.namespace}\u0000${normalizedTarget.id}`, normalizedTarget];
  })).values()].filter((target) => target.id);
  const results = await Promise.allSettled(uniqueTargets.map((target) => (
    closeTerminalSession(target.id, {
      namespace: target.namespace
    })
  )));
  let closed = 0;
  const failures = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      if (result.value.closed) {
        closed += 1;
      }
      continue;
    }
    failures.push(terminalSessionCloseFailure(result.reason, uniqueTargets[index]));
  }
  if (failures.length > 0) {
    // Each failure says which terminal and why (terminalSessionCloseFailure); the aggregate says them all, under the
    // first one's code, or a cleanup failure when the failures differ.
    const codes = new Set(failures.map((failure) => failure.code));
    const error = new AggregateError(
      failures,
      `Failed to close ${failures.length} of ${uniqueTargets.length} terminal sessions: ${failures.map((failure) => failure.message).join("; ")}`
    );
    error.code = codes.size === 1 ? failures[0].code : "terminal_cleanup_failed";
    throw error;
  }
  return closed;
}

/**
 * Closes the namespace's detached terminals whose own idle timeout has passed, and reschedules the rest. Never throws:
 * it runs from a timer, where a rejection would end the editor. A terminal that does not close cleanly already shows
 * why on its own record (closeError, and its subscribers' error), and the namespace's other idle terminals still close.
 */
async function closeDetachedTerminalSessions({ namespace }) {
  for (const { namespace: currentNamespace, session } of listStoredSessions({ namespace })) {
    if (!sessionUsesDetachedCleanup(session) || session.subscribers?.size) {
      continue;
    }
    const timeoutMs = normalizeDetachedIdleTimeoutMs(session.detachedIdleTimeoutMs);
    if (timeoutMs < 1) {
      continue;
    }
    if (detachedIdleForMs(session) < timeoutMs) {
      scheduleDetachedCleanup(session, currentNamespace);
      continue;
    }
    try {
      await closeTerminalSession(session.id, {
        namespace: currentNamespace
      });
    } catch (error) {
      console.warn("Vibe64 detached terminal idle cleanup could not close a terminal.", {
        code: String(error?.code || ""),
        id: session.id,
        message: String(error?.message || error),
        namespace: currentNamespace
      });
    }
  }
}

async function closeTerminalSessionsForNamespace(namespace = "default") {
  const sessions = sessionsForNamespace(namespace);
  const closed = await closeTerminalSessionTargets([...sessions.keys()].map((id) => ({
    id,
    namespace
  })));

  return {
    ok: true,
    closed
  };
}

async function closeTerminalSessionsForCwdRoot(cwdRoot = "") {
  const normalizedCwdRoot = String(cwdRoot || "").trim();
  if (!normalizedCwdRoot) {
    return {
      closed: 0,
      cwdRoot: "",
      namespaceCount: 0,
      namespaces: [],
      ok: true
    };
  }
  const targets = listStoredSessions({
    runningOnly: true
  }).filter((entry) => pathInsideOrEqual(normalizedCwdRoot, entry.session?.cwd));
  const namespaces = [...new Set(targets.map((entry) => entry.namespace))].sort();
  const closed = await closeTerminalSessionTargets(targets.map((entry) => ({
    id: entry.session.id,
    namespace: entry.namespace
  })));

  return {
    closed,
    cwdRoot: path.resolve(normalizedCwdRoot),
    namespaceCount: namespaces.length,
    namespaces,
    ok: true
  };
}

async function closeTerminalSessionsForNamespacePrefix(namespacePrefix = "") {
  const closed = await closeTerminalSessionTargets(listStoredSessions({
    namespacePrefix
  }).map((entry) => ({
    id: entry.session.id,
    namespace: entry.namespace
  })));
  return {
    ok: true,
    closed
  };
}

/**
 * Sends SIGKILL now, without waiting, to the process group of every terminal under the prefix whose process still
 * runs, and returns how many it signalled. A close already begun sees its group end. Never throws.
 */
function killTerminalSessionsForNamespacePrefix(namespacePrefix = "") {
  let killed = 0;
  for (const { session } of listStoredSessions({ namespacePrefix })) {
    if (session.processExited || !session.terminal?.pid || process.platform === "win32") continue;
    try {
      if (signalProcessGroup(session.terminal.pid, "SIGKILL")) killed += 1;
    } catch {
      // Not this process's to signal: its close reports what is left.
    }
  }
  return killed;
}

export {
  closeTerminalSession,
  closeTerminalSessionsForCwdRoot,
  closeTerminalSessionsForNamespace,
  closeTerminalSessionsForNamespacePrefix,
  killTerminalSessionsForNamespacePrefix,
  scheduleDetachedCleanup
};
