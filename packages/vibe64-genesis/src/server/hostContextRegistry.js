import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-atomic-file";

import { vibe64Driver } from "./promptContext.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { tryAcquireExclusiveFileLock } from "@local/vibe64-execution/server";

// The most bindings the registry keeps, the most recently registered: every conversation start and resume registers
// again, so only a conversation that has not started while this many others did loses its binding, until it starts
// again. Each register rewrites the file and each session hook reads it whole, so it holds at most this many.
const VIBE64_HOST_CONTEXT_MAX_SESSIONS = 256;
// How long a write waits for another process's write to the same registry, which takes milliseconds.
const REGISTRY_LOCK_WAIT_MS = 5_000;
const REGISTRY_LOCK_RETRY_MS = 10;

/**
 * Runs `work` holding the registry's lock, beside it in its directory: processes sharing the directory read and write
 * the file one at a time, so neither writes over a binding the other wrote after its read.
 * @template T @param {string} lockPath @param {() => Promise<T>} work @returns {Promise<T>}
 */
async function whileLocked(lockPath, work) {
  let release = await tryAcquireExclusiveFileLock(lockPath);
  for (const deadline = Date.now() + REGISTRY_LOCK_WAIT_MS; !release && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, REGISTRY_LOCK_RETRY_MS));
    release = await tryAcquireExclusiveFileLock(lockPath);
  }
  if (!release) throw new Error("The Genesis host context registry is held by another process; start the conversation again.");
  try {
    return await work();
  } finally {
    await release();
  }
}

/** The most recent bindings of a map in registration order, at most the bound. @param {Map<string, object>} sessions */
function bounded(sessions) {
  const overflow = sessions.size - VIBE64_HOST_CONTEXT_MAX_SESSIONS;
  return overflow > 0 ? new Map([...sessions].slice(overflow)) : sessions;
}

/** The registry file's text, or null when it is not there. @param {string} registryPath */
async function registryText(registryPath) {
  try {
    return await readFile(registryPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The bindings a saved registry's text holds that this release reads. The registry is runtime state an earlier release
 * may have written (another session capability) or a crash may have damaged: a binding that does not read is dropped,
 * and its conversation registers again when it next starts, so it never stops another conversation from starting. A
 * file that is not there (null), or does not read at all, holds `missing`.
 * @param {string | null} text
 * @param {Map<string, object>} [missing]
 */
function savedSessions(text, missing = new Map()) {
  if (text === null) return new Map(missing);
  let saved;
  try {
    saved = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return new Map(missing);
    throw error;
  }
  const sessions = new Map();
  for (const entry of Array.isArray(saved?.sessions) ? saved.sessions : []) {
    if (typeof entry?.upstreamSessionId !== "string" || !entry.upstreamSessionId.trim()) continue;
    try {
      vibe64Driver(entry.promptContext);
    } catch {
      continue;
    }
    sessions.delete(entry.upstreamSessionId);
    sessions.set(entry.upstreamSessionId, entry);
  }
  return bounded(sessions);
}

/**
 * One Vibe64 process can share a native agent process across several projects.
 * Keep its hook bindings together; project-local hooks supply the native ID.
 * Retain bindings across transport stops, including an attached native terminal.
 */
export async function createVibe64HostContextRegistry(runtimeDirectory = "") {
  const directory = runtimeDirectory || await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-context-"));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const registryPath = path.join(directory, "sessions.json");
  const lockPath = path.join(directory, "sessions.lock");
  // The file's text as this process last read or wrote it: while the file still holds it, no other process has written.
  let written = null;
  let sessions = new Map();
  // Bindings registered again unchanged since this process last wrote: recent again, in this order, at its next write.
  let renewed = [];
  let pending = Promise.resolve();
  let closed = false;

  /**
   * The writer's temporary name is unique: processes sharing one runtime
   * directory never write or rename each other's partial registry. Each write
   * starts from the file as it is then, read under the registry's lock (register),
   * so one process's write keeps the bindings another wrote since it last read.
   */
  async function save(next) {
    const text = JSON.stringify({ sessions: [...next.values()] });
    await writeFileAtomic(registryPath, text, { durable: false, createMode: 0o600 });
    written = text;
  }

  await whileLocked(lockPath, async () => {
    written = await registryText(registryPath);
    sessions = savedSessions(written);
    await save(sessions);
  });

  function get(providerSessionId) {
    return structuredClone(sessions.get(providerSessionId));
  }

  async function register(providerSessionId, promptContext, workdir = "") {
    if (closed) throw new Error("The Genesis host context registry is closed.");
    if (typeof providerSessionId !== "string" || !providerSessionId.trim()) {
      throw new TypeError("Genesis host context requires a native conversation ID.");
    }
    const context = structuredClone(promptContext);
    vibe64Driver(context);
    const entry = { upstreamSessionId: providerSessionId, workdir, promptContext: context };
    // This records delivery ownership, not prompt installation. Publish a
    // binding only after hooks can read the same durable entry. An earlier
    // write's failure already reached its own caller.
    const write = pending.catch(() => {}).then(() => whileLocked(lockPath, async () => {
      // The file, not this process's copy of it: another process given this directory may have written since. A file
      // removed or damaged meanwhile is written again from this process's copy.
      const text = await registryText(registryPath);
      const next = text === written ? new Map(sessions) : savedSessions(text, sessions);
      for (const id of renewed) {
        const binding = next.get(id);
        if (!binding) continue;
        next.delete(id);
        next.set(id, binding);
      }
      const unchanged = JSON.stringify(next.get(providerSessionId)) === JSON.stringify(entry);
      next.delete(providerSessionId);
      next.set(providerSessionId, entry);
      // An unchanged binding is only recent again: the next write saves the order.
      if (unchanged) {
        renewed = [...renewed.filter(id => id !== providerSessionId), providerSessionId];
        sessions = next;
        return;
      }
      const kept = bounded(next);
      await save(kept);
      renewed = [];
      sessions = kept;
    }));
    pending = write;
    await write;
  }

  async function close() {
    closed = true;
    await pending.catch(() => {}); // A write's failure already reached its caller.
    sessions.clear();
    if (!runtimeDirectory) await removeTree(directory);
  }

  return Object.freeze({
    registryPath,
    get,
    register,
    close
  });
}
