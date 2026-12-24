import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-atomic-file";

import { vibe64Driver } from "./promptContext.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

// The most bindings the registry keeps, the most recently registered: every conversation start and resume registers
// again, so only a conversation that has not started while this many others did loses its binding, until it starts
// again. Each register rewrites the file and each session hook reads it whole, so it holds at most this many.
const VIBE64_HOST_CONTEXT_MAX_SESSIONS = 256;

/** The most recent bindings of a map in registration order, at most the bound. @param {Map<string, object>} sessions */
function bounded(sessions) {
  const overflow = sessions.size - VIBE64_HOST_CONTEXT_MAX_SESSIONS;
  return overflow > 0 ? new Map([...sessions].slice(overflow)) : sessions;
}

/**
 * The bindings a saved registry holds that this release reads. The registry is runtime state an earlier release may
 * have written (another session capability) or a crash may have damaged: a binding that does not read is dropped, and
 * its conversation registers again when it next starts, so it never stops another conversation from starting.
 * @param {string} registryPath
 */
async function savedSessions(registryPath) {
  let saved;
  try {
    saved = JSON.parse(await readFile(registryPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return new Map();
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
  let sessions = await savedSessions(registryPath);
  let pending = Promise.resolve();
  let closed = false;

  /**
   * The writer's temporary name is unique: processes sharing one runtime
   * directory never write or rename each other's partial registry.
   */
  async function save(next) {
    await writeFileAtomic(registryPath, JSON.stringify({ sessions: [...next.values()] }), { durable: false, createMode: 0o600 });
  }

  await save(sessions);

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
    const write = pending.catch(() => {}).then(async () => {
      const next = new Map(sessions);
      next.delete(providerSessionId);
      next.set(providerSessionId, entry);
      // An unchanged binding is only recent again: the next write saves the order.
      if (JSON.stringify(sessions.get(providerSessionId)) === JSON.stringify(entry)) {
        sessions = next;
        return;
      }
      const kept = bounded(next);
      await save(kept);
      sessions = kept;
    });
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
