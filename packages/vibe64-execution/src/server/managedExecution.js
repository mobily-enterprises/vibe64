import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  stopCaptureExecution
} from "./engines/capture.js";
import {
  forgetEndedDetachedExecution,
  inspectDetachedExecution,
  stopDetachedExecution
} from "./engines/detached.js";
import {
  stopPtyExecution
} from "./engines/pty.js";
import {
  commandErrorResult
} from "./result.js";
import { linuxProcessStat, processEnded } from "./runtime/processEnded.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

let installedProvider = null;
const VIBE64_MANAGED_EXECUTION_REQUIRED_ENV = "VIBE64_MANAGED_EXECUTION_REQUIRED";
// How long a managed detached start waits for its runner to start its command, and how often it looks. The runner
// starts it as soon as it has started itself and reached its controller's lease, which it waits for at most 3 s
// (connectManagedExecutionController, in the helper). A short check, bounded by that wait, that
// tests/server/shortPollRule.unit.test.js allows with its reason.
const MANAGED_COMMAND_START_WAIT_MS = 10_000;
const MANAGED_COMMAND_POLL_MS = 25;

function installVibe64ManagedExecutionProvider(provider = null) {
  // readable-check: allow method-probe - input validation: a host's managed execution provider is checked when it is installed
  if (!provider || typeof provider.runCommand !== "function" || typeof provider.stopExecution !== "function") {
    throw new TypeError("A managed execution provider requires runCommand and stopExecution operations.");
  }
  if (installedProvider && installedProvider !== provider) {
    throw new Error("A managed execution provider is already installed.");
  }
  installedProvider = provider;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    if (installedProvider === provider) {
      installedProvider = null;
    }
  };
}

function vibe64ManagedExecutionProvider() {
  return installedProvider;
}

// The project and session of each execution this editor started through the provider, by its id, which names its unit
// (vibe64-exec-<workspace>-<id>.service): a session's control admits a caller in one of its own session's units alone
// (sessionPeer.js). One editor serves every project, and a session's id (its start time) is unique only within its
// project, so an execution serves a session of its own project alone: another project's session of the same id is
// another session. An engine runtime that runs the agent turns of every session one person made, in one process, serves
// that person's sessions alone (noteVibe64SharedExecution with its person): a person's sessions are one another's (the
// owner's decision of 9 Dec 2026), and another person's are not. One noted with no person still serves every session
// (SHARED), until each engine runtime names its person. An execution is forgotten when its capture ends, when it is
// stopped by its id, and with its session (forgetVibe64SessionExecutions, at the session's close); one that ends by
// itself waits for that close. An execution an earlier editor started is unknown here, and admits no session.
const SHARED = Symbol("every session");
// readable-check: allow no-process-state - per-process: the project and session of each execution this process started, which admits that execution's own units to their session's control
const sessionByExecution = new Map();
// readable-check: allow no-process-state - per-process: the host's answer to which person made a session and which sessions that person made, installed once by the host that keeps those records
let sessionViewResolver = null;

function noteVibe64SessionExecution(execution = {}) {
  const executionId = String(execution.id || "");
  const sessionId = String(execution.sessionId || "");
  const projectSlug = String(execution.projectSlug || "");
  if (executionId && sessionId) sessionByExecution.set(executionId, { projectSlug, sessionId });
}

/**
 * Notes an engine runtime this editor started whose one process runs many sessions' agent turns: every session one
 * person made, when it names that `person`, else every session.
 * @param {string} executionId
 * @param {{ person?: string }} [serves]
 */
function noteVibe64SharedExecution(executionId = "", { person = "" } = {}) {
  if (!executionId) return;
  const who = String(person || "").trim();
  sessionByExecution.set(String(executionId), who ? { person: who } : SHARED);
}

function forgetVibe64Execution(executionId = "") {
  sessionByExecution.delete(String(executionId || ""));
}

/**
 * Forgets a closing session's executions: those of its project, or, when the close knows no project, every execution
 * of that session id, so a closed session's units never keep its control.
 * @param {string} sessionId
 * @param {string} [projectSlug] the closing session's project
 */
function forgetVibe64SessionExecutions(sessionId = "", projectSlug = "") {
  for (const [executionId, owner] of sessionByExecution) {
    if (owner !== SHARED && owner.sessionId === sessionId && (!projectSlug || owner.projectSlug === projectSlug)) {
      sessionByExecution.delete(executionId);
    }
  }
}

/**
 * Whether an execution this editor started may act for the session `sessionId` of the project `projectSlug`: it is
 * that session's, in that project, or serves every session. One that serves one person's sessions is decided by
 * vibe64ExecutionMayActForSession, which asks who made the session.
 * @param {string} executionId
 * @param {string} sessionId
 * @param {string} [projectSlug] the project of the session whose control is asked
 */
function vibe64ExecutionServesSession(executionId = "", sessionId = "", projectSlug = "") {
  const owner = sessionByExecution.get(String(executionId || ""));
  if (!sessionId || !owner) return false;
  return owner === SHARED || (owner.sessionId === sessionId && owner.projectSlug === String(projectSlug || ""));
}

/**
 * Installs the host's answer to which sessions a unit of a session sees: `resolver({ projectSlug, sessionId })` answers
 * the person who made that session (its trusted record), whether that person is the workspace's owner, and the folders
 * of every open session that person made, that session among them (Execution's host sessionView.js), or null for a
 * session it cannot place, whose units then keep the workspace's whole view.
 * @param {(session: { projectSlug: string, sessionId: string }) => Promise<{ person: string, ownerSession: boolean, sessions: { folder: string, helpers?: string[], temp?: string }[] } | null>} resolver
 */
function installVibe64SessionViewResolver(resolver) {
  if (typeof resolver !== "function") throw new TypeError("A session view resolver is a function.");
  if (sessionViewResolver && sessionViewResolver !== resolver) throw new Error("A session view resolver is already installed.");
  sessionViewResolver = resolver;
  return () => {
    if (sessionViewResolver === resolver) sessionViewResolver = null;
  };
}

/**
 * The person who made a session and that person's sessions, as the installed resolver answers them, or null: no
 * resolver, an execution of no session, or a session the resolver cannot place.
 * @param {{ projectSlug?: string, sessionId?: string }} [session]
 */
async function vibe64SessionPersonView({ projectSlug = "", sessionId = "" } = {}) {
  const project = String(projectSlug || "");
  const session = String(sessionId || "");
  if (!sessionViewResolver || !project || !session) return null;
  const view = await sessionViewResolver({ projectSlug: project, sessionId: session });
  const person = String(view?.person || "").trim();
  return person && Array.isArray(view.sessions) && view.sessions.length > 0
    ? { person, ownerSession: view.ownerSession === true, sessions: view.sessions }
    : null;
}

/**
 * The view the helper gives a unit of an execution's session: `{ ownerSession, sessions }` (Execution's host
 * sessionView.js), or null for an execution of no session or one the resolver cannot place.
 * @param {{ projectSlug?: string, sessionId?: string }} [execution]
 */
async function vibe64SessionView(execution = {}) {
  const view = await vibe64SessionPersonView(execution);
  return view ? { ownerSession: view.ownerSession, sessions: view.sessions } : null;
}

/**
 * Whether an execution may act for a session (sessionPeer.js): one of that session's own, one serving every session,
 * or an engine runtime serving the person who made that session, as the resolver answers it. A session it cannot place
 * admits no person's engine runtime.
 * @param {string} executionId
 * @param {string} sessionId
 * @param {string} [projectSlug]
 */
async function vibe64ExecutionMayActForSession(executionId = "", sessionId = "", projectSlug = "") {
  if (vibe64ExecutionServesSession(executionId, sessionId, projectSlug)) return true;
  const owner = sessionByExecution.get(String(executionId || ""));
  if (!sessionId || !owner || owner === SHARED || !owner.person) return false;
  const view = await vibe64SessionPersonView({ projectSlug, sessionId });
  return view?.person === owner.person;
}

/**
 * Whether this host must run commands through a managed execution provider.
 * @param {RuntimeEnv} env
 */
function vibe64ManagedExecutionRequired(env) {
  return ["1", "true"].includes(String(env[VIBE64_MANAGED_EXECUTION_REQUIRED_ENV] || "")
    .trim()
    .toLowerCase());
}

/**
 * Starts a managed workflow; without a provider, only a host that requires one refuses.
 * @param {object} input the workflow the provider starts
 * @param {RuntimeEnv} env says whether this host requires managed execution
 */
async function startVibe64Workflow(input, env) {
  if (!installedProvider) {
    if (vibe64ManagedExecutionRequired(env)) throw new Error("The managed workflow provider is unavailable.");
    return { ok: true, workflow: null };
  }
  // readable-check: allow method-probe - optional operation: a managed execution provider without workflows refuses them
  if (typeof installedProvider.startWorkflow !== "function") {
    throw new Error("The installed managed execution provider does not support workflows.");
  }
  return installedProvider.startWorkflow(input);
}

async function setVibe64WorkflowPhase(workflowId, phase) {
  if (!workflowId) return;
  if (!installedProvider?.setWorkflowPhase) throw new Error("The managed workflow provider is unavailable.");
  return installedProvider.setWorkflowPhase(workflowId, phase);
}

async function finishVibe64Workflow(workflowId, options = {}) {
  if (!workflowId) return;
  if (!installedProvider?.finishWorkflow) throw new Error("The managed workflow provider is unavailable.");
  return installedProvider.finishWorkflow(workflowId, options);
}

function vibe64CapacityRejectedResult(execution = {}, options = {}) {
  const {
    code = "vibe64_capacity_rejected",
    estimatedMemoryBytes = 0,
    message = "This work cannot start while available memory is this low.",
    retryable = false,
    safelyAvailableMemoryBytes = 0
  } = options;
  return commandErrorResult(message, code, {
    execution: {
      estimatedMemoryBytes: Math.max(0, Number(estimatedMemoryBytes) || 0),
      id: String(execution.id || "").trim(),
      kind: String(execution.kind || "").trim(),
      outcome: "capacity_rejected",
      safelyAvailableMemoryBytes: Math.max(0, Number(safelyAvailableMemoryBytes) || 0),
      state: "rejected"
    },
    retryable: retryable === true
  });
}

/** /proc/<pid>/<name>, or "" when the process has gone or this process may not read it. */
function procText(pid, name, procRoot = "/proc") {
  return readFile(path.join(procRoot, String(pid), name), "utf8").catch(() => "");
}

/** The pids a process has in each process space it is in, this host's first (/proc/<pid>/status's NSpid). */
async function processSpacePids(pid, procRoot) {
  return /^NSpid:\s+(.+)$/mu.exec(await procText(pid, "status", procRoot))?.[1].trim().split(/\s+/u).map(Number) || [];
}

/**
 * The pid a detached start on a managed host answers: its command's, this host's, which leads a process group of its
 * own, as a start without a provider answers the child it spawned (runDetachedCommand). The provider answers its unit's
 * main process, the helper's runner. Each execution of the daemon or a person runs in a process space of its own
 * (PrivatePIDs=, accountUnitLines), whose init is that runner, in a process group of systemd's outside the space, and
 * its command is the child it starts as the leader of a group of its own (runManagedExecutionPayload). What owns a
 * command by its process group needs that leader: with the runner's pid a Codex app-server's ownership could not be
 * recorded, so Codex did not start on a managed host (12 Dec 2026). The runner may still be starting when its unit's
 * start returns, so this waits for its command to lead its group: of the runner's children (an init also adopts what
 * its command's processes leave), the first it started, which has the lowest pid in their space. A pid that is no
 * process space's init, or that cannot be read, is answered as it was given; a runner that ends, or starts no command
 * in time, ran none, and is answered as null: the start still succeeded, and its execution id still names its unit,
 * which stops and inspects it, but no process of its command can be watched or owned by its pid.
 * @param {unknown} pid what the provider answered
 * @param {{ procRoot?: string, cgroupRoot?: string }} [roots] where /proc and the cgroup2 mount are (tests give others)
 */
async function managedDetachedCommandPid(pid, { procRoot = "/proc", cgroupRoot = "/sys/fs/cgroup" } = {}) {
  const runner = Number(pid);
  if (!Number.isSafeInteger(runner) || runner <= 1) return pid;
  const spaces = await processSpacePids(runner, procRoot);
  if (spaces.length < 2 || spaces.at(-1) !== 1) return pid;
  const group = /^0::(\/\S*)$/mu.exec(await procText(runner, "cgroup", procRoot))?.[1] || "";
  const deadline = Date.now() + MANAGED_COMMAND_START_WAIT_MS;
  for (;;) {
    const listed = String(await readFile(path.join(cgroupRoot, group, "cgroup.procs"), "utf8").catch(() => ""))
      .split("\n").map(Number).filter((id) => Number.isSafeInteger(id) && id > 1 && id !== runner);
    let command = null;
    for (const candidate of new Set(listed)) {
      const stat = linuxProcessStat(await procText(candidate, "stat", procRoot));
      if (stat?.parentId !== runner || stat.groupId !== candidate || processEnded(stat)) continue;
      const order = (await processSpacePids(candidate, procRoot)).at(-1);
      if (Number.isSafeInteger(order) && (!command || order < command.order)) command = { order, pid: candidate };
    }
    if (command) return command.pid;
    const own = linuxProcessStat(await procText(runner, "stat", procRoot));
    if (!own || processEnded(own) || Date.now() >= deadline) return null;
    await delay(MANAGED_COMMAND_POLL_MS);
  }
}

async function inspectVibe64Service(executionId) {
  if (!installedProvider) return inspectDetachedExecution(executionId);
  const result = await installedProvider.inspectExecution(executionId);
  // The execution gateway translates host observations; native-agent adapters
  // must not know systemd's child-status codes or mistake an absent unit for exit 0.
  const reason = String(result.execMainCode || "");
  const status = String(result.execMainStatus ?? "");
  const exited = ["1", "exited"].includes(reason);
  const killed = ["2", "3", "killed", "dumped"].includes(reason);
  const signal = result.signal || (killed ? (status.startsWith("SIG") ? status
    : Object.entries(constants.signals).find(([, number]) => String(number) === status)?.[0]) : null);
  return {
    ...result,
    running: exited || killed || result.scopeEmpty === true ? false : result.scopeEmpty === false ? true : null,
    exitCode: exited && /^\d+$/u.test(status) ? Number(status) : null,
    signal: signal || null
  };
}

/**
 * Closes a detached execution its caller saw end, with the exit status its caller read (an agent command, whose
 * result its caller reads), so the host records it now rather than at its next sweep. The installed provider must
 * offer `endExecution`: one without it fails here, naming the fix. Without a provider there is nothing to close: a
 * detached execution this server ran ends with its process, and the record this server keeps of it goes once its
 * process group is empty, so a later stop of it finds none.
 * @param {string} executionId
 * @param {{ exitCode?: number }} [ending]
 * @returns {Promise<{ ok: boolean, closed: boolean }>}
 */
async function endVibe64Execution(executionId = "", { exitCode } = {}) {
  const normalizedExecutionId = String(executionId || "").trim();
  if (!normalizedExecutionId) return { ok: true, closed: false };
  if (!installedProvider) {
    forgetEndedDetachedExecution(normalizedExecutionId);
    return { ok: true, closed: false };
  }
  // readable-check: allow method-probe - input validation: a provider installed before endExecution existed fails loudly here
  if (typeof installedProvider.endExecution !== "function") {
    throw new TypeError("The managed execution provider has no endExecution: a host's provider closes a detached " +
      "execution its caller saw end (endVibe64Execution); add it to the provider installVibe64ManagedExecutionProvider installs.");
  }
  return installedProvider.endExecution(normalizedExecutionId, { exitCode });
}

async function stopVibe64Execution(executionId = "", options = {}) {
  const normalizedExecutionId = String(executionId || "").trim();
  if (!normalizedExecutionId) {
    return {
      code: "vibe64_execution_id_required",
      error: "An execution id is required.",
      ok: false
    };
  }
  if (installedProvider) {
    forgetVibe64Execution(normalizedExecutionId);
    return installedProvider.stopExecution(normalizedExecutionId, options);
  }
  const captured = await stopCaptureExecution(normalizedExecutionId);
  if (captured.code !== "vibe64_execution_not_found") return captured;
  const detached = await stopDetachedExecution(normalizedExecutionId, options);
  if (detached.code !== "vibe64_execution_not_found") {
    return detached;
  }
  return stopPtyExecution(normalizedExecutionId, options);
}

/**
 * Stops a detached service whose owner keeps only its execution ID, such as a
 * Claude chat or a conversation helper. Without a provider, a restored ID this
 * server does not hold came from an earlier server, whose reaper stopped that
 * service's process group when the server ended. An owner that also keeps the
 * process's own identity (Codex) stops with stopVibe64Execution instead, where
 * such an ID stays not found, so that owner's stronger identity proof still runs.
 */
async function stopVibe64RestoredService(executionId = "", options = {}) {
  const result = await stopVibe64Execution(executionId, options);
  if (installedProvider || result?.code !== "vibe64_execution_not_found" || process.platform === "win32") {
    return result;
  }
  return {
    executionId: String(executionId || "").trim(),
    ok: true,
    scopeEmpty: true,
    stopped: false
  };
}

async function stopVibe64OwnedExecutions(selector = {}, options = {}) {
  if (installedProvider?.stopOwnedExecutions) {
    return installedProvider.stopOwnedExecutions(selector, options);
  }
  // Without a provider the caller stops its own executions by ID. No detached
  // command an earlier server started survives it, so no other owned scope remains.
  return {
    closed: 0,
    ok: true,
    processExitProofs: [],
    scopeEmpty: true,
    supported: false
  };
}

export {
  endVibe64Execution,
  forgetVibe64Execution,
  forgetVibe64SessionExecutions,
  inspectVibe64Service,
  finishVibe64Workflow,
  managedDetachedCommandPid,
  installVibe64SessionViewResolver,
  noteVibe64SessionExecution,
  noteVibe64SharedExecution,
  VIBE64_MANAGED_EXECUTION_REQUIRED_ENV,
  installVibe64ManagedExecutionProvider,
  setVibe64WorkflowPhase,
  startVibe64Workflow,
  stopVibe64Execution,
  stopVibe64OwnedExecutions,
  stopVibe64RestoredService,
  vibe64CapacityRejectedResult,
  vibe64ExecutionMayActForSession,
  vibe64ExecutionServesSession,
  vibe64ManagedExecutionProvider,
  vibe64ManagedExecutionRequired,
  vibe64SessionPersonView,
  vibe64SessionView
};
