import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  createConversationOperationLease as createSessionOperationLease,
  beginConversationOperation as beginSessionOperation,
  finishConversationOperation as finishSessionOperation
} from "@jskit-ai/assistant-core/server/conversation";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { writePrivateTextFile } from "./sessionFiles.js";
import { acquireSessionLock, sessionLockPath } from "./sessionLocks.js";
import { assertValidVibe64SessionId, SESSION_RENEWAL_STATE_FILE_PATTERN } from "./sessionRecordRules.js";
import { readDirectoryEntries, readTextIfExists, sortedFileNames } from "./sessionStoreLayout.js";

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */

const SESSION_MUTATION_LOCK_WAIT_MS = 60_000;
// A write that waits longer than this for its session's lock is logged with what waited and what it waited behind.
const SLOW_LOCK_WAIT_MS = 1_000;
// The frames a waiting write is named by: its callers', never the lock's own.
const SITE_FRAMES = 3;
const LOCK_MACHINERY_FILES = new Set(["sessionStoreLocks.js", "sessionRecords.js"]);
// readable-check: allow no-process-state - per-process: this process's queue of writers per session; the session lock on disk keeps out the writers of other processes
const sessionMutationChains = new Map();
// readable-check: allow no-process-state - per-process: where the write queued last for each key came from, so the next one can say what it waited behind
const lastQueuedSites = new Map();
const sessionExclusiveContext = new AsyncLocalStorage();

/**
 * Where a queued write came from, its stack kept unformatted until a slow wait reads it.
 * @param {Function} below the frames from this function up are left out
 */
function callSite(below) {
  const site = {};
  Error.captureStackTrace(site, below);
  return site;
}

/**
 * A call site as its first callers outside the lock's own files: "function file.js:line", async callers included.
 * @param {{ stack?: string } | undefined} site
 * @returns {string[] | null}
 */
function describedSite(site) {
  if (!site) return null;
  return String(site.stack || "").split("\n").slice(1).flatMap((line) => {
    const text = line.trim().replace(/^at /u, "");
    const located = text.match(/^(.*?)\s*\((.+):(\d+):\d+\)$/u) || text.match(/^()(.+):(\d+):\d+$/u);
    if (!located) return [];
    const [, name, file, row] = located;
    const base = path.basename(file);
    return file.startsWith("node:") || LOCK_MACHINERY_FILES.has(base) ? [] : [`${name || "(anonymous)"} ${base}:${row}`];
  }).slice(0, SITE_FRAMES);
}

/**
 * Starts `operation` without the session locks its caller holds. Work a lock
 * holder only schedules (it does not wait for it) then waits for those locks
 * like any other caller, instead of joining the holder's lock as nested work.
 * @template T
 * @param {() => T} operation
 * @returns {T}
 */
function outsideSessionLocks(operation) {
  return sessionExclusiveContext.exit(operation);
}

function enqueueSessionMutation(key, operation) {
  const previous = sessionMutationChains.get(key) || Promise.resolve();
  const queued = previous.catch(() => null).then(operation);
  const stored = queued.catch(() => null).finally(() => {
    if (sessionMutationChains.get(key) === stored) {
      sessionMutationChains.delete(key);
    }
  });
  sessionMutationChains.set(key, stored);
  return queued;
}

/**
 * The store's locks: in-process writer queues under cross-process session
 * locks, re-entrant exclusive sections, and the renewal state records
 * written under the renewal state lock.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 */
function createSessionStoreLocks({ state, storePaths }) {
  function acquireStoreSessionLock(sessionPaths, lockName = "", options = {}) {
    return acquireSessionLock(sessionPaths, lockName, {
      ...options,
      logger: state.logger,
      processPlatform: state.sessionLockProcessPlatform
    });
  }

  /**
   * A write that waited over a second for its session's lock (the writers queued before it in this process, then the
   * lock on disk), with what waited and the write queued before it, each by its first callers (25 Dec 2026: turn
   * starts of 20 s and more on a busy editor, and nothing said what they waited for). Diagnostic only.
   */
  function logSlowLockWait(sessionPaths, lockName, waitedMs, site, behind) {
    try {
      logOperationalEvent(state.logger, "warn", {
        component: "vibe64.session_lock",
        event: "vibe64.session_lock.slow_wait",
        sessionId: sessionPaths.sessionId,
        lockName,
        waitedMs: Math.round(waitedMs),
        waiting: describedSite(site),
        behind: describedSite(behind)
      }, "A session record write waited over a second for its lock.");
    } catch {
      // A log line never stops the write it describes.
    }
  }

  /**
   * Serialize in-process writers on queueKey, then hold the cross-process
   * session lock for the operation.
   */
  function withQueuedSessionLock(queueKey, sessionPaths, lockName, { timeoutMessage, timeoutCode }, operation) {
    const queuedAt = performance.now();
    const site = callSite(withQueuedSessionLock);
    const behind = lastQueuedSites.get(queueKey);
    lastQueuedSites.set(queueKey, site);
    const queued = enqueueSessionMutation(queueKey, async () => {
      const release = await acquireStoreSessionLock(sessionPaths, lockName, {
        waitMs: SESSION_MUTATION_LOCK_WAIT_MS
      });
      const waitedMs = performance.now() - queuedAt;
      if (waitedMs > SLOW_LOCK_WAIT_MS) logSlowLockWait(sessionPaths, lockName, waitedMs, site, behind);
      if (!release) {
        throw vibe64Error(`${timeoutMessage.replace(/\.$/u, "")}. Another change is still running; try again in a moment.`, timeoutCode);
      }
      try {
        return await operation();
      } finally {
        await release();
      }
    });
    return queued.finally(() => {
      if (lastQueuedSites.get(queueKey) === site) lastQueuedSites.delete(queueKey);
    });
  }

  async function readSessionRenewalStateRecord(sessionId = "") {
    return readTextIfExists(storePaths.renewalStatePath(sessionId));
  }

  async function writeSessionRenewalStateRecord(sessionId = "", value = {}) {
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    // The editor's alone (0600, its folders 0700), in the project's private folder (sessionStorePaths.js).
    await writePrivateTextFile(storePaths.renewalStatePath(normalizedSessionId), `${JSON.stringify(value, null, 2)}\n`);
    return value;
  }

  async function listSessionRenewalStateSessionIds() {
    return sortedFileNames(
      await readDirectoryEntries(storePaths.renewalStateRoot()),
      (name) => SESSION_RENEWAL_STATE_FILE_PATTERN.test(name)
    ).map((name) => name.match(SESSION_RENEWAL_STATE_FILE_PATTERN)?.[1] || "")
      .filter(Boolean);
  }

  async function runSessionRenewalStateExclusive(sessionId, operation) {
    if (typeof operation !== "function") {
      throw new TypeError("Session renewal state mutation requires an operation.");
    }
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    const statePath = storePaths.renewalStatePath(normalizedSessionId);
    const lockPaths = storePaths.pathsForSessionRoot(normalizedSessionId, "");
    return withQueuedSessionLock(statePath, lockPaths, "renewal-state", {
      timeoutMessage: `Timed out waiting to update Vibe64 session renewal: ${normalizedSessionId}`,
      timeoutCode: "vibe64_session_renewal_state_lock_timeout"
    }, operation);
  }

  async function runSessionRenewalWorkflowExclusive(sessionId, operation, options = {}) {
    const {
      waitMs = 0
    } = options;
    if (typeof operation !== "function") {
      throw new TypeError("Session renewal workflow requires an operation.");
    }
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    const lockPaths = storePaths.pathsForSessionRoot(normalizedSessionId, "");
    const lockPath = sessionLockPath(lockPaths, "renewal-workflow");
    return runReentrantExclusive(lockPath, async () => {
      const release = await acquireStoreSessionLock(lockPaths, "renewal-workflow", {
        waitMs
      });
      return release ? { release } : {
        rejected: {
          acquired: false,
          value: null
        }
      };
    }, operation);
  }

  /**
   * Run operation under lockPath. A caller already inside that lock joins the
   * existing lease; otherwise acquire() takes the lock or names the rejection.
   */
  async function runReentrantExclusive(lockPath, acquire, operation, beforeOperation = doNothing) {
    const activeLocks = sessionExclusiveContext.getStore();
    const inheritedContext = activeLocks?.get(lockPath);
    if (inheritedContext?.participant?.active === true) {
      const participant = beginSessionOperation(inheritedContext.lease);
      const nestedLocks = new Map(activeLocks);
      nestedLocks.set(lockPath, {
        lease: inheritedContext.lease,
        participant
      });
      try {
        return {
          acquired: true,
          value: await sessionExclusiveContext.run(nestedLocks, operation)
        };
      } finally {
        finishSessionOperation(inheritedContext.lease, participant);
      }
    }
    const { rejected, release } = await acquire();
    if (!release) {
      return rejected;
    }
    const lease = createSessionOperationLease();
    const participant = beginSessionOperation(lease);
    const nextLocks = new Map(activeLocks || []);
    nextLocks.set(lockPath, {
      lease,
      participant
    });
    try {
      await beforeOperation();
      return await sessionExclusiveContext.run(nextLocks, async () => ({
        acquired: true,
        value: await operation()
      }));
    } finally {
      finishSessionOperation(lease, participant);
      await lease.idle;
      await release();
    }
  }

  async function runSessionArchiveExclusive(sessionId, operation) {
    const sessionPaths = storePaths.paths(sessionId);
    const archiveLockPath = sessionLockPath(sessionPaths, "archive");
    return withQueuedSessionLock(archiveLockPath, sessionPaths, "archive", {
      timeoutMessage: `Timed out waiting to archive Vibe64 session: ${sessionPaths.sessionId}`,
      timeoutCode: "vibe64_session_archive_lock_timeout"
    }, operation);
  }

  async function runRenewalTransitionExclusive(operation) {
    const rootPaths = storePaths.paths();
    const transitionPaths = storePaths.pathsForSessionRoot("renewal-transitions", "");
    const transitionKey = path.join(rootPaths.sessionsRoot, ".renewal-transition");
    return withQueuedSessionLock(transitionKey, transitionPaths, "transition", {
      timeoutMessage: "Timed out waiting to transition renewed Vibe64 sessions.",
      timeoutCode: "vibe64_session_renewal_transition_lock_timeout"
    }, operation);
  }

  return Object.freeze({
    acquireStoreSessionLock,
    listSessionRenewalStateSessionIds,
    readSessionRenewalStateRecord,
    runReentrantExclusive,
    runRenewalTransitionExclusive,
    runSessionArchiveExclusive,
    runSessionRenewalStateExclusive,
    runSessionRenewalWorkflowExclusive,
    withQueuedSessionLock,
    writeSessionRenewalStateRecord
  });
}

export {
  createSessionStoreLocks,
  SESSION_MUTATION_LOCK_WAIT_MS,
  enqueueSessionMutation,
  outsideSessionLocks
};
