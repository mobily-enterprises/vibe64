import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { runVibe64Command } from "./runVibe64Command.js";
import { inspectVibe64Service, stopVibe64RestoredService } from "./managedExecution.js";
import { vibe64ProcessUmask } from "./hostProfile.js";
import { removeTree } from "./removeTree.js";

const bridgePath = fileURLToPath(new URL("./engines/stdioBridge.js", import.meta.url));
// The stream bridge serves only a connection that sends it this token first (engines/stdioBridge.js): its socket is
// in a folder every session's processes can reach, and the first connection would otherwise drive the engine.
const BRIDGE_TOKEN_ENV = "VIBE64_STDIO_BRIDGE_TOKEN";
// Each inspection starts a privileged host helper. While the observed process
// ID still exists, rely on that local check and inspect only this often.
const INSPECTION_FALLBACK_MS = 30_000;
// A host probe can time out under heavy I/O pressure. While the local process ID
// still exists, that is not an exit: retry a bounded number of times first.
const INSPECTION_FAILURE_LIMIT = 3;

/** A conversation whose caller has nothing to do when its process starts. */
function noStartStep() {}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Common native-conversation execution facility backed by Vibe64's policy gateway.
 * @param {object} options
 * @param {typeof runVibe64Command} [options.commandRunner]
 * @param {typeof stopVibe64RestoredService} [options.stopExecution]
 * @param {typeof inspectVibe64Service} [options.inspectExecution]
 * @param {object} [options.credentialHome] the account home the native process runs with
 * @param {object} [options.execution] execution record fields every start adds
 * @param {string[]} [options.shimDirs]
 * @param {string} [options.purpose]
 * @param {string} [options.capturePurpose]
 * @param {string} [options.operationId]
 * @param {string} [options.label]
 * @param {string} [options.logPath]
 * @param {(executionId: string) => unknown} [options.onStarted]
 * @param {Record<string, string>} [options.projectEnv] the session project's Env: the native process gets it as the
 *   project's, as a Preview does, so its AUTH_* and NODE_ENV pass where the editor's own in `env` do not
 */
export function createVibe64ConversationExecution({
  commandRunner = runVibe64Command,
  stopExecution = stopVibe64RestoredService,
  inspectExecution = inspectVibe64Service,
  credentialHome = { home: os.homedir() },
  execution = {},
  shimDirs = [],
  purpose = "assistant",
  capturePurpose = purpose,
  operationId = "conversation",
  label = "Assistant",
  logPath,
  onStarted = noStartStep,
  projectEnv = {}
}) {
  const entries = new Map();
  async function stop(id, options = {}) {
    const entry = entries.get(id);
    if (entry?.stopping) return entry.stopping;
    const stopping = (async () => {
      // A restored conversation supplies its durable execution ID. The gateway,
      // not this transient socket map, proves ownership and drains that scope.
      const proof = await stopExecution(id, {
        reason: `${operationId}-stop`,
        termTimeoutMs: 3_000,
        ...options
      });
      if (proof?.scopeEmpty === true && entry) {
        entry.running = false;
        entry.observation.abort();
        entry.exit.resolve({ code: null, signal: null });
        entry.socket?.destroy();
        await removeTree(entry.root);
        entries.delete(id);
      }
      return proof;
    })().finally(() => {
      if (entry) entry.stopping = null;
    });
    if (entry) entry.stopping = stopping;
    return stopping;
  }
  async function observe(id, entry) {
    let failures = 0;
    try {
      while (entry.running) {
        let status;
        try {
          status = await inspectExecution(id);
          if (status?.ok !== true || typeof status.running !== "boolean") {
            throw new Error("The execution host could not observe the native process.");
          }
          failures = 0;
        } catch (error) {
          if (++failures >= INSPECTION_FAILURE_LIMIT || !processExists(entry.pid)) throw error;
        }
        if (entry.observation.signal.aborted) return;
        if (status && !status.running) {
          entry.running = false;
          entry.exit.resolve({
            code: status.exitCode ?? null,
            signal: status.signal || null,
            ...(status.taskLimit ? { taskLimit: status.taskLimit } : {})
          });
          return;
        }
        const inspectBy = Date.now() + INSPECTION_FALLBACK_MS;
        do await delay(1_000, undefined, { signal: entry.observation.signal });
        while (processExists(entry.pid) && Date.now() < inspectBy);
      }
    } catch (error) {
      if (entry.observation.signal.aborted) return;
      entry.running = false;
      entry.exit.reject(error);
    }
  }

  async function run(input = {}) {
    if (input.mode !== "capture") throw new TypeError("Conversation execution requires capture mode.");
    return commandRunner({
      ...input,
      actor: "app",
      inheritProcessEnv: false,
      credentialHome: input.credentialHome ?? credentialHome,
      allowedRoots: [input.cwd],
      envPolicy: "auth",
      purpose: capturePurpose,
      runtimes: ["operator-clis", "node26"]
    });
  }

  async function start({ command, args = [], cwd, env, stream = false } = {}) {
    if (!cwd || !path.isAbsolute(cwd)) throw new TypeError("Native execution requires an absolute workspace directory.");
    // A driver can isolate its own configuration/state without borrowing the
    // account's home. The gateway still validates those paths against the actor.
    const processHome = { ...credentialHome };
    for (const [field, name] of [["home", "HOME"], ["cacheRoot", "XDG_CACHE_HOME"],
      ["configRoot", "XDG_CONFIG_HOME"], ["dataRoot", "XDG_DATA_HOME"], ["stateRoot", "XDG_STATE_HOME"]]) {
      if (env?.[name] === undefined) continue;
      if (typeof env[name] !== "string" || !path.isAbsolute(env[name])) {
        throw new TypeError(`Native ${name} must be an absolute directory.`);
      }
      processHome[field] = env[name];
    }
    // readable-check: allow method-probe - platform object: process.getuid() and process.getgid() exist only on POSIX
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    const root = await mkdtemp(path.join(os.tmpdir(), `v64-conversation-${uid}-`));
    const socketPath = path.join(root, "stream.sock");
    const bridgeToken = randomBytes(32).toString("hex");
    const outputPath = logPath || path.join(root, "stderr.log");
    function readLogs() {
      let descriptor;
      try {
        descriptor = openSync(outputPath, "r");
        const size = fstatSync(descriptor).size;
        const output = Buffer.alloc(Math.min(size, 64 * 1024));
        readSync(descriptor, output, 0, output.length, Math.max(0, size - output.length));
        return {
          stderr: output.toString("utf8").trim(),
          stdout: "",
          ...(size > output.length ? { stderrTruncated: true } : {})
        };
      } catch (error) {
        if (error.code === "ENOENT") return { stderr: "", stdout: "" };
        throw error;
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
      }
    }
    /** The process never opened its stream: said in words, the socket's own error kept as the cause, with its last output. */
    function streamNotReady(cause) {
      let tail = "";
      try {
        tail = readLogs().stderr.slice(-500);
      } catch {
        // The log is only extra detail: the refusal stands without it.
      }
      const error = new Error(`The assistant process started but did not become ready within 30 seconds.${tail ? ` Its last output: ${tail}` : ""}`, { cause });
      error.code = "vibe64_native_stream_not_ready";
      return error;
    }
    let id;
    try {
      const result = await commandRunner({
        actor: "app",
        command: stream ? process.execPath : command,
        args: stream ? [bridgePath, socketPath, vibe64ProcessUmask(), command, ...args] : args,
        baseEnv: env,
        ...(stream ? { env: { [BRIDGE_TOKEN_ENV]: bridgeToken } } : {}),
        inheritProcessEnv: false,
        credentialHome: processHome,
        cwd,
        allowedRoots: [cwd],
        envPolicy: "auth",
        // An account process (a tool-free one: an account query or a helper) runs no tool and commits nothing, so it
        // names no one in Git; an assistant gets its person's Git identity.
        ...(purpose === "account" ? { gitIdentity: "none" } : {}),
        project: { runtimeConfigEnv: projectEnv },
        purpose,
        mode: "detached",
        shimDirs,
        runtimes: ["node26", "operator-clis"],
        logPath: outputPath,
        execution: {
          ...execution,
          kind: "assistant",
          lifecycle: "service",
          operationId,
          ownerId: execution.ownerId || randomUUID(),
          label
        }
      });
      if (result?.ok !== true || !String(result?.execution?.id ?? "").trim()) {
        const error = new Error(String(result?.error || result?.output || "").trim() || "The native process could not start.");
        error.code = result?.code;
        error.execution = result?.execution;
        error.retryable = result?.retryable === true;
        throw error;
      }
      id = result.execution.id;
      const entry = {
        root,
        pid: result.pid,
        socket: null,
        stopping: null,
        running: true,
        observation: new AbortController(),
        exit: Promise.withResolvers()
      };
      // Startup can fail before the driver has received its handle.
      entry.exit.promise.catch(() => {});
      entries.set(id, entry);
      void observe(id, entry);
      await onStarted(id);
      if (stream) {
        const deadline = Date.now() + 30_000;
        while (!entry.socket) {
          if (!entry.running) {
            await entry.exit.promise;
            throw new Error("The native process exited before its stream was ready.");
          }
          try {
            entry.socket = await new Promise((resolve, reject) => {
              const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
              socket.on("error", () => {});
              socket.once("connect", () => {
                socket.off("error", reject);
                socket.write(`${bridgeToken}\n`);
                resolve(socket);
              });
              socket.once("error", (error) => {
                socket.destroy();
                reject(error);
              });
            });
          } catch (error) {
            if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
            if (Date.now() >= deadline) throw streamNotReady(error);
            await delay(25);
          }
        }
      }
      return Object.freeze({
        id,
        pid: result.pid,
        stdin: entry.socket,
        stdout: entry.socket,
        exited: entry.exit.promise,
        readLogs,
        get running() {
          return entry.running;
        }
      });
    } catch (error) {
      if (id) {
        error.executionId = id;
        try {
          error.stopProof = await stop(id);
        } catch (cleanupError) {
          error.cleanupError = cleanupError;
          error.stopProof = { scopeEmpty: false };
        }
        if (error.stopProof?.scopeEmpty !== true) error.cleanupFailed = true;
      } else {
        await removeTree(root);
      }
      throw error;
    }
  }

  return Object.freeze({
    stop,
    run,
    start
  });
}
