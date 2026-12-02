// The engine units proof's stand-in for a managed host's editor side (README.md beside this file): the managed
// execution provider a host installs into public Vibe64 (installVibe64ManagedExecutionProvider), which turns each
// request runVibe64Command hands it into the exec helper's payload and runs the helper through `sudo -n`, as the
// workspace's own account, as a host's editor does. The payload carries the fields such a host's provider sends
// (managed-execution, start, the command, its arguments, working folder and environment as public resolved them, the
// helper operation public names for the request, the execution's identity, kind and lifecycle, its limits, and for a
// service the editor's controller lease), and forwards every field a public request names for the helper alone
// (HELPER_REQUEST_FIELDS). A capture waits for its unit; a detached service returns once its unit runs, with the
// runner's process id; a terminal (pty) runs its unit through a payload file the helper reads, inside `script`, which
// gives it a terminal as a person's browser terminal would. Every request is kept, so the proof can say which unit ran
// what.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { helperOperationForRequest, normalizedHelperPayload } from "@local/vibe64-execution/server";

const MIB = 1024 * 1024;
// Each unit's limits, inside its workspace's work slice, as a host's resource profiles give them: an engine's unit
// more than a command's.
const LIMITS = Object.freeze({
  assistant: { memoryMaxBytes: 2048 * MIB, tasksMax: 1024 },
  other: { memoryMaxBytes: 1024 * MIB, tasksMax: 512 },
  work: { workMemoryMaxBytes: 3072 * MIB, workTasksMax: 4096 }
});
// Fields a public request names for the helper itself, which a host's provider passes on as they are.
const HELPER_REQUEST_FIELDS = Object.freeze(["serviceFolder", "usageRecordingPreload", "view"]);

function quoted(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

/** Runs one command to its end, keeping its output. */
function runToEnd(command, args, { input = "", timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const output = { stderr: "", stdout: "" };
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => { output.stdout += chunk; });
    child.stderr.on("data", (chunk) => { output.stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, stderr: error.message, stdout: "" });
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ signal, status, ...output });
    });
    child.stdin.end(input);
  });
}

function parsedJson(text) {
  try {
    return JSON.parse(String(text).trim().split("\n").at(-1));
  } catch {
    return null;
  }
}

/**
 * The editor's side of a managed host, for the account this process runs as.
 * @param {{ helperPath: string, leaseName: string, payloadRoot: string }} options the exec helper, the editor's
 *   controller lease, and the folder root reads the editor's payload files from
 */
export function createProofEditor({ helperPath, leaseName, payloadRoot }) {
  const account = os.userInfo();
  const requests = [];
  let lease = null;
  const leaseConnections = new Set();

  function helper(payload, { payloadPath = "", timeoutMs } = {}) {
    return runToEnd("sudo", ["-n", process.execPath, helperPath, "execute", ...(payloadPath ? [payloadPath] : [])], {
      input: payloadPath ? "" : `${JSON.stringify(payload)}\n`,
      timeoutMs
    });
  }

  function operationPayload(action, executionId, fields = {}) {
    return normalizedHelperPayload({ action, executionId, operation: "managed-execution", ...fields });
  }

  async function inspectExecution(executionId) {
    const ran = await helper(operationPayload("inspect", executionId));
    return parsedJson(ran.stdout) || { ok: false, executionId, error: ran.stderr.trim() };
  }

  async function stopExecution(executionId, options = {}) {
    const ran = await helper(operationPayload("stop", executionId, Number.isSafeInteger(options.termTimeoutMs)
      ? { termTimeoutMs: options.termTimeoutMs } : {}), { timeoutMs: 60_000 });
    return parsedJson(ran.stdout) || { ok: false, executionId, scopeEmpty: false, error: ran.stderr.trim() };
  }

  function startPayload(request, context) {
    const kind = String(request.execution?.kind || "");
    const lifecycle = String(request.execution?.lifecycle || "");
    const inputPresent = request.input !== undefined && request.input !== null;
    const limits = kind === "assistant" ? LIMITS.assistant : LIMITS.other;
    const user = context.actor?.user || {};
    return normalizedHelperPayload({
      action: "start",
      ...(request.execution?.aiPurpose ? { aiPurpose: request.execution.aiPurpose } : {}),
      args: (context.resolveArgs({}) || []).map(String),
      command: request.command,
      commandOperation: helperOperationForRequest(request),
      controllerLeaseName: lifecycle === "service" ? leaseName : "",
      cwd: context.cwd,
      env: context.resolveEnv({}),
      executionId: request.execution.id,
      ...Object.fromEntries(HELPER_REQUEST_FIELDS.filter((field) => request[field] !== undefined && request[field] !== "" &&
        request[field] !== null).map((field) => [field, request[field]])),
      gid: user.gid ?? account.gid,
      inputBase64: inputPresent ? (Buffer.isBuffer(request.input) ? request.input : Buffer.from(String(request.input))).toString("base64") : "",
      inputPresent,
      kind,
      lifecycle,
      ...limits,
      ...LIMITS.work,
      mode: request.mode,
      operation: "managed-execution",
      uid: user.uid ?? account.uid,
      username: user.username || account.username
    });
  }

  async function runCommand(request, context) {
    const payload = startPayload(request, context);
    const record = {
      at: new Date().toISOString(),
      command: payload.command,
      args: payload.args,
      commandOperation: payload.commandOperation,
      cwd: payload.cwd,
      executionId: payload.executionId,
      kind: payload.kind,
      lifecycle: payload.lifecycle,
      mode: payload.mode,
      operationId: String(request.execution?.operationId || ""),
      purpose: String(request.purpose || ""),
      view: payload.view || null
    };
    requests.push(record);
    const execution = request.execution;
    if (request.mode === "pty") {
      // As a host's editor does for a terminal: a payload file in the folder root alone reads, named to the helper.
      mkdirSync(payloadRoot, { mode: 0o700, recursive: true });
      const payloadPath = path.join(payloadRoot, `${payload.executionId}-${randomUUID()}.json`);
      writeFileSync(payloadPath, `${JSON.stringify(payload)}\n`, { flag: "wx", mode: 0o600 });
      try {
        const ran = await runToEnd("script", ["-qec",
          ["sudo", "-n", process.execPath, helperPath, "execute", payloadPath].map(quoted).join(" "), "/dev/null"]);
        Object.assign(record, { exitCode: ran.status, output: ran.stdout.slice(-4000) });
        return { execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
      } finally {
        rmSync(payloadPath, { force: true });
      }
    }
    const ran = await helper(payload, { timeoutMs: request.mode === "capture" ? Math.max(120_000, Number(request.timeout) || 0) : 60_000 });
    if (request.mode === "capture") {
      Object.assign(record, { exitCode: ran.status });
      return { execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
    }
    if (ran.status !== 0) {
      Object.assign(record, { exitCode: ran.status, error: ran.stderr.trim().slice(-2000) });
      return { code: "proof_helper_start_failed", error: ran.stderr.trim() || "The helper did not start this service.", execution, ok: false };
    }
    const state = await inspectExecution(payload.executionId);
    Object.assign(record, { controlGroup: state.controlGroup || "", mainPid: Number(state.mainPid) || 0, unitName: state.unitName || "" });
    return { execution, ok: true, pid: Number(state.mainPid) || 0 };
  }

  /** The editor's controller lease, which every service's runner holds while the editor runs it. */
  async function listen() {
    rmSync(leaseName, { force: true });
    lease = net.createServer((socket) => {
      leaseConnections.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => leaseConnections.delete(socket));
    });
    await new Promise((resolve, reject) => {
      lease.once("error", reject);
      lease.listen(leaseName, resolve);
    });
  }

  async function close() {
    for (const socket of leaseConnections) socket.destroy();
    if (lease) await new Promise((resolve) => lease.close(() => resolve()));
    rmSync(leaseName, { force: true });
  }

  return Object.freeze({
    close,
    helper,
    inspectExecution,
    listen,
    provider: Object.freeze({ inspectExecution, runCommand, stopExecution }),
    requests,
    stopExecution
  });
}
