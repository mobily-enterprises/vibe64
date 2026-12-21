import crypto from "node:crypto";
import process from "node:process";
import path from "node:path";
import {
  mkdir,
  open,
  readFile,
  rm,
  stat
} from "node:fs/promises";
import { createFileWake } from "@local/vibe64-execution/server/fileWake";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { codedError } from "./codedError.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const SESSION_POLICY_LOCK_TIMEOUT_MS = 300_000;
// A wait for a held lock wakes when the locks folder says the lock file changed (its holder removed it); this timer is
// only the safety check for a notification the watch missed (or could not be set up): createFileWake's pause.
const LOCK_RELEASE_FALLBACK_MS = 1000;

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function lockOwner(lockPath) {
  try {
    return JSON.parse(await readFile(lockPath, "utf8"));
  } catch {
    return null;
  }
}

async function removeStaleLock(lockPath) {
  const [owner, details] = await Promise.all([
    lockOwner(lockPath),
    // A lock file that is already gone has no details: nothing to remove.
    stat(lockPath).catch(() => null)
  ]);
  if (!details) {
    return true;
  }
  if (owner && processAlive(Number(owner.pid))) {
    return false;
  }
  const staleForMs = Date.now() - details.mtimeMs;
  if (owner || staleForMs >= DEFAULT_LOCK_TIMEOUT_MS) {
    await rm(lockPath, { force: true });
    return true;
  }
  return false;
}

async function acquireProjectOperationLock(projectRuntimeRoot, lockName, options = {}) {
  const {
    operation = "project-source-mutation",
    rootErrorCode = "vibe64_project_source_lock_root_invalid",
    rootErrorLabel = "Project source mutation locking",
    timeoutErrorCode = "vibe64_project_source_lock_timeout",
    timeoutErrorMessage = "Another project source operation is still running.",
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS
  } = options;
  const root = normalizeText(projectRuntimeRoot);
  if (!path.isAbsolute(root)) {
    throw codedError(
      `${rootErrorLabel} requires an absolute project runtime root.`,
      rootErrorCode
    );
  }
  const lockRoot = path.join(root, "locks");
  const lockPath = path.join(lockRoot, lockName);
  await mkdir(lockRoot, { recursive: true, mode: vibe64SharedModes().inheritingDirectory });
  const token = crypto.randomUUID();
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
  // Null until the lock is first found held.
  let release = null;
  try {
    while (Date.now() <= deadline) {
      release?.reset();
      let handle;
      try {
        handle = await open(lockPath, "wx", vibe64SharedModes().file);
        await handle.writeFile(`${JSON.stringify({
          operation: normalizeText(operation),
          pid: process.pid,
          token
        })}\n`, "utf8");
        await handle.close();
        return {
          lockPath,
          token
        };
      } catch (error) {
        // Closing the half-opened handle is cleanup; the open's error decides what happens next.
        await handle?.close().catch(() => null);
        if (error?.code !== "EEXIST") {
          throw error;
        }
      }
      if (await removeStaleLock(lockPath)) continue;
      // The watch opens once the lock is first found held, and the next try comes at once, so a release between
      // that try and the watch is not missed.
      if (!release) {
        release = createFileWake(lockRoot, lockName);
        continue;
      }
      await release.pause(Math.min(LOCK_RELEASE_FALLBACK_MS, deadline - Date.now()));
    }
  } finally {
    release?.close();
  }
  throw vibe64Error(timeoutErrorMessage, timeoutErrorCode);
}

async function acquireProjectSourceMutationLock(projectRuntimeRoot, options = {}) {
  return acquireProjectOperationLock(projectRuntimeRoot, "source-mutation.lock", options);
}

async function acquireProjectSessionPolicyLock(projectRuntimeRoot, options = {}) {
  return acquireProjectOperationLock(projectRuntimeRoot, "session-policy.lock", {
    operation: "session-policy",
    rootErrorCode: "vibe64_project_session_policy_lock_root_invalid",
    rootErrorLabel: "Project session policy locking",
    timeoutErrorCode: "vibe64_project_session_policy_lock_timeout",
    timeoutErrorMessage: "Another project session operation is still running.",
    timeoutMs: SESSION_POLICY_LOCK_TIMEOUT_MS,
    ...options
  });
}

async function releaseProjectLock(lock) {
  const owner = await lockOwner(lock.lockPath);
  if (owner?.token === lock.token && owner?.pid === process.pid) {
    await rm(lock.lockPath, { force: true });
    return true;
  }
  return false;
}

/**
 * Runs `operation` holding the project's lock `lockName` (under its runtime root's locks folder), across processes. A
 * lock is never taken over while its owner's process lives: only one whose owner is gone, or, with no owner it can read,
 * one older than the lock's time limit. Waiting longer than that limit fails with the options' timeout error.
 * @param {string} projectRuntimeRoot
 * @param {string} lockName
 * @param {() => Promise<unknown>} operation
 * @param {object} [options] acquireProjectOperationLock's options: its operation's name, time limit and errors
 */
async function runProjectOperationExclusive(projectRuntimeRoot, lockName, operation, options = {}) {
  const lock = await acquireProjectOperationLock(projectRuntimeRoot, lockName, options);
  try {
    return await operation();
  } finally {
    await releaseProjectLock(lock);
  }
}

async function runProjectSourceExclusive(projectRuntimeRoot, operation, options = {}) {
  if (typeof operation !== "function") {
    throw new TypeError("runProjectSourceExclusive requires an operation.");
  }
  const lock = await acquireProjectSourceMutationLock(projectRuntimeRoot, options);
  try {
    return await operation();
  } finally {
    await releaseProjectLock(lock);
  }
}

async function runProjectSessionPolicyExclusive(projectRuntimeRoot, operation, options = {}) {
  if (typeof operation !== "function") {
    throw new TypeError("runProjectSessionPolicyExclusive requires an operation.");
  }
  const lock = await acquireProjectSessionPolicyLock(projectRuntimeRoot, options);
  try {
    return await operation();
  } finally {
    await releaseProjectLock(lock);
  }
}

export {
  runProjectOperationExclusive,
  runProjectSessionPolicyExclusive,
  runProjectSourceExclusive
};
