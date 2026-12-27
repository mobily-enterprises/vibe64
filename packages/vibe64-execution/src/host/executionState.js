// A managed execution's state, measurements and limit evidence, and stopping and releasing executions.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { MANAGED_EXECUTION_ID_PATTERN, managedExecutionId, managedExecutionUnitName } from "./executionIdentity.js";
import { openAllExecutionReceipts, readManagedExecutionResult } from "./executionReceipts.js";
import { runRootCommandAllowFailure, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { knownCounter, managedWorkflowCounters } from "./managedWorkflows.js";

const MANAGED_EXECUTION_STOP_TIMEOUT_MS = 15_000;
const MANAGED_EXECUTION_RELEASE_KEEP_MAX = 4096;
// The most executions one stop names: a workspace's running work, many times over.
const MANAGED_EXECUTION_STOP_MANY_MAX = 256;

/**
 * The runner's own control group's folder, or "" when it has none. A runner at the root of a cgroup namespace (in a
 * container, `0::/`) is in the container's own group, which /sys/fs/cgroup shows; the host hierarchy's root is no
 * one's own group, and it alone has no cgroup.type.
 */
function managedRunnerCgroupPath() {
  const membership = String(readFileSync("/proc/self/cgroup", "utf8") || "")
    .split("\n")
    .find((line) => line.startsWith("0::"));
  if (!membership) return "";
  const cgroupPath = path.join("/sys/fs/cgroup", membership.slice(3).replace(/^\/+/, ""));
  return existsSync(path.join(cgroupPath, "cgroup.type")) ? cgroupPath : "";
}

function managedRunnerCgroupMeasurements() {
  const cgroupPath = managedRunnerCgroupPath();
  if (!cgroupPath) {
    return {};
  }
  const cpu = cgroupKeyValues(path.join(cgroupPath, "cpu.stat"));
  const memoryEvents = cgroupKeyValues(path.join(cgroupPath, "memory.events"));
  const io = cgroupIoTotals(path.join(cgroupPath, "io.stat"));
  return {
    resourceCounters: managedWorkflowCounters(cgroupPath),
    cpuUsageNSec: String(Number(cpu.usage_usec || 0) * 1000),
    ioReadBytes: String(io.readBytes),
    ioWriteBytes: String(io.writeBytes),
    memoryCurrent: cgroupSingleValue(path.join(cgroupPath, "memory.current")),
    memoryPeak: cgroupSingleValue(path.join(cgroupPath, "memory.peak")),
    memorySwapCurrent: cgroupSingleValue(path.join(cgroupPath, "memory.swap.current")),
    oomKillCount: String(Number(memoryEvents.oom_kill || 0)),
    taskLimit: managedExecutionTaskLimitCounters(cgroupPath),
    tasksCurrent: cgroupSingleValue(path.join(cgroupPath, "pids.current")),
    tasksPeak: cgroupSingleValue(path.join(cgroupPath, "pids.peak"))
  };
}

function cgroupSingleValue(filePath = "") {
  try {
    const value = String(readFileSync(filePath, "utf8") || "0").trim();
    return /^[0-9]+$/u.test(value) ? value : "0";
  } catch (error) {
    if (error?.code === "ENOENT") {
      return "0";
    }
    throw error;
  }
}

function managedExecutionTaskLimitCounters(cgroupPath, read = readFileSync) {
  if (!cgroupPath) return null;
  try {
    const counter = (name) => {
      try { return knownCounter(/^max\s+(\d+)$/mu.exec(read(path.join(cgroupPath, name), "utf8"))?.[1]); }
      catch { return null; }
    };
    const local = counter("pids.events.local");
    const total = counter("pids.events");
    const count = local > 0 ? local : total;
    if (!(count > 0)) return null;
    // With pids_localevents, "max" counts originating fork failures, not
    // enforcement at this boundary. Never attribute those to this group's cap.
    const mount = read("/proc/self/mountinfo", "utf8").split("\n").find((line) =>
      line.split(" ")[4] === "/sys/fs/cgroup" && line.includes(" - cgroup2 "));
    return { source: "cgroup-pids-events", count,
      scope: local > 0 && mount && !mount.split(/[ ,]/u).includes("pids_localevents") ? "execution" : "unknown" };
  } catch { return null; } // Diagnostics must not prevent exit/cleanup recording.
}

function cgroupKeyValues(filePath = "") {
  try {
    return Object.fromEntries(String(readFileSync(filePath, "utf8") || "")
      .split(/\r?\n/u)
      .flatMap((line) => {
        const [key, value] = line.trim().split(/\s+/u);
        return key && /^[0-9]+$/u.test(value || "") ? [[key, value]] : [];
      }));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

function cgroupIoTotals(filePath = "") {
  let text = "";
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { readBytes: 0, writeBytes: 0 };
    }
    throw error;
  }
  let readBytes = 0;
  let writeBytes = 0;
  for (const line of String(text || "").split(/\r?\n/u)) {
    for (const field of line.trim().split(/\s+/u).slice(1)) {
      const [key, value] = field.split("=");
      if (key === "rbytes") readBytes += Number(value || 0);
      if (key === "wbytes") writeBytes += Number(value || 0);
    }
  }
  return { readBytes, writeBytes };
}

// What `systemctl show` is asked of each execution's unit.
const EXECUTION_UNIT_PROPERTIES = "LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,ExecMainStartTimestamp," +
  "ExecMainExitTimestamp,MainPID,ControlGroup,MemoryCurrent,MemoryPeak,MemorySwapCurrent,TasksCurrent,TasksMax,CPUUsageNSec," +
  "IOReadBytes,IOWriteBytes";

// One unit's `systemctl show` lines as their properties.
function unitPropertyValues(text = "") {
  const values = {};
  for (const line of String(text).split(/\r?\n/u)) {
    const separator = line.indexOf("=");
    if (separator > 0) {
      values[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return values;
}

function managedExecutionState(unitName = "", executionId = "", owner = {}, {
  query = runRootCommandAllowFailure,
  readResult = readManagedExecutionResult
} = {}) {
  const stateResult = query("systemctl", [
    "show",
    unitName,
    "--no-pager",
    "--timestamp=us+utc",
    `--property=${EXECUTION_UNIT_PROPERTIES}`
  ]);
  const values = unitPropertyValues(stateResult.stdout || "");
  return executionStateFrom(unitName, values, {
    answered: !stateResult.error && stateResult.status === 0 && Boolean(values.LoadState),
    recorded: executionId ? readResult(owner, executionId) : {}
  });
}

/**
 * Each execution's state, as managedExecutionState reads one, from one `systemctl show` of all their units and one
 * opening of the workspace's receipts: a stop polls its units every 25 ms and a reconcile inspects every ended
 * execution, so a read of 256 asks systemd once, not 256 times (data pass, 26 Dec 2026). systemctl answers each unit
 * named, a unit it does not know as not-found, its properties a block of its own after a blank line; a unit missing
 * from the answer is unanswered, its state unknown, never ended.
 * @param {{ executionId: string, unitName: string }[]} executions
 * @param {object} owner
 */
function managedExecutionStates(executions = [], owner = {}, {
  query = runRootCommandAllowFailure,
  openReceipts = () => openAllExecutionReceipts(owner)
} = {}) {
  if (executions.length === 0) return [];
  const stateResult = query("systemctl", [
    "show",
    ...executions.map(({ unitName }) => unitName),
    "--no-pager",
    "--timestamp=us+utc",
    `--property=Id,${EXECUTION_UNIT_PROPERTIES}`
  ]);
  const queryAnswered = !stateResult.error && stateResult.status === 0;
  const unitValues = new Map(String(stateResult.stdout || "").split(/\r?\n\r?\n/u)
    .map(unitPropertyValues)
    .map((values) => [values.Id, values]));
  const receipts = executions.some(({ executionId }) => executionId) ? openReceipts() : null;
  try {
    return executions.map(({ executionId, unitName }) => {
      const values = unitValues.get(unitName) || {};
      return executionStateFrom(unitName, values, {
        answered: queryAnswered && Boolean(values.LoadState),
        recorded: executionId ? receipts.result(executionId) : {}
      });
    });
  } finally {
    receipts?.close();
  }
}

// An execution's state from its unit's properties and its runner's receipt. A systemctl that could not answer (no
// binary, no bus, a refused call) says nothing about the unit: its state and scope are unknown, never ended or empty.
// A unit systemd does not know is an answer (exit 0, not-found).
function executionStateFrom(unitName, unitProperties, { answered, recorded }) {
  // systemctl supplies defaults even for a collected transient unit. They
  // describe no execution and must not replace the runner's saved receipt.
  const values = unitProperties.LoadState === "not-found" ? { LoadState: "not-found" } : unitProperties;
  const controlGroup = String(values.ControlGroup || "").trim();
  const cgroupPath = controlGroup
    ? path.join("/sys/fs/cgroup", controlGroup.replace(/^\/+/, ""))
    : "";
  const counters = managedWorkflowCounters(cgroupPath);
  // Delegated services can put every process in child groups. Only the
  // hierarchical populated counter proves the whole execution empty.
  const scopeEmpty = !answered ? null : cgroupPath && existsSync(cgroupPath) ? counters.scopeEmpty : true;
  // Prefer the runner's child-exit observation to the later wrapper exit.
  // systemd still supplies evidence if OOM killed the runner before its receipt.
  const runnerExit = Date.parse(recorded.exitObservedAt || "");
  const exitTimeSource = Number.isFinite(runnerExit) ? "runner" : "systemd";
  const exitTime = Number.isFinite(runnerExit) ? runnerExit : Date.parse(values.ExecMainExitTimestamp || "");
  const exitObservedAt = Number.isFinite(exitTime) && exitTime > 0 && exitTime <= Date.now()
    ? new Date(exitTime).toISOString() : "";
  return {
    resourceCounters: recorded.resourceCounters || counters,
    activeState: answered ? String(values.ActiveState || (recorded.executionId ? "inactive" : "unknown")) : "unknown",
    controlGroup,
    cpuUsageNSec: maximumCounter(values.CPUUsageNSec, recorded.cpuUsageNSec),
    // How the command ended, from its runner's receipt: systemd's main process is the runner, which, as its process
    // space's init, ends with 128 + the signal a command ended by. systemd's record answers while the command runs,
    // and when the runner ended before its receipt (an out-of-memory kill of the whole unit).
    execMainCode: String(recorded.execMainCode || values.ExecMainCode || ""),
    execMainStatus: String(recorded.execMainStatus || values.ExecMainStatus || ""),
    exitObservedAt,
    exitTimeSource: exitObservedAt ? exitTimeSource : "",
    ioReadBytes: maximumCounter(values.IOReadBytes, recorded.ioReadBytes),
    ioWriteBytes: maximumCounter(values.IOWriteBytes, recorded.ioWriteBytes),
    loadState: String(
      !answered
        ? "unknown"
        : values.LoadState !== "not-found"
          ? values.LoadState
          : recorded.executionId
            ? "recorded"
            : "not-found"
    ),
    mainPid: String(values.MainPID || "0"),
    memoryCurrent: maximumCounter(values.MemoryCurrent, recorded.memoryCurrent),
    memoryPeak: maximumCounter(values.MemoryPeak, recorded.memoryPeak),
    memorySwapCurrent: maximumCounter(values.MemorySwapCurrent, recorded.memorySwapCurrent),
    oomKillCount: maximumCounter(recorded.oomKillCount),
    taskLimit: recorded.taskLimit || managedExecutionTaskLimitCounters(cgroupPath),
    result: String(values.Result || recorded.result || ""),
    signal: String(recorded.signal || ""),
    controllerLeaseClosed: recorded.controllerLeaseClosed === true,
    scopeEmpty,
    startedAt: values.ExecMainStartTimestamp || recorded.startedAt || "",
    subState: String(values.SubState || "unknown"),
    tasksCurrent: maximumCounter(values.TasksCurrent, recorded.tasksCurrent),
    tasksPeak: maximumCounter(recorded.tasksPeak),
    tasksMax: String(values.TasksMax || "0"),
    unitName
  };
}

function maximumCounter(...values) {
  return String(values.reduce((maximum, value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > maximum ? number : maximum;
  }, 0));
}

function writeManagedExecutionState(unitName = "", executionId = "", owner = {}) {
  process.stdout.write(`${JSON.stringify(managedExecutionInspection(unitName, executionId, owner))}\n`);
}

/**
 * Each named execution's inspection, as `inspect` answers one, in one helper call: a reconcile that finds many
 * executions ended asks once, not one helper process each (16 Dec 2026: 150 ended agent commands took an editor's
 * start 74 s, two root helper calls apiece, its 90 s start check failed a host's release check), and reads their
 * states in one read (managedExecutionStates).
 * @param {{ executionId: string, unitName: string }[]} executions
 * @param {object} owner
 * @param {Parameters<typeof managedExecutionStates>[2]} [options]
 */
function managedExecutionInspections(executions = [], owner = {}, options = {}) {
  const states = managedExecutionStates(executions, owner, options);
  return executions.map(({ executionId, unitName }, index) =>
    managedExecutionInspection(unitName, executionId, owner, states[index]));
}

function managedExecutionInspection(unitName = "", executionId = "", owner = {},
  state = managedExecutionState(unitName, executionId, owner)) {
  let oomBoundary = null;
  let taskLimit = state.taskLimit;
  const startedAt = Date.parse(state.startedAt);
  const exitedAt = Date.parse(state.exitObservedAt);
  if ((state.result === "oom-kill" || Number(state.oomKillCount) > 0) &&
      startedAt > 0 && exitedAt >= startedAt) {
    // Failure-only, current-boot lookup. Never forward raw journal messages or
    // infer the binding limit from a configured maximum or victim's cgroup.
    const until = Math.min(Date.now(), exitedAt + 1000);
    const journal = spawnSync("journalctl", [
      "-k", "--boot=0", "--no-pager", "--output=json",
      "--output-fields=__REALTIME_TIMESTAMP,__SEQNUM_ID,__SEQNUM,_BOOT_ID,_SOURCE_MONOTONIC_TIMESTAMP,MESSAGE",
      "--lines=65", "--case-sensitive=yes",
      `--since=@${startedAt / 1000}`, `--until=@${until / 1000}`,
      `--grep=^oom-kill:|^/[^,]*/${unitName.replaceAll(".", "\\.")}(?:/[^,]*)?,task=`
    ], { encoding: "utf8", timeout: 2000, maxBuffer: 128 * 1024 });
    if (!journal.error && journal.status === 0) {
      oomBoundary = managedExecutionOomBoundary(journal.stdout, {
        unitName, workspace: workspaceFromDaemonUsername(owner.username), startedAt, until
      });
    }
  }
  if (!taskLimit && state.result && state.result !== "success" && startedAt > 0 && exitedAt >= startedAt) {
    const until = Math.min(Date.now(), exitedAt + 1000);
    const journal = spawnSync("journalctl", [
      "-k", "--boot=0", "--no-pager", "--output=json", "--output-fields=__REALTIME_TIMESTAMP,MESSAGE",
      "--lines=65", "--case-sensitive=yes", `--since=@${startedAt / 1000}`, `--until=@${until / 1000}`,
      `--grep=^cgroup: fork rejected by pids controller in /.*${unitName.replaceAll(".", "\\.")}(?:/|$)`
    ], { encoding: "utf8", timeout: 2000, maxBuffer: 128 * 1024 });
    if (!journal.error && journal.status === 0) taskLimit = managedExecutionTaskLimitJournal(journal.stdout, {
      unitName, workspace: workspaceFromDaemonUsername(owner.username), startedAt, until
    });
  }
  return {
    executionId,
    ok: true,
    ...state,
    oomBoundary,
    taskLimit
  };
}

function managedExecutionTaskLimitJournal(text, { unitName, workspace, startedAt, until }) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 128 * 1024) return null;
  const lines = text.trim().split(/\r?\n/u);
  if (lines.length > 64) return null;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const time = Number(entry?.__REALTIME_TIMESTAMP) / 1000;
    if (!Number.isFinite(time) || time < startedAt || time > until) continue;
    const group = typeof entry.MESSAGE === "string" &&
      /^cgroup: fork rejected by pids controller in (\/[a-zA-Z0-9_./-]{1,2048})$/u.exec(entry.MESSAGE)?.[1];
    if (!group) continue;
    const parts = group.split("/");
    const workIndex = parts.indexOf(`vibe64-${workspace}-work.slice`);
    if (parts[1] !== "vibe64.slice" || workIndex < 2 || parts.indexOf(unitName) <= workIndex ||
        parts.some((part, index) => index > 0 && (!part || part === "." || part === ".."))) continue;
    // The kernel logs the origin of the denied fork, NOT its limiting ancestor.
    // It logs only the first denial, so the number of journal rows is no count.
    return { source: "kernel-journal", scope: "unknown", count: null, recordedAt: new Date(time).toISOString() };
  }
  return null;
}

function managedExecutionOomBoundary(text, { unitName, workspace, startedAt, until }) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 128 * 1024) return null;
  const lines = text.trim().split(/\r?\n/u);
  if (lines.length > 64) return null; // A truncated search is not complete evidence.
  const entries = lines.flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  let evidence = null;
  for (const entry of entries) {
    const time = Number(entry?.__REALTIME_TIMESTAMP) / 1000;
    if (!Number.isFinite(time) || time < startedAt || time > until) continue;
    let message = entry.MESSAGE;
    if (typeof message === "string" && message.startsWith("oom-kill:") && message.endsWith(",task_memcg=")) {
      // Linux serializes OOM reports with oom_lock, but pr_cont can split long
      // group paths. Join only the immediately adjacent journal record in the
      // same boot/sequence, with a complete victim suffix and close kernel time.
      const next = entries.find((candidate) => /^[a-f0-9]{32}$/u.test(entry.__SEQNUM_ID || "") &&
        candidate?.__SEQNUM_ID === entry.__SEQNUM_ID && candidate?._BOOT_ID === entry._BOOT_ID &&
        /^[a-f0-9]{32}$/u.test(entry._BOOT_ID || "") && Number.isSafeInteger(Number(entry.__SEQNUM)) &&
        Number(candidate.__SEQNUM) === Number(entry.__SEQNUM) + 1 &&
        Number(candidate._SOURCE_MONOTONIC_TIMESTAMP) >= Number(entry._SOURCE_MONOTONIC_TIMESTAMP) &&
        Number(candidate._SOURCE_MONOTONIC_TIMESTAMP) - Number(entry._SOURCE_MONOTONIC_TIMESTAMP) <= 1_000_000 &&
        /^\/[a-zA-Z0-9_./-]+,task=[^,]+,pid=\d+,uid=\d+$/u.test(candidate.MESSAGE || ""));
      if (next) message += next.MESSAGE;
    }
    const match = typeof message === "string" && message.match(
      /^oom-kill:constraint=(CONSTRAINT_[A-Z_]+),.*?,(?:oom_memcg=(\/[^,]+)|(global_oom)),task_memcg=(\/[^,]+),task=/u
    );
    if (!match) continue;
    const [, constraint, memoryGroup, globalOom, taskGroup] = match;
    const parts = taskGroup.split("/");
    const workIndex = parts.indexOf(`vibe64-${workspace}-work.slice`);
    const executionIndex = parts.indexOf(unitName);
    if (parts[1] !== "vibe64.slice" || workIndex < 2 || executionIndex <= workIndex ||
        parts.some((part, index) => index > 0 && (part === "." || part === ".." || !/^[a-zA-Z0-9_.-]+$/u.test(part)))) continue;
    let scope;
    if (constraint === "CONSTRAINT_NONE" && globalOom) {
      scope = "host";
    } else if (constraint === "CONSTRAINT_MEMCG" && memoryGroup &&
        (taskGroup === memoryGroup || taskGroup.startsWith(`${memoryGroup}/`))) {
      const boundary = memoryGroup.split("/").at(-1);
      const executionGroup = parts.slice(0, executionIndex + 1).join("/");
      scope = memoryGroup === executionGroup || memoryGroup.startsWith(`${executionGroup}/`) ? "execution"
        : boundary === `vibe64-${workspace}-work.slice` ? "workspace_work"
        : boundary === `vibe64-${workspace}.slice` ? "workspace"
        : boundary === "vibe64.slice" ? "platform"
        : /-work-p[a-f0-9]{64}-s[a-f0-9]{64}-w[a-f0-9]{32}\.slice$/u.test(boundary) ? "workflow"
        : /-work-p[a-f0-9]{64}-s[a-f0-9]{64}\.slice$/u.test(boundary) ? "session"
        : /-work-p[a-f0-9]{64}\.slice$/u.test(boundary) ? "project" : "ancestor";
    } else {
      return null; // Placement constraints are not proof of host exhaustion.
    }
    const cgroup = memoryGroup || "";
    if (evidence && evidence.cgroup !== cgroup) return null;
    if (!evidence || time > Date.parse(evidence.recordedAt)) {
      evidence = { source: "kernel-journal", scope, cgroup, recordedAt: new Date(time).toISOString() };
    }
  }
  return evidence;
}

// A caller may bound how long a stop waits after SIGTERM before force-killing,
// up to the helper's own limit. The unit's 10 s TimeoutStopSec stays systemd's
// own escalation for longer requests.
function managedExecutionStopTimeoutMs(value) {
  if (value === undefined || value === null) {
    return MANAGED_EXECUTION_STOP_TIMEOUT_MS;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Vibe64 exec helper rejected an invalid managed execution stop timeout.");
  }
  return Math.min(value, MANAGED_EXECUTION_STOP_TIMEOUT_MS);
}

function stopManagedExecution(unitName = "", executionId = "", owner = {}, {
  readState = () => managedExecutionState(unitName, executionId, owner),
  removeRuntime = () => removeExecutionRuntime(owner, executionId),
  ...options
} = {}) {
  return stopManagedExecutions([{ executionId, unitName }], owner, {
    ...options,
    readStates: (list) => list.map(() => readState()),
    removeRuntime: () => removeRuntime()
  })[0];
}

/**
 * Stops one workspace's executions in one call, each as a stop of one would: every unit's stop job is queued at once,
 * so each unit's ExecStop runs before systemd signals its cgroup, they share the caller's one bound, and those still
 * running at it are force-killed together. A server that stops gives all its running executions one such call, so its
 * stop takes one unit's time however many run, instead of one helper process each (pass, 10 Dec 2026: 130-250 ms
 * apiece before its stop job was even queued, and every editor restart overran its 850 ms). Each look at the units is
 * one read of all those it looks at (managedExecutionStates), never one per unit.
 * @param {{ executionId: string, unitName: string }[]} executions
 * @param {object} owner
 */
function stopManagedExecutions(executions = [], owner = {}, {
  termTimeoutMs = MANAGED_EXECUTION_STOP_TIMEOUT_MS,
  run = runRootCommandAllowFailure,
  readStates = (list) => managedExecutionStates(list, owner),
  removeRuntime = ({ executionId }) => removeExecutionRuntime(owner, executionId),
  now = Date.now,
  wait = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
} = {}) {
  const initial = readStates(executions);
  const units = executions.map((execution, index) => ({ execution, initial: initial[index] }));
  // Reads the state of each of `list` in one read.
  const reread = (list) => {
    if (list.length === 0) return;
    readStates(list.map(({ execution }) => execution)).forEach((state, index) => { list[index].state = state; });
  };
  const unitNames = (list) => list.map(({ execution }) => execution.unitName);
  const running = units.filter(({ initial }) => !initial.scopeEmpty);
  if (running.length) {
    // Let each unit's ExecStop finish owned cleanup before systemd signals its
    // cgroup. Killing first can interrupt delegated container shutdown hooks.
    // The stops are queued, so the caller's bound, not TimeoutStopSec, decides
    // when unresponsive processes are force-killed.
    run("systemctl", ["stop", "--no-block", ...unitNames(running)]);
  }
  const deadline = now() + termTimeoutMs;
  for (const unit of units) if (unit.initial.scopeEmpty) unit.state = unit.initial;
  reread(running);
  let left = units.filter(({ state }) => !state.scopeEmpty);
  while (left.length && now() < deadline) {
    wait(25);
    reread(left);
    left = left.filter(({ state }) => !state.scopeEmpty);
  }
  if (left.length) {
    run("systemctl", ["kill", "--kill-who=all", "--signal=SIGKILL", ...unitNames(left)]);
  }
  if (running.length) {
    // Settle the queued stop jobs before reading the units' final state.
    run("systemctl", ["stop", ...unitNames(running)]);
    reread(running);
  }
  const ended = units.filter(({ state }) => state.scopeEmpty);
  for (const { execution } of ended) removeRuntime(execution);
  if (ended.length) {
    run("systemctl", ["reset-failed", ...unitNames(ended)]);
  }
  return units.map(({ execution, initial, state }) => ({
    executionId: execution.executionId,
    ok: state.scopeEmpty === true,
    scopeEmpty: state.scopeEmpty,
    stopped: initial.scopeEmpty === false,
    ...state
  }));
}

/**
 * The executions a stop of several names: a bounded list of this workspace's own, each once.
 * @param {unknown} executionIds
 * @param {object} owner
 */
function managedExecutionStopTargets(executionIds, owner = {}) {
  if (!Array.isArray(executionIds) || executionIds.length < 1 || executionIds.length > MANAGED_EXECUTION_STOP_MANY_MAX) {
    throw new Error("Vibe64 exec helper requires a bounded list of the managed executions it acts on.");
  }
  const ids = [...new Set(executionIds.map((id) => managedExecutionId(id)))];
  return ids.map((executionId) => ({ executionId, unitName: managedExecutionUnitName(executionId, owner) }));
}

function removeExecutionRuntime(owner, executionId) {
  const receipts = openAllExecutionReceipts(owner);
  try {
    receipts.remove(executionId);
  } finally {
    receipts.close();
  }
}

// A receipt directory is the runner's handoff to the controller and outlives
// its unit until the controller acknowledges it. Starting, the controller names
// every execution it still owns; every other receipt whose unit systemd has
// collected or keeps only as inactive or failed is released in this one call,
// and those failed unit records are reset. A loaded unfinished unit keeps both.
function releaseEndedManagedExecutions(owner = {}, keepExecutionIds = [], {
  listUnits = () => runRootCommandAllowFailure("systemctl", [
    "list-units", "--all", "--plain", "--no-legend", "--full",
    `vibe64-exec-${workspaceFromDaemonUsername(safeUsername(owner.username))}-*.service`
  ]),
  openReceipts = () => openAllExecutionReceipts(owner),
  resetFailed = (unitNames) => runRootCommandAllowFailure("systemctl", ["reset-failed", ...unitNames])
} = {}) {
  if (!Array.isArray(keepExecutionIds) || keepExecutionIds.length > MANAGED_EXECUTION_RELEASE_KEEP_MAX) {
    throw new Error("Vibe64 exec helper requires a bounded list of the executions to keep.");
  }
  const keptUnits = new Set(keepExecutionIds.map((id) => managedExecutionUnitName(managedExecutionId(id), owner)));
  const listed = listUnits();
  if (listed.error || listed.status !== 0) {
    throw new Error("Vibe64 exec helper could not list the workspace's execution units.");
  }
  const unfinished = new Set();
  const failed = [];
  for (const line of String(listed.stdout || "").split(/\r?\n/u)) {
    const [unitName = "", , activeState = ""] = line.trim().split(/\s+/u);
    if (!unitName || keptUnits.has(unitName)) continue;
    if (activeState === "failed") failed.push(unitName);
    else if (activeState !== "inactive") unfinished.add(unitName);
  }
  let released = 0;
  const receipts = openReceipts();
  try {
    for (const name of receipts.entries()) {
      if (!MANAGED_EXECUTION_ID_PATTERN.test(name) || name !== name.toLowerCase()) continue;
      const unitName = managedExecutionUnitName(name, owner);
      if (keptUnits.has(unitName) || unfinished.has(unitName)) continue;
      receipts.remove(name);
      released += 1;
    }
  } finally {
    receipts.close();
  }
  for (let index = 0; index < failed.length; index += 256) resetFailed(failed.slice(index, index + 256));
  return { ok: true, released, reset: failed.length };
}

export {
  managedExecutionInspections,
  managedExecutionOomBoundary,
  managedExecutionState,
  managedExecutionStopTargets,
  managedExecutionStopTimeoutMs,
  managedExecutionTaskLimitCounters,
  managedExecutionTaskLimitJournal,
  managedRunnerCgroupMeasurements,
  managedRunnerCgroupPath,
  releaseEndedManagedExecutions,
  stopManagedExecution,
  stopManagedExecutions,
  writeManagedExecutionState
};
