import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stagingAreaRoot } from "../../packages/vibe64-execution/src/host/stagingAccounts.js";
import {
  helperChildEnv,
  helperCommandPath,
  helperSettings,
  managedExecutionRuntimeBase,
  parseEnvironmentFile
} from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { executionReceiptLines, openManagedExecutionReceipts } from "../../packages/vibe64-execution/src/host/executionReceipts.js";
import { sessionSecretsFolder, sessionSecretsLines } from "../../packages/vibe64-execution/src/host/sessionSecrets.js";
import { ensureOwnedFolders, openHandedOverDirectory } from "../../packages/vibe64-execution/src/host/hostFiles.js";
import {
  managedExecutionOomBoundary,
  managedExecutionState,
  managedExecutionStopTimeoutMs,
  managedExecutionTaskLimitCounters,
  managedExecutionTaskLimitJournal,
  managedExecutionStopTargets,
  releaseEndedManagedExecutions,
  stopManagedExecution,
  stopManagedExecutions
} from "../../packages/vibe64-execution/src/host/executionState.js";
import { sessionTempUnitLines, startManagedExecutionUnit } from "../../packages/vibe64-execution/src/host/managedExecution.js";
import { consumeManagedExecutionRequestPayload, INPUT_LIMIT_BYTES } from "../../packages/vibe64-execution/src/host/helperPayload.js";
import {
  STAGING_ACCOUNT_USERNAME_PREFIX,
  assertEnabledForVibe64,
  DAEMON_USERNAME_PREFIX,
  MANAGED_ROOT,
  MEMBERSHIP_DIRECTORY
} from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import {
  ensureManagedServiceProcessOwnership,
  restartManagedServiceUnit,
  stopManagedServiceUnit
} from "../../packages/vibe64-execution/src/host/serviceOperations.js";
import {
  editorPrivateStateLine,
  editorPrivateStateLines,
  editorPrivateStateRoot
} from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import { stagingUnitFile, managedServiceFolder, managedServiceUnit } from "../../packages/vibe64-execution/src/host/systemdUnits.js";
import {
  assertManagedServiceFolder,
  managedServiceFolders,
  managedServicesLines,
  privateWorkspaceFolderLines,
  sessionServiceFolders,
  stagingWorkspaceAreaLines
} from "../../packages/vibe64-execution/src/host/workspaceHiddenFolders.js";
import {
  RUNTIME_PACKS,
  VIBE64_INTERACTIVE_RUNTIME_PACKS
} from "../../packages/vibe64-execution/src/server/runtime/runtimePacks.js";
import { execHelperSource as helperSource } from "../fixtures/execHelperSource.js";

const HELPER_SOURCE_URL = new URL("../../packages/vibe64-execution/src/host/execHelper.js", import.meta.url);
// The workspace daemon account the helper serves, as the helper names it.
const daemonUser = (workspace) => `${DAEMON_USERNAME_PREFIX}${workspace}`;
// A valid execution ID made of one repeated hex digit.
const executionIdOf = (digit) => `${digit.repeat(8)}-0000-4000-8000-${digit.repeat(12)}`;

const oomUnit = `vibe64-exec-test-${"c".repeat(32)}.service`;
const oomWork = "/vibe64.slice/vibe64-test.slice/vibe64-test-work.slice";
const oomProject = `${oomWork}/vibe64-test-work-p${"a".repeat(64)}.slice`;
const oomSession = `${oomProject}/vibe64-test-work-p${"a".repeat(64)}-s${"b".repeat(64)}.slice`;
const oomWorkflow = `${oomSession}/vibe64-test-work-p${"a".repeat(64)}-s${"b".repeat(64)}-w${"d".repeat(32)}.slice`;
const oomExecution = `${oomWorkflow}/${oomUnit}`;
const oomQuery = { unitName: oomUnit, workspace: "test", startedAt: 1000, until: 3000 };

test("a collected unit cannot overwrite the runner's exit and task-denial receipt with systemd defaults", () => {
  const startedAt = "2026-10-14T00:05:31.000Z";
  const exitObservedAt = "2026-10-14T00:06:05.000Z";
  const taskLimit = { source: "cgroup-pids-events", scope: "execution", count: 1 };
  const state = managedExecutionState(oomUnit, "execution", {}, {
    query: () => ({ status: 0, stdout: "LoadState=not-found\nActiveState=inactive\nResult=success\nExecMainCode=0\nExecMainStatus=0\nTasksMax=9999\n" }),
    readResult: () => ({ executionId: "execution", startedAt, exitObservedAt,
      result: "exit-code", execMainCode: "exited", execMainStatus: "23", taskLimit, tasksPeak: "128" })
  });
  assert.equal(state.loadState, "recorded");
  assert.equal(state.result, "exit-code");
  assert.equal(state.execMainStatus, "23");
  assert.equal(state.startedAt, startedAt);
  assert.equal(state.exitObservedAt, exitObservedAt);
  assert.equal(state.tasksPeak, "128");
  assert.equal(state.tasksMax, "0", "a disappeared unit has no observed current limit");
  assert.deepEqual(state.taskLimit, taskLimit);
});

test("task denial counters prove only the boundary their mount semantics identify", () => {
  const mount = "37 28 0:31 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw,nsdelegate";
  const values = { "/proc/self/mountinfo": mount,
    "/group/pids.events.local": "max 3\n", "/group/pids.events": "max 5\n" };
  const read = (name) => { if (!(name in values)) throw new Error("missing"); return values[name]; };
  assert.deepEqual(managedExecutionTaskLimitCounters("/group", read),
    { source: "cgroup-pids-events", scope: "execution", count: 3 });
  values["/proc/self/mountinfo"] += ",pids_localevents";
  assert.equal(managedExecutionTaskLimitCounters("/group", read).scope, "unknown");
  values["/proc/self/mountinfo"] = mount;
  values["/group/pids.events.local"] = "max 0\n";
  assert.deepEqual(managedExecutionTaskLimitCounters("/group", read),
    { source: "cgroup-pids-events", scope: "unknown", count: 5 });
  values["/group/pids.events"] = "max 0\n";
  assert.equal(managedExecutionTaskLimitCounters("/group", read), null);
  values["/group/pids.events"] = "max 9007199254740992\n";
  assert.equal(managedExecutionTaskLimitCounters("/group", read), null);
  assert.equal(managedExecutionTaskLimitCounters("/missing", read), null);
});

test("kernel fork-denial records identify the owned activity, never invent the binding ancestor or denial count", () => {
  const line = (group = oomExecution, time = "2000000") => JSON.stringify({ __REALTIME_TIMESTAMP: time,
    MESSAGE: `cgroup: fork rejected by pids controller in ${group}` });
  assert.deepEqual(managedExecutionTaskLimitJournal(line(), oomQuery), {
    source: "kernel-journal", scope: "unknown", count: null, recordedAt: "1970-01-01T00:00:02.000Z"
  });
  for (const text of [line(oomExecution.replace(oomUnit, `other-${oomUnit}`)),
    line(oomExecution.replaceAll("vibe64-test", "vibe64-foreign")), line(`${oomExecution}/..`),
    line(oomExecution, "999000"), line(oomExecution, "3001000"), line(oomExecution, "NaN"),
    "invalid", "", Array(65).fill(line()).join("\n"), "x".repeat(128 * 1024 + 1)
  ]) assert.equal(managedExecutionTaskLimitJournal(text, oomQuery), null);
});
function oomLine(group, { taskGroup = oomExecution, time = "2000000", constraint = "CONSTRAINT_MEMCG" } = {}) {
  return JSON.stringify({ __REALTIME_TIMESTAMP: time,
    MESSAGE: `oom-kill:constraint=${constraint},nodemask=(null),cpuset=/,mems_allowed=0,${group ? `oom_memcg=${group}` : "global_oom"},task_memcg=${taskGroup},task=node,pid=123,uid=1000` });
}

test("kernel OOM attribution distinguishes the exceeded group from the victim's group", () => {
  for (const [group, scope] of [
    [oomExecution, "execution"], [oomWorkflow, "workflow"], [oomSession, "session"],
    [oomProject, "project"], [oomWork, "workspace_work"], ["/vibe64.slice/vibe64-test.slice", "workspace"],
    ["/vibe64.slice", "platform"]
  ]) {
    assert.deepEqual(managedExecutionOomBoundary(oomLine(group), oomQuery), {
      source: "kernel-journal", scope, cgroup: group, recordedAt: "1970-01-01T00:00:02.000Z"
    });
  }
  assert.equal(managedExecutionOomBoundary(oomLine("", { constraint: "CONSTRAINT_NONE" }), oomQuery).scope, "host");
});

test("kernel OOM evidence excludes other executions, workspaces, times and placement constraints", () => {
  for (const line of [
    oomLine(oomWork, { taskGroup: oomExecution.replace(oomUnit, `other-${oomUnit}`) }),
    oomLine(oomWork, { taskGroup: oomExecution.replaceAll("vibe64-test", "vibe64-foreign") }),
    oomLine(oomWork, { time: "999000" }), oomLine(oomWork, { time: "3001000" }),
    oomLine(oomWork, { time: "NaN" }), oomLine(`${oomWork}/sibling.slice`),
    oomLine("", { constraint: "CONSTRAINT_CPUSET" }),
    oomLine("", { constraint: "CONSTRAINT_MEMORY_POLICY" }),
    JSON.stringify({ MESSAGE: "Killed process 123 (node)" }), "invalid", ""
  ]) assert.equal(managedExecutionOomBoundary(line, oomQuery), null, line);
});

test("conflicting or truncated kernel evidence stays unknown and repeated evidence is bounded", () => {
  assert.equal(managedExecutionOomBoundary([oomLine(oomWork), oomLine(oomExecution)].join("\n"), oomQuery), null);
  assert.equal(managedExecutionOomBoundary(Array(65).fill(oomLine(oomWork)).join("\n"), oomQuery), null);
  assert.equal(managedExecutionOomBoundary("x".repeat(128 * 1024 + 1), oomQuery), null);
  const result = managedExecutionOomBoundary([oomLine(oomWork, { time: "2100000" }), oomLine(oomWork)].join("\n"), oomQuery);
  assert.equal(result.recordedAt, "1970-01-01T00:00:02.100Z");
  assert.deepEqual(Object.keys(result).sort(), ["cgroup", "recordedAt", "scope", "source"]);
});

test("long kernel OOM records require an adjacent same-boot continuation, not timestamp proximity alone", () => {
  const full = JSON.parse(oomLine(oomWorkflow));
  const [prefix, suffix] = full.MESSAGE.split(",task_memcg=");
  const first = { ...full, MESSAGE: `${prefix},task_memcg=`, __SEQNUM_ID: "1".repeat(32),
    _BOOT_ID: "2".repeat(32), __SEQNUM: "17", _SOURCE_MONOTONIC_TIMESTAMP: "1000" };
  const second = { ...first, MESSAGE: suffix, __SEQNUM: "18", _SOURCE_MONOTONIC_TIMESTAMP: "1020" };
  const text = (next) => [next, first].map((entry) => JSON.stringify(entry)).join("\n");
  assert.equal(managedExecutionOomBoundary(text(second), oomQuery)?.scope, "workflow");
  for (const change of [{ __SEQNUM: "19" }, { __SEQNUM_ID: "3".repeat(32) }, { _BOOT_ID: "3".repeat(32) },
    { _SOURCE_MONOTONIC_TIMESTAMP: "900" }, { _SOURCE_MONOTONIC_TIMESTAMP: "1001001" },
    { MESSAGE: suffix.replace(oomUnit, "foreign.service") }, { MESSAGE: suffix.replace(/,task=.*/u, "") }
  ]) assert.equal(managedExecutionOomBoundary(text({ ...second, ...change }), oomQuery), null);
});

test("execution helper waits for a delayed nonblocking stdin payload", async () => {
  const child = spawn(process.execPath, [
    new URL(HELPER_SOURCE_URL).pathname,
    "execute"
  ], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk || "");
  });

  // jskit-test: fixed-wait - the latency of the late payload writer this test simulates, which leaves the helper's nonblocking stdin empty at first: the helper process (helperPayload.js readStdin) gives no sign that its first readSync found stdin empty (EAGAIN) and it is waiting with Atomics.wait, so nothing tells the test when to write; a line on stderr, or a file the test names, on that first empty read would let the test write then instead
  await new Promise((resolve) => setTimeout(resolve, 100));
  child.stdin.end("{}\n");
  const exitCode = await new Promise((resolve) => child.once("close", resolve));

  assert.equal(exitCode, 2);
  assert.match(stderr, /rejected a non-normalized execution payload/u);
  assert.doesNotMatch(stderr, /EAGAIN|resource temporarily unavailable/u);
});

// Run as a script, the helper's main() starts while its entry is still being
// evaluated, so a constant the entry declares below that call would not exist
// yet. The modules it imports are evaluated before it.
test("execution helper starts only after every module declaration is initialized", async () => {
  const source = await readFile(HELPER_SOURCE_URL, "utf8");
  const start = source.indexOf("if (import.meta.main)");
  const declarations = [...source.matchAll(/^(?:const|let|class) /gmu)].map((match) => match.index);
  assert.ok(start > 0 && declarations.length > 0);
  assert.ok(declarations.every((index) => index < start), "every module constant is declared before main() runs");
});

test("execution helper source is the real host helper, not the package stub", async () => {
  const source = await helperSource();

  assert.match(source, /const ALLOWED_OPERATIONS = new Set/u);
  assert.match(source, /"github-api-command"/u);
  assert.match(source, /"github-workflow-command"/u);
  assert.match(source, /"health-status"/u);
  assert.match(source, /"vibe64-command"/u);
  assert.match(source, /^ {2}"staging-access",$/mu);
  assert.match(source, /process\.argv\[2\] === "staging-shell" && process\.argv\.length === 3/u);
  assert.match(source, /process\.argv\[2\] === "staging-service"/u);
  // An operation outside the allowlist is unknown, whatever it was once called: no old name is kept.
  assert.doesNotMatch(source, /production-(?:access|shell|service|enter)/u);
  assert.match(source, /const operation = String\(payload\.operation \|\| ""\)\.trim\(\);\n {2}if \(!ALLOWED_OPERATIONS\.has\(operation\)\)/u);
  assert.doesNotMatch(source, /has not been installed from this source package/u);
});

test("execution helper preserves operation and command allowlists", async () => {
  const source = await helperSource();

  assert.match(source, /if \(!ALLOWED_OPERATIONS\.has\(operation\)\)/u);
  assert.match(source, /"account-status"/u);
  assert.match(source, /if \(!ALLOWED_COMMANDS\.has\(command\)\)/u);
  assert.match(source, /Vibe64 exec helper rejected an unknown operation/u);
  assert.match(source, /Vibe64 exec helper rejected an unknown command/u);
});

test("execution Stop lets systemd run service cleanup before signalling the cgroup", async () => {
  const source = await helperSource();
  const stop = source.slice(source.indexOf('function stopManagedExecution('), source.indexOf('function releaseEndedManagedExecutions('));
  const firstStop = stop.indexOf('["stop", "--no-block", ...unitNames(running)]');
  assert.ok(firstStop > 0);
  assert.doesNotMatch(stop.slice(0, firstStop), /SIGTERM|SIGKILL|kill-who/u);
  assert.match(stop.slice(firstStop), /SIGKILL/u, "unresponsive descendants still have bounded forced cleanup");
});

// Each finite capture is its own transient unit, and systemd's Starting,
// Started, Deactivated and Consumed lines for each one filled host journals.
// Its result reaches the caller; notices, warnings and errors (a failed result,
// a failing exit, an OOM kill) still reach the journal. Interactive terminals
// and agents keep the default level, so sudo's informational audit of commands
// run there is kept.
test("finite captures keep systemd's routine unit lines out of the journal", async () => {
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\.\.\.\(mode === "capture" \? \["--property=LogLevelMax=notice", "--wait", "--pipe"\] : \[\]\)/u);
  assert.match(args, /\.\.\.\(mode === "pty" \? \["--wait", "--pty"\] : \[\]\)/u);
  assert.equal(args.match(/LogLevelMax/gu).length, 1);
});

// No execution ever gains privileges: a person's sudo rules or setuid programs never lift a command run as them, and
// the daemon's own executions (an agent's commands, its assistant, Preview, a browser, a capture) can never use the
// daemon's sudo rule, which names this helper, to start work outside their own unit. The runner starts with no new
// privileges, set by setpriv itself so that no systemd drop-in can switch it off.
test("no managed execution can ever gain privileges, the daemon's own included", async () => {
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\n {4}\.\.\.NO_NEW_PRIVILEGES_COMMAND,\n {4}helperPath,\n {4}"run-managed",/u);
  assert.doesNotMatch(args, /no-new-privs|targetUser\.username !== owner\.username \?/u, "no execution starts without it");
  const target = source.slice(source.indexOf("function managedExecutionTargetUser("), source.indexOf("function managedExecutionId("));
  assert.match(target, /if \(targetUser\.username !== owner\.username\) \{\n {4}assertActablePerson\(owner, targetUser\);/u,
    "every other target must be a registered person without administrator power");
});

// A unit that ignores SIGTERM: its scope empties only once it is force-killed.
function unresponsiveUnit({ initiallyEmpty = false } = {}) {
  let clock = 0;
  let killed = initiallyEmpty;
  const commands = [];
  const released = [];
  return {
    commands,
    released,
    killedAt: () => commands.find((entry) => entry.args[0] === "kill")?.at ?? null,
    options: {
      run: (command, args) => {
        commands.push({ at: clock, command, args });
        if (args[0] === "kill") killed = true;
        return { status: 0, stdout: "" };
      },
      readState: () => ({ scopeEmpty: killed, unitName: "unit.service" }),
      removeRuntime: () => released.push(clock),
      now: () => clock,
      wait: (milliseconds) => { clock += milliseconds; }
    }
  };
}

// Conversation stops ask for 3 s; the unit's own 10 s TimeoutStopSec is longer
// than the server's 8 s shutdown deadline.
test("execution Stop force-kills an unresponsive unit at the caller's bound", () => {
  const bounded = unresponsiveUnit();
  const result = stopManagedExecution("unit.service", "execution", {}, { termTimeoutMs: 3000, ...bounded.options });
  assert.equal(result.scopeEmpty, true);
  assert.equal(result.stopped, true);
  assert.ok(bounded.killedAt() >= 3000 && bounded.killedAt() < 3100, `killed at ${bounded.killedAt()} ms`);
  assert.deepEqual(bounded.commands.map(({ args }) => args.join(" ")), [
    "stop --no-block unit.service",
    "kill --kill-who=all --signal=SIGKILL unit.service",
    "stop unit.service",
    "reset-failed unit.service"
  ]);
  assert.equal(bounded.released.length, 1, "the runtime receipt directory is released once the scope is empty");
  const unbounded = unresponsiveUnit();
  stopManagedExecution("unit.service", "execution", {}, unbounded.options);
  assert.ok(unbounded.killedAt() >= 15_000, "without a bound the helper keeps its 15 s limit");
});

// An agent service keeps its private home, configuration and data in its own
// receipt, so the Stop or release-ended that removes that receipt removes them
// too, even after the server that started it lost its handle.
test("a service's private directory lives in its receipt and is named to the unit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-private-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const targetUser = { gid: process.getgid(), uid: process.getuid() };
  const directory = path.join(root, "executions");
  const receipts = openManagedExecutionReceipts(directory, { ...targetUser, create: true, legacyUid: targetUser.uid });
  t.after(() => receipts.close());
  const [service, finite] = ["d", "e"].map(executionIdOf);
  const runnerCommand = async (executionId, options) => {
    receipts.create(executionId, targetUser, { args: [], command: "/bin/true", cwd: "/", env: { LANG: "C" }, executionId }, options);
    return JSON.parse(await readFile(path.join(directory, executionId, "command.json"), "utf8"));
  };

  const privateDirectory = path.join(directory, service, "private");
  assert.deepEqual((await runnerCommand(service, { privateDirectory: true })).env,
    { LANG: "C", VIBE64_EXECUTION_PRIVATE_DIR: privateDirectory });
  const created = await stat(privateDirectory);
  assert.deepEqual([created.isDirectory(), created.mode & 0o777, created.uid], [true, 0o700, targetUser.uid]);
  assert.deepEqual((await runnerCommand(finite)).env, { LANG: "C" });
  assert.deepEqual(await readdir(path.join(directory, finite)), ["command.json"]);
  const helper = await helperSource();
  assert.match(helper, /detached: mode === "detached",/u, "only detached executions, the services, get one");
  assert.match(helper, /receipts\.create\(executionId, targetUser, runnerCommand, \{ privateDirectory: detached \}\);/u);

  receipts.remove(service);
  assert.equal(existsSync(privateDirectory), false, "removing the receipt removes its private directory");
});

// A receipt's command.json holds the command's whole environment, which no other execution may read: a start that fails
// leaves none behind for the editor's next start to sweep.
test("a receipt that can't be made whole, or whose execution fails to start, is removed with the command it holds", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-unmade-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const targetUser = { gid: process.getgid(), uid: process.getuid() };
  const directory = path.join(root, "executions");
  const receipts = openManagedExecutionReceipts(directory, { ...targetUser, create: true, legacyUid: targetUser.uid });
  t.after(() => receipts.close());
  const executionId = executionIdOf("f");
  // A target user with no group: its private directory is made, then refused its owner.
  assert.throws(() => receipts.create(executionId, { uid: targetUser.uid }, {
    args: [], command: "/bin/true", cwd: "/", env: { LANG: "C" }, executionId
  }, { privateDirectory: true }));
  assert.deepEqual(await readdir(directory), [], "no partial receipt is left");
  // A start makes its receipt and runs systemd-run at once (startManagedExecutionUnit): the receipt is there while
  // systemd-run runs, and stays only for a detached execution it started.
  const runnerCommand = { args: [], command: "/bin/true", cwd: "/", env: { LANG: "C" }, executionId };
  const start = (detached, answer) => startManagedExecutionUnit(receipts, {
    detached, executionId, runnerCommand, systemdArgs: ["--quiet"], targetUser
  }, {
    run: (command, args) => {
      assert.deepEqual([command, args], ["systemd-run", ["--quiet"]]);
      assert.deepEqual(readdirSync(directory), [executionId], "the receipt is made before systemd-run");
      return answer();
    }
  });
  for (const [label, detached, answer] of [
    ["a refused systemd-run", true, () => ({ status: 1 })],
    ["a systemd-run that could not start", true, () => ({ error: new Error("spawnSync systemd-run ENOENT"), status: null })],
    ["a finite execution that ended", false, () => ({ status: 0 })]
  ]) {
    start(detached, answer);
    assert.deepEqual(await readdir(directory), [], `${label} leaves no receipt`);
  }
  assert.throws(() => start(true, () => { throw new Error("spawn failed"); }), /spawn failed/u);
  assert.deepEqual(await readdir(directory), [], "a start that threw leaves no receipt");
  assert.equal(start(true, () => ({ status: 0 })).status, 0);
  assert.deepEqual(await readdir(directory), [executionId], "a started detached execution keeps its receipt");
  // The start makes receipts and runs systemd-run only through it.
  const source = await readFile(new URL("../../packages/vibe64-execution/src/host/managedExecution.js", import.meta.url), "utf8");
  assert.equal(source.match(/receipts\.create\(/gu)?.length, 1);
  assert.equal(source.match(/"systemd-run"/gu)?.length, 1);
  assert.ok(source.indexOf("receipts.create(") > source.indexOf("function startManagedExecutionUnit("));
});

// A server that stops gives all its running executions one helper call: every unit's stop is queued at once and
// they share one bound, so the stop's time is one unit's, however many run (pass, 10 Dec 2026: one helper process
// each, 130-250 ms apiece before its SIGTERM, and every editor restart overran its 850 ms).
test("execution Stop of several units queues their stops at once and force-kills the unresponsive ones together at one bound", () => {
  let clock = 0;
  const commands = [];
  const released = [];
  const signalled = new Set();
  const killed = new Set();
  // a ends 40 ms after its SIGTERM, b and d ignore it, c had already ended.
  const endsAfter = { "a.service": 40, "b.service": Infinity, "c.service": -1, "d.service": Infinity };
  let stoppedAt = null;
  const executions = ["a", "b", "c", "d"].map((name) => ({ executionId: name, unitName: `${name}.service` }));
  const results = stopManagedExecutions(executions, {}, {
    termTimeoutMs: 300,
    run: (command, args) => {
      commands.push({ at: clock, line: args.join(" ") });
      const units = args.filter((arg) => arg.endsWith(".service"));
      if (args[0] === "stop" && args[1] === "--no-block") {
        stoppedAt = clock;
        for (const unit of units) signalled.add(unit);
      }
      if (args[0] === "kill") for (const unit of units) killed.add(unit);
      return { status: 0, stdout: "" };
    },
    readState: ({ unitName }) => ({
      unitName,
      scopeEmpty: endsAfter[unitName] < 0 || killed.has(unitName) ||
        (signalled.has(unitName) && clock - stoppedAt >= endsAfter[unitName])
    }),
    removeRuntime: ({ executionId }) => released.push(executionId),
    now: () => clock,
    wait: (milliseconds) => { clock += milliseconds; }
  });
  assert.deepEqual(commands.map(({ line }) => line), [
    "stop --no-block a.service b.service d.service",
    "kill --kill-who=all --signal=SIGKILL b.service d.service",
    "stop a.service b.service d.service",
    "reset-failed a.service b.service c.service d.service"
  ], "one call each for every unit: the stops are queued together and the unresponsive ones killed together");
  const killAt = commands.find(({ line }) => line.startsWith("kill"))?.at;
  assert.ok(killAt >= 300 && killAt < 350, `both unresponsive units were killed at the one bound (${killAt} ms)`);
  assert.deepEqual(results.map(({ executionId, ok, scopeEmpty, stopped }) => ({ executionId, ok, scopeEmpty, stopped })), [
    { executionId: "a", ok: true, scopeEmpty: true, stopped: true },
    { executionId: "b", ok: true, scopeEmpty: true, stopped: true },
    { executionId: "c", ok: true, scopeEmpty: true, stopped: false },
    { executionId: "d", ok: true, scopeEmpty: true, stopped: true }
  ]);
  assert.deepEqual(released.sort(), ["a", "b", "c", "d"], "each emptied scope's runtime receipt is released");
});

test("a stop of several executions names a bounded list of the workspace's own, each once", async () => {
  const owner = { username: daemonUser("test") };
  const [first, second] = ["e", "f"].map(executionIdOf);
  assert.deepEqual(managedExecutionStopTargets([first, second.toUpperCase(), first], owner), [
    { executionId: first, unitName: `vibe64-exec-test-${first.replaceAll("-", "")}.service` },
    { executionId: second, unitName: `vibe64-exec-test-${second.replaceAll("-", "")}.service` }
  ]);
  for (const invalid of [undefined, "all", [], [first, "../etc"], Array.from({ length: 257 }, (_, index) =>
    `${index.toString(16).padStart(8, "0")}-0000-4000-8000-${"0".repeat(12)}`)]) {
    assert.throws(() => managedExecutionStopTargets(invalid, owner), /managed execution/u, JSON.stringify(invalid)?.slice(0, 40));
  }
  assert.match(await helperSource(),
    /action === "stop-many"[^}]{0,200}stopManagedExecutions\(\s*managedExecutionStopTargets\(payload\.executionIds, owner\), owner,\s*\{\s*termTimeoutMs: managedExecutionStopTimeoutMs\(payload\.termTimeoutMs\)/u,
    "the managed execution operation stops the payload's executions in one call, with the caller's bound");
  // 16 Dec 2026, on a workspace: a reconcile asked one helper process per ended execution, and 150 of them held an editor's
  // start 74 s. It inspects them all in one call, each answered as inspect answers one.
  assert.match(await helperSource(),
    /action === "inspect-many"[^}]{0,200}managedExecutionInspections\(\s*managedExecutionStopTargets\(payload\.executionIds, owner\), owner/u,
    "the managed execution operation inspects the payload's executions in one call");
});

test("execution Stop of an ended unit only releases its receipt and failed record", () => {
  const ended = unresponsiveUnit({ initiallyEmpty: true });
  const result = stopManagedExecution("unit.service", "execution", {}, { termTimeoutMs: 3000, ...ended.options });
  assert.equal(result.scopeEmpty, true);
  assert.equal(result.stopped, false);
  assert.deepEqual(ended.commands.map(({ args }) => args.join(" ")), ["reset-failed unit.service"]);
  assert.deepEqual(ended.released, [0]);
});

// A systemctl that could not answer (no bus, no binary, a refused call) says
// nothing about the unit. Its empty output once read as an empty scope and a
// collected unit, so Stop skipped its kill, released the receipt and reported
// the execution stopped while it ran. A unit systemd does not know is a real
// answer, and that one is empty.
test("execution state and Stop never count a systemctl that could not answer as an ended, empty unit", () => {
  const unanswered = [
    { error: Object.assign(new Error("spawnSync systemctl ENOENT"), { code: "ENOENT" }), status: null, stdout: "" },
    { status: 1, stdout: "", stderr: "Failed to connect to bus: No such file or directory" },
    { status: 0, stdout: "" }
  ];
  const inspect = (answer) => managedExecutionState(oomUnit, "execution", {}, {
    query: () => answer,
    readResult: () => ({})
  });
  for (const answer of unanswered) {
    const state = inspect(answer);
    assert.equal(state.scopeEmpty, null, `an unanswered query is no empty scope: ${JSON.stringify(answer.stderr || answer.status)}`);
    assert.equal(state.loadState, "unknown", "an unanswered query is no collected unit");
    assert.equal(state.activeState, "unknown");
  }
  const collected = inspect({ status: 0, stdout: "LoadState=not-found\nActiveState=inactive\nControlGroup=\n" });
  assert.deepEqual([collected.scopeEmpty, collected.loadState], [true, "not-found"], "a unit systemd does not know has ended");

  let clock = 0;
  const commands = [];
  const released = [];
  const result = stopManagedExecution(oomUnit, "execution", {}, {
    termTimeoutMs: 3000,
    run: (command, args) => {
      commands.push(args.join(" "));
      return { status: 1, stdout: "" };
    },
    readState: () => inspect({ status: 1, stdout: "", stderr: "Failed to connect to bus" }),
    removeRuntime: () => released.push(clock),
    now: () => clock,
    wait: (milliseconds) => { clock += milliseconds; }
  });
  assert.equal(result.ok, false, "an unproven stop fails");
  assert.notEqual(result.scopeEmpty, true);
  assert.ok(clock >= 3000, `it kept asking until its deadline (${clock} ms)`);
  assert.deepEqual(commands, [
    `stop --no-block ${oomUnit}`,
    `kill --kill-who=all --signal=SIGKILL ${oomUnit}`,
    `stop ${oomUnit}`
  ], "the kill still runs, and the failed record is kept");
  assert.deepEqual(released, [], "the receipt stays until the scope is proven empty");
});

test("execution Stop bounds are whole milliseconds up to the helper's limit", () => {
  assert.equal(managedExecutionStopTimeoutMs(undefined), 15_000);
  assert.equal(managedExecutionStopTimeoutMs(3000), 3000);
  assert.equal(managedExecutionStopTimeoutMs(30_000), 15_000);
  assert.equal(managedExecutionStopTimeoutMs(0), 0);
  for (const invalid of [-1, 1.5, "3000", Number.NaN]) {
    assert.throws(() => managedExecutionStopTimeoutMs(invalid), /invalid managed execution stop timeout/u);
  }
});

test("an inspection reports that the runner stopped its child because the controller went away", () => {
  const state = (receipt) => managedExecutionState(oomUnit, "execution", {}, {
    query: () => ({ status: 0, stdout: "LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainCode=1\nExecMainStatus=1\n" }),
    readResult: () => ({ executionId: "execution", execMainCode: "killed", execMainStatus: "SIGTERM", signal: "SIGTERM", ...receipt })
  });
  assert.equal(state({ controllerLeaseClosed: true }).controllerLeaseClosed, true);
  assert.equal(state({}).controllerLeaseClosed, false);
  assert.equal(state({ controllerLeaseClosed: "yes" }).controllerLeaseClosed, false);
});

// An execution's runner is its process space's init (PrivatePIDs=), which no signal ends: a command that ends by a
// signal leaves its runner to end with 128 + the signal's number, so systemd's record of its main process says
// "exited 143" where the command was killed by SIGTERM. The runner's receipt says how the command itself ended.
test("an inspection reports how the command ended from its runner's receipt, and systemd's record without one", () => {
  const inspect = (systemd, receipt) => managedExecutionState(oomUnit, "execution", {}, {
    query: () => ({ status: 0, stdout: `LoadState=loaded\nActiveState=inactive\n${systemd}` }),
    readResult: () => receipt
  });
  const ended = (state) => [state.execMainCode, state.execMainStatus, state.signal, state.result];
  assert.deepEqual(ended(inspect("Result=success\nExecMainCode=1\nExecMainStatus=143\n", {
    executionId: "execution", execMainCode: "killed", execMainStatus: "SIGTERM", result: "signal", signal: "SIGTERM"
  })), ["killed", "SIGTERM", "SIGTERM", "success"], "a stopped command's own end, and its unit's clean result");
  assert.deepEqual(ended(inspect("Result=exit-code\nExecMainCode=1\nExecMainStatus=3\n", {
    executionId: "execution", execMainCode: "exited", execMainStatus: "3", result: "exit-code", signal: ""
  })), ["exited", "3", "", "exit-code"]);
  // A runner that ended before its receipt (an out-of-memory kill of the whole unit) leaves systemd's record.
  assert.deepEqual(ended(inspect("Result=oom-kill\nExecMainCode=2\nExecMainStatus=9\n", {})),
    ["2", "9", "", "oom-kill"]);
  // While the command runs, it has no receipt and systemd says its main process has not ended.
  assert.deepEqual(ended(inspect("Result=success\nExecMainCode=0\nExecMainStatus=0\n", {})), ["0", "0", "", "success"]);
});

test("a new execution never waits for another member of its work slice to stop", async () => {
  // Production: a cancelled OpenCode service ignored SIGTERM for its 30 s
  // TimeoutStopSec, and `systemctl start` on the already active work slice held
  // every new execution, including a GitHub access check, behind that stop.
  const source = await helperSource();
  const configure = source.slice(source.indexOf("function configureManagedExecutionWorkSlice("),
    source.indexOf("function managedWorkflowIdentity("));
  const check = configure.indexOf('["is-active", "--quiet", sliceName]');
  const start = configure.indexOf('["start", sliceName]');
  assert.ok(check > 0 && start > check, "the slice is started only after proving it inactive");
  assert.match(configure.slice(check, start), /status !== 0/u);
});

test("the host's helper settings name the command PATH and the staging area; without them only the system folders", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-settings-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, "exec-helper.env");
  const uid = process.getuid();
  const systemPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

  assert.deepEqual(helperSettings(file, uid), {}, "a host without settings names nothing");
  assert.equal(helperCommandPath({}), systemPath);
  assert.throws(() => stagingAreaRoot({}), /no staging area/u);
  await writeFile(file, "PATH=/packs/git/bin:/usr/bin\nVIBE64_STAGING_AREA_ROOT=/srv/staging\n", { mode: 0o600 });
  const settings = helperSettings(file, uid);
  assert.equal(helperCommandPath(settings), "/packs/git/bin:/usr/bin");
  assert.equal(stagingAreaRoot(settings), "/srv/staging");
  assert.equal(helperChildEnv({}, { home: "/home/member", username: "member" }, daemonUser("test"), "vibe64-command").PATH,
    helperCommandPath(), "a command whose caller names no PATH starts with the host's");
  assert.throws(() => helperCommandPath({ PATH: "packs/bin:/usr/bin" }), /not absolute/u);
  for (const area of ["", "/", "srv/staging", "/srv/../staging"]) {
    assert.throws(() => stagingAreaRoot({ VIBE64_STAGING_AREA_ROOT: area }), /no staging area/u, area);
  }
  assert.throws(() => helperSettings(file, uid + 1), /not its owner's regular file|only root can change/u);
});

test("execution helper gives staging services the host's command PATH", async () => {
  const source = await helperSource();

  assert.match(source, /Environment=PATH=\$\{systemdUnitSafeValue\(servicePath\)\}/u);
  assert.equal(source.match(/servicePath: helperCommandPath\(\)/gu)?.length, 2, "release and managed services");
  assert.equal(source.match(/runtimePackRoot: helperRuntimePackRoot\(\),/gu)?.length, 2,
    "release and managed services name the runtime pack folder the host's settings name");
  assert.match(source, /`ExecStart=\$\{NO_NEW_PRIVILEGES_COMMAND\.join\(" "\)\} \$\{systemdUnitSafeValue\(startScript\)\}`/u);
  assert.match(source, /StartLimitIntervalSec=60/u);
  assert.match(source, /StartLimitBurst=5/u);
  assert.match(source, /runRootCommandAllowFailure\("systemctl", \[\s*"reset-failed",\s*unitName/u);
});

// A unit's PATH comes from the host's helper settings, and its first folder holds the runtime packs' tool wrappers
// (policy-bin's npm), which find their pack by VIBE64_RUNTIME_PACK_ROOT; a service has no editor environment to take it
// from. On a host whose packs are not in the wrappers' default folder, a Staging app's npm start failed with status 127.
test("release and managed service units name the runtime pack folder beside their PATH when the host names one, and none otherwise", () => {
  const packs = "/srv/apps/editor/runtime-packs";
  const servicePath = `${packs}/policy-bin:${packs}/node26/bin:/usr/bin`;
  const staging = (runtimePackRoot) => stagingUnitFile({
    environmentFile: "/area/handover/r1/environment", helperPath: "/helper/vibe64-exec-helper", loopbackPort: 4100,
    owner: { username: daemonUser("test") }, requiredUnits: [], runtimePackRoot, servicePath,
    startScript: "/area/handover/r1/start.sh", unitName: "vibe64-staging-test-shop-0123456789ab.service",
    user: { stagingAccount: { appRoot: "/area/app", databaseRoot: "/area/database" }, username: `${STAGING_ACCOUNT_USERNAME_PREFIX}0123456789ab` },
    workingDirectory: "/area/app/releases/r1/workspace"
  }).split("\n");
  const managed = (runtimePackRoot) => managedServiceUnit({ owner: { home: "/home/daemon", username: "daemon" }, runtimePackRoot,
    servicePath, startScript: "/home/daemon/services/db/start", unitName: "vibe64-acme-db.service",
    workingDirectory: "/home/daemon/services/db" }).split("\n");
  for (const [kind, lines] of [["staging", staging(packs)], ["managed", managed(packs)]]) {
    const named = lines.indexOf(`Environment=VIBE64_RUNTIME_PACK_ROOT=${packs}`);
    assert.notEqual(named, -1, `the ${kind} unit names the runtime pack folder`);
    assert.equal(lines[named - 1], `Environment=PATH=${servicePath}`, `${kind}: beside its PATH`);
  }
  for (const [kind, lines] of [["staging", staging("")], ["managed", managed("")]]) {
    assert.equal(lines.some((line) => line.startsWith("Environment=VIBE64_RUNTIME_PACK_ROOT=")), false, kind);
    assert.ok(lines.includes(`Environment=PATH=${servicePath}`), kind);
  }
});

test("execution helper gives daemon-owned services the shared primary group, and staging services their application's", async () => {
  const source = await helperSource();

  assert.match(source, /function serviceAccountUnitLines\(owner = \{\}, \{ serviceFolder = "", settings = \{\} \} = \{\}\)/u);
  assert.equal(source.match(/\.\.\.serviceAccountUnitLines\(owner, \{ serviceFolder, settings \}\)/gu)?.length, 1, "managed services");
  const release = source.slice(source.indexOf("function stagingUnitFile("), source.indexOf("function managedServiceUnit("));
  assert.match(release, /\.\.\.accountUnitLines\(user, \{ sandboxAllowances \}\),/u);
  assert.match(source, /`Group=\$\{VIBE64_GROUP\}`/u);
  assert.match(source, /"SupplementaryGroups=nix-users"/u);
  assert.match(source, /"UMask=0007"/u);
  assert.doesNotMatch(source, /`Group=\$\{systemdUnitSafeValue\(owner\.username\)\}`/u);
});

test("execution helper reports bounded staging service diagnostics", async () => {
  const source = await helperSource();

  assert.match(source, /action === "inspect"/u);
  assert.match(source, /function inspectStagingUnit/u);
  assert.match(source, /ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,NRestarts/u);
  assert.match(source, /runRootAllowFailure = runRootCommandAllowFailure\n\} = \{\}\) \{\n {2}const state = runRoot\("systemctl"/u);
  assert.match(source, /runRootAllowFailure\("journalctl", \[\n {4}"--unit"/u);
  // 80 lines unless the reader names how many, never more than 5000, from a start time journalctl reads as a
  // single --since argument (no option can hide in it).
  assert.match(source, /const STAGING_JOURNAL_DEFAULT_LINES = 80;/u);
  assert.match(source, /const STAGING_JOURNAL_MAX_LINES = 5000;/u);
  assert.match(source, /const STAGING_JOURNAL_SINCE_PATTERN = \/\^\[0-9A-Za-z\]/u);
  assert.match(source, /`--lines=\$\{lines\}`,\n {4}\.\.\.\(since \? \[`--since=\$\{since\}`\] : \[\]\)/u);
});

test("execution helper gives staging services explicit managed-service dependencies", async () => {
  const source = await helperSource();

  assert.match(source, /assertValidManagedServiceUnitName\(requiredUnit, owner\)/u);
  assert.match(source, /`After=\$\{\["network-online\.target", \.\.\.dependencies\]\.join\(" "\)\}`/u);
  assert.match(source, /`Requires=\$\{dependencies\.join\(" "\)\}`/u);
});

test("execution helper manages provider-neutral simple and forking services", async () => {
  const source = await helperSource();

  assert.match(source, /"managed-service"/u);
  assert.match(source, /function handleManagedServiceOperation/u);
  assert.match(source, /function assertValidManagedServiceProcessModel/u);
  assert.match(source, /function installSystemdUnit/u);
  assert.match(source, /const workspace = workspaceFromDaemonUsername\(username\)/u);
  assert.match(source, /processModel !== "forking" && processModel !== "simple"/u);
  assert.match(source, /normalizedProcessModel === "forking" \? \[`PIDFile=/u);
  assert.match(source, /Restart=on-failure/u);
  assert.match(source, /function ensureManagedServiceProcessOwnership/u);
  assert.match(source, /processUid !== owner\.uid/u);
  assert.match(source, /processBelongsToSystemdUnit\(pid, unitName\)/u);
  assert.match(source, /runRootCommandAllowFailure\("systemctl", \[\s*"stop",\s*unitName/u);
  assert.doesNotMatch(source, /function handleMariaDb|function handlePostgres|function handleRedis/u);
});

// A managed service runs only while its owner has a use for it: install-start
// starts it without a boot target, a staging service that Requires= it starts
// it at boot, and Stop leaves it stopped and disabled with its data in place;
// Restart restarts it with the staging services that require it.
function managedServiceHost({ active = "active", enabled = "enabled", requiredBy = "", dependents = {}, loadState = "loaded",
  restartStatus = 0, restartError = "" } = {}) {
  const commands = [];
  return {
    commands,
    query: (command, args) => {
      commands.push(args.join(" "));
      if (args[0] === "show") return { status: 0, stdout: `${args[2] === "--property=LoadState" ? loadState : requiredBy}\n` };
      if (args[0] === "restart") return { status: restartStatus, stdout: "", stderr: restartError };
      if (args[0] === "is-active") {
        const state = args[1] === "db.service" ? active : dependents[args[1]] ?? "";
        return { status: state === "active" ? 0 : 3, stdout: `${state}\n` };
      }
      if (args[0] === "is-enabled") return { status: enabled === "enabled" ? 0 : 1, stdout: `${enabled}\n` };
      return { status: 0, stdout: "" };
    }
  };
}

test("managed service Stop stops and disables an unused service without touching its data", () => {
  const host = managedServiceHost({ requiredBy: "vibe64-staging-a.service", dependents: { "vibe64-staging-a.service": "inactive" } });
  assert.deepEqual(stopManagedServiceUnit("db.service", host), { ok: true, requiredBy: [], state: "stopped" });
  assert.deepEqual(host.commands, [
    "show db.service --property=RequiredBy --value",
    "is-active vibe64-staging-a.service",
    "is-active db.service",
    "stop db.service",
    "is-enabled db.service",
    "disable db.service"
  ]);
});

test("managed service Stop of a stopped, disabled service changes nothing", () => {
  const host = managedServiceHost({ active: "inactive", enabled: "static" });
  assert.deepEqual(stopManagedServiceUnit("db.service", host), { ok: true, requiredBy: [], state: "inactive" });
  assert.deepEqual(host.commands, [
    "show db.service --property=RequiredBy --value",
    "is-active db.service",
    "is-enabled db.service"
  ]);
});

test("managed service Stop refuses while a running or unreadable unit requires the service", () => {
  for (const state of ["active", "activating", "deactivating", ""]) {
    const host = managedServiceHost({ requiredBy: "vibe64-staging-a.service vibe64-staging-b.service",
      dependents: { "vibe64-staging-a.service": "failed", "vibe64-staging-b.service": state } });
    assert.deepEqual(stopManagedServiceUnit("db.service", host),
      { ok: true, requiredBy: ["vibe64-staging-b.service"], state: "required" }, state);
    assert.equal(host.commands.some((command) => /^(stop|disable) /u.test(command)), false,
      "systemd would stop the release with the service it requires");
  }
});

test("managed service Restart restarts the unit with the running units that require it, and keeps its data", () => {
  const host = managedServiceHost({ requiredBy: "vibe64-staging-a.service vibe64-staging-b.service",
    dependents: { "vibe64-staging-a.service": "active", "vibe64-staging-b.service": "inactive" } });
  assert.deepEqual(restartManagedServiceUnit("db.service", host),
    { ok: true, restarted: ["vibe64-staging-a.service"], state: "restarted" });
  assert.deepEqual(host.commands, [
    "show db.service --property=LoadState --value",
    "show db.service --property=RequiredBy --value",
    "is-active vibe64-staging-a.service",
    "is-active vibe64-staging-b.service",
    "restart db.service"
  ]);
});

test("managed service Restart of a unit never installed runs nothing", () => {
  const host = managedServiceHost({ loadState: "not-found" });
  assert.deepEqual(restartManagedServiceUnit("db.service", host), { ok: true, restarted: [], state: "absent" });
  assert.deepEqual(host.commands, ["show db.service --property=LoadState --value"]);
});

// A managed service runs as the daemon from a start script in the workspace's own folders, which the daemon's
// executions can change and whose process they can end into a restart, so it never gains privileges either.
test("a managed service never gains privileges", () => {
  const unit = managedServiceUnit({ owner: { home: "/home/daemon", username: "daemon" }, processModel: "forking",
    pidFile: "/home/daemon/services/db/pid", servicePath: "/usr/bin", startScript: "/home/daemon/services/db/start",
    unitName: "vibe64-acme-db.service", workingDirectory: "/home/daemon/services/db" });
  assert.deepEqual(unit.split("\n").filter((line) => line.startsWith("ExecStart=")),
    ["ExecStart=/usr/bin/setpriv --no-new-privs -- /home/daemon/services/db/start"]);
  assert.ok(unit.split("\n").includes("PIDFile=/home/daemon/services/db/pid"), "setpriv execs the script, which forks as before");
});

test("managed service Restart reports systemd's refusal", () => {
  const host = managedServiceHost({ restartStatus: 1, restartError: "Job for db.service failed." });
  assert.throws(() => restartManagedServiceUnit("db.service", host), /Job for db\.service failed\./u);
});

// A failed read of the unit's state answered "absent" with nothing done, so the owner's restart of a hung service
// reported success.
test("managed service Restart refuses when systemd's state of the unit cannot be read", () => {
  const host = managedServiceHost();
  const query = host.query;
  host.query = (command, args) => {
    if (args[0] !== "show" || args[2] !== "--property=LoadState") return query(command, args);
    host.commands.push(args.join(" "));
    return { status: 1, stdout: "", stderr: "Failed to connect to bus: No such file or directory" };
  };
  assert.throws(() => restartManagedServiceUnit("db.service", host),
    /could not read whether db\.service is installed: Failed to connect to bus/u);
  assert.deepEqual(host.commands, ["show db.service --property=LoadState --value"]);
});

// systemd expands % specifiers in every one of these settings, and splits ReadWritePaths=, Environment= and an
// unquoted ExecStart= at whitespace: a Workdir such as `100%done` or a path with a space reached it as another path.
test("a unit value systemd would read as another (a % specifier, or whitespace it splits at) is refused", () => {
  const staging = (workingDirectory) => stagingUnitFile({
    environmentFile: "/area/handover/r1/environment", helperPath: "/helper/vibe64-exec-helper", loopbackPort: 4100,
    owner: { username: daemonUser("test") }, requiredUnits: [], servicePath: "/usr/bin",
    startScript: "/area/handover/r1/start.sh", unitName: "vibe64-staging-test-shop-0123456789ab.service",
    user: { stagingAccount: { appRoot: "/area/app", databaseRoot: "/area/database" }, username: `${STAGING_ACCOUNT_USERNAME_PREFIX}0123456789ab` },
    workingDirectory
  });
  const managed = (startScript) => managedServiceUnit({ owner: { home: "/home/daemon", username: "daemon" },
    servicePath: "/usr/bin", startScript, unitName: "vibe64-acme-db.service", workingDirectory: "/home/daemon/services/db" });
  assert.match(staging("/area/app/releases/r1/workspace/site"), /^WorkingDirectory=\/area\/app\/releases\/r1\/workspace\/site$/mu);
  for (const workingDirectory of ["/area/app/releases/r1/workspace/100%done", "/area/app/releases/r1/workspace/my site"]) {
    assert.throws(() => staging(workingDirectory), /systemd unit value .*whitespace or %/u, workingDirectory);
  }
  assert.throws(() => managed("/home/daemon/services/db/start here"), /systemd unit value .*whitespace or %/u);
});

test("managed services have no boot target; install-start does not enable them", async () => {
  const source = await helperSource();
  const managed = source.slice(source.indexOf("function managedServiceUnit("), source.indexOf("function systemdUnitSafeValue("));
  assert.doesNotMatch(managed, /\[Install\]|WantedBy=/u);
  const operation = source.slice(source.indexOf("function handleManagedServiceOperation("),
    source.indexOf("function ensureManagedServiceProcessOwnership("));
  assert.match(operation, /action === "stop"/u);
  assert.match(operation, /enable: false/u);
  const release = source.slice(source.indexOf("function stagingUnitFile("), source.indexOf("function managedServiceUnit("));
  assert.match(release, /WantedBy=multi-user\.target/u, "staging services still start at boot and pull in their databases");
});

test("execution helper rejects payloads that did not pass gateway normalization", async () => {
  const source = await helperSource();

  assert.match(source, /const EXEC_HELPER_PAYLOAD_SCHEMA = "vibe64\.exec-helper\.payload"/u);
  assert.match(source, /function assertNormalizedPayload/u);
  assert.match(source, /Vibe64 exec helper rejected a non-normalized execution payload/u);
});

test("execution helper lets account and GitHub API commands run from the target user home", async () => {
  const source = await helperSource();

  assert.match(source, /operation === "account-auth-terminal" \|\|\s+operation === "account-status" \|\|\s+operation === "github-api-command"/u);
  assert.match(source, /return resolveAllowedUserHomePath\(normalized, targetUser\)/u);
});

test("execution helper admits catalogue project state only for the daemon's own generic commands", async () => {
  const source = await helperSource();

  assert.match(source, /operation === "vibe64-command" &&\s+targetUser\.username === ownerUsername/u);
  assert.match(source, /const ownerProjectStateRoot = path\.join\(\s+targetUser\.home,\s+"\.local",\s+"state",\s+"vibe64",\s+"projects"/u);
  assert.match(source, /const stateRoot = canonicalPath\(ownerProjectStateRoot\)/u);
});

test("execution helper runs platform health checks from the workspace temp root", async () => {
  const source = await helperSource();

  assert.match(source, /operation === "health-status"/u);
  assert.match(source, /return workspaceTempRoot\(ownerUsername\)/u);
});

test("execution helper limits assistant services outside projects to their exact private workspaces", async () => {
  const source = await helperSource();

  assert.match(source, /"codex-app-server"/u);
  assert.match(source, /"opencode-app-server"/u);
  assert.match(source, /operation === "codex-app-server"/u);
  assert.match(source, /operation === "opencode-app-server"/u);
  assert.match(source, /const runtimeRoots = \[agentProviderRuntimeRoot\(ownerUsername, settings\)\]/u);
  assert.match(source, /runtimeRoots\.push\(path\.join\("\/run\/user", String\(targetUid\), "vibe64", "agent-providers"\)\)/u);
  assert.match(source, /for \(const runtimeRootPath of runtimeRoots\)/u);
  assert.match(source, /providerRoot === "codex-app-server"/u);
  assert.match(source, /providerRoot === "opencode"/u);
  assert.match(source, /\^codex-app-server-\[a-f0-9\]\{12\}\$/u);
  assert.match(source, /operation === "codex-app-server" && parts\.length === 1/u);
  assert.match(source, /parts\.length === 2/u);
  assert.match(source, /parts\[1\] === "workspace"/u);
});

test("execution helper uses runuser instead of direct initgroups setuid flow", async () => {
  const source = await helperSource();

  assert.match(source, /spawnSync\("\/usr\/bin\/setpriv", \[\n {4}"--no-new-privs", "--", "\/usr\/sbin\/runuser",/u);
  assert.doesNotMatch(source, /process\.initgroups/u);
  assert.doesNotMatch(source, /process\.setuid/u);
  assert.doesNotMatch(source, /process\.setgid/u);
});

test("execution helper creates collaborative files instead of repairing them later", async () => {
  const source = await helperSource();

  assert.match(source, /assertInGroup = assertUserInGroup[\s\S]+assertInGroup\(targetUser\.username, VIBE64_GROUP\)/u);
  assert.match(source, /process\.umask\(0o007\)/u);
  assert.doesNotMatch(source, /repair-managed-project-permissions/u);
  assert.doesNotMatch(source, /handleManagedProjectPermissionRepair/u);
});

test("execution helper centrally assigns the shared workspace TMPDIR, a session's commands the session's own, and an application its own", async () => {
  const source = await helperSource();

  assert.match(source, /const MANAGED_ROOT = "\/var\/lib\/vibe64"/u);
  assert.match(source, /helperChildEnv\(payload\.env \|\| \{\}, targetUser, owner\.username, operation\)/u);
  assert.match(source, /helperChildEnv\(payload\.env \|\| \{\}, targetUser, owner\.username, commandOperation\)/u);
  assert.match(source, /env\.TMPDIR = targetUser\.stagingAccount\s+\? path\.join\(path\.dirname\(targetUser\.home\), "tmp"\)\s+: sessionTempDirectory\(input\.TMPDIR, targetUser, ownerUsername\) \|\| workspaceTempRoot\(ownerUsername\)/u);
  assert.equal(
    source.match(/Environment=TMPDIR=\$\{systemdUnitSafeValue\(workspaceTempRoot\(owner\.username\)\)\}/gu)?.length,
    1,
    "managed services; a staging service has its own, in its area"
  );
  assert.doesNotMatch(source, /actorTemp|FLOCK_PATH|mkdtemp/u);
});

test("execution helper preserves only OpenCode private environment roots", async () => {
  const source = await helperSource();

  assert.match(source, /operation === "opencode-app-server"/u);
  assert.match(source, /const providerRoot = path\.join\(agentProviderRuntimeRoot\(ownerUsername, settings\), "opencode"\);/u);
  assert.match(source, /path\.join\(managedExecutionRuntimeBase\(\{ username: ownerUsername \}\), "vibe64", "agent-providers"\)/u);
  for (const name of [
    "HOME",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME"
  ]) {
    assert.match(source, new RegExp(`"${name}"`, "u"));
  }
  assert.match(source, /!path\.isAbsolute\(requested\) \|\| relativePathParts\(providerRoot, requested\)\.length === 0/u);
  assert.match(source, /rejected OpenCode \$\{name\} outside its provider runtime/u);
});

test("managed executions can traverse their private workspace runtime directory", async () => {
  const source = await helperSource();

  assert.match(source, /openWorkspaceExecutionReceipts\(owner, \{ create: true, gid: groupId \}\)/u);
  assert.match(source, /function managedExecutionRuntimeBase\(owner = \{\}\)/u);
  assert.match(source, /ensureWorkspaceRuntimeBase\(runtimeBase, \{ gid, uid: owner\.uid \}\)/u);
  assert.match(source, /fchmodSync\(descriptor, 0o2750\)/u);
});

// The workspace's receipt directory sits in its daemon's runtime directory,
// which the daemon can rearrange. Whatever link it plants there, root neither
// follows it nor writes to, re-modes or re-owns the link's target.
test("execution receipts follow no planted link and never touch its target", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-receipts-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A group this process may give its own files, so a group change shows.
  const otherGroup = process.getgroups().find((gid) => gid !== process.getgid()) ?? process.getgid();
  const ids = { gid: otherGroup, legacyUid: process.getuid(), uid: process.getuid() };
  const targetUser = { gid: otherGroup, uid: process.getuid() };
  const [planted, fresh, later] = ["a", "b", "c"].map(executionIdOf);
  const command = (executionId) => ({ args: [], command: "/bin/true", cwd: "/", env: {}, executionId });
  const victim = path.join(root, "victim");
  await mkdir(victim, { mode: 0o755 });
  const before = await stat(victim);
  const untouched = async () => {
    const after = await stat(victim);
    assert.deepEqual([after.mode, after.uid, after.gid], [before.mode, before.uid, before.gid], "the link's target keeps its mode and owner");
    assert.deepEqual(await readdir(victim), [], "nothing is written through the link");
  };

  // A link in place of the receipt directory.
  await mkdir(path.join(root, "linked"));
  await symlink(victim, path.join(root, "linked", "executions"));
  assert.throws(() => openManagedExecutionReceipts(path.join(root, "linked", "executions"), { ...ids, create: true }));
  await untouched();

  // A link in place of one receipt.
  const directory = path.join(root, "executions");
  const receipts = openManagedExecutionReceipts(directory, { ...ids, create: true });
  t.after(() => receipts.close());
  await symlink(victim, path.join(directory, planted));
  assert.throws(() => receipts.create(planted, targetUser, command(planted)), { code: "EEXIST" });
  await untouched();
  receipts.remove(planted);
  await untouched();
  assert.deepEqual(await readdir(directory), [], "removing that receipt removes only the link");

  receipts.create(fresh, targetUser, command(fresh));
  const created = await stat(path.join(directory, fresh));
  const runnerCommand = path.join(directory, fresh, "command.json");
  assert.deepEqual([created.mode & 0o777, created.gid], [0o700, otherGroup]);
  assert.deepEqual([(await stat(runnerCommand)).mode & 0o777, (await stat(runnerCommand)).gid], [0o600, otherGroup]);
  assert.equal(JSON.parse(await readFile(runnerCommand, "utf8")).executionId, fresh);
  assert.deepEqual([(await stat(directory)).mode & 0o777, (await stat(directory)).gid], [0o750, otherGroup]);

  // The path is replaced by a link after root opened the directory.
  await rename(directory, path.join(root, "moved"));
  await symlink(victim, directory);
  receipts.create(later, targetUser, command(later));
  await untouched();
  assert.ok(existsSync(path.join(root, "moved", later, "command.json")), "root keeps working in the directory it opened");

  // A directory someone else owns is refused.
  assert.throws(() => openManagedExecutionReceipts(path.join(root, "moved"), { ...ids, legacyUid: 0, uid: 0 }), /owned by another user/u);
});

test("runtime pack lists stay in step: the interactive order covers every pack", () => {
  // The helper's command PATH is the host's (its helper settings), so the host keeps that list in step.
  assert.deepEqual([...VIBE64_INTERACTIVE_RUNTIME_PACKS].sort(), Object.keys(RUNTIME_PACKS).sort());
});

test("a starting controller releases every receipt and failed unit record except those it owns or that still run", () => {
  const owner = { username: daemonUser("test") };
  const unit = (executionId) => `vibe64-exec-test-${executionId.replaceAll("-", "")}.service`;
  const [owned, running, failed, collected, orphanFailed] = ["a", "b", "c", "d", "e"].map(executionIdOf);
  const removed = [];
  const reset = [];
  let closed = 0;
  const options = (status = 0) => ({
    listUnits: () => ({ status, stdout: [
      `${unit(owned)} loaded failed failed Vibe64 job execution`,
      `${unit(running)} loaded active running Vibe64 job execution`,
      `${unit(failed)} loaded failed failed Vibe64 job execution`,
      `${unit(orphanFailed)} loaded failed failed Vibe64 job execution`
    ].join("\n") }),
    openReceipts: () => ({
      close: () => { closed += 1; },
      entries: () => [owned, running, failed, collected, "not-an-execution", owned.toUpperCase()],
      remove: (executionId) => removed.push(executionId)
    }),
    resetFailed: (unitNames) => reset.push(...unitNames)
  });
  assert.throws(() => releaseEndedManagedExecutions(owner, [owned], options(1)), /could not list/u);
  assert.deepEqual([removed, reset], [[], []], "an unproven unit inventory releases nothing");
  assert.throws(() => releaseEndedManagedExecutions(owner, "all", options()), /bounded list/u);

  assert.deepEqual(releaseEndedManagedExecutions(owner, [owned], options()), { ok: true, released: 2, reset: 2 });
  assert.deepEqual(removed, [failed, collected], "the owned receipt and the running unit's are kept");
  assert.equal(closed, 1, "the receipt directory is opened once and closed");
  assert.deepEqual(reset, [unit(failed), unit(orphanFailed)], "the owned failed unit keeps its record");
});

// Root reads these files from directories the daemon or an execution's target
// user can rearrange. Whatever they plant there, root reads only their own
// regular file, never waits on it, never echoes it and never removes anything
// outside that directory.
const SECRET = "root:$y$j9T$secret-hash-0123456789:19000:0:99999:7:::\n";
const DEAD_PID = "2147483646";
const echoesNothing = (error) => !String(error?.message).includes("secret-hash") && !String(error?.message).includes("root:");

async function plantedRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-reads-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const victim = path.join(root, "victim");
  await mkdir(victim);
  await writeFile(path.join(victim, "secret"), SECRET);
  return { root, victim };
}

// A read that waits on a FIFO would stall this whole test process, so those run
// in a child process stopped after a bound.
function helperInChild(module, expression, input) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const helper = await import(${JSON.stringify(new URL(module, HELPER_SOURCE_URL).href)});
    const input = JSON.parse(process.argv[1]);
    try { process.stdout.write(JSON.stringify({ value: await (${expression}) ?? null })); }
    catch (error) { process.stdout.write(JSON.stringify({ error: String(error?.message || error) })); }
  `, JSON.stringify(input)], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.signal, null, "the read returned instead of waiting on the FIFO");
  return JSON.parse(child.stdout);
}

// A normalized payload of exactly `bytes` bytes, its size made up by input.
function payloadOfSize(bytes, operation = "managed-execution") {
  const envelope = JSON.stringify({ operation, schema: "vibe64.exec-helper.payload", schemaVersion: 1, inputBase64: "" });
  return envelope.replace("\"inputBase64\":\"\"", `"inputBase64":"${"A".repeat(bytes - envelope.length)}"`);
}

test("the daemon can neither make nor enable a person: only root's add-person makes one", () => {
  const helperPath = new URL(HELPER_SOURCE_URL).pathname;
  for (const operation of ["create-system-user", "enable-system-user"]) {
    const payload = JSON.stringify({ operation, password: "initial password", schema: "vibe64.exec-helper.payload",
      schemaVersion: 1, username: "sam" });
    const sent = spawnSync(process.execPath, [helperPath, "execute"], {
      encoding: "utf8", env: { ...process.env, SUDO_USER: daemonUser("test") }, input: payload, timeout: 15_000
    });
    assert.equal(sent.status, 2, operation);
    assert.match(sent.stderr, /^Vibe64 exec helper rejected an unknown operation\.$/mu, operation);
  }
  const usage = spawnSync(process.execPath, [helperPath, "add-person", "test"], { encoding: "utf8", timeout: 15_000 });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^Usage: vibe64-exec-helper add-person <workspace> <username>$/mu);
});

test("a payload on standard input is read up to the helper's payload limit and no further", () => {
  const helperPath = new URL(HELPER_SOURCE_URL).pathname;
  const send = (bytes) => spawnSync(process.execPath, [helperPath, "execute"], {
    encoding: "utf8", input: payloadOfSize(bytes, "no-such-operation"), timeout: 15_000
  });
  const largest = send(INPUT_LIMIT_BYTES);
  assert.equal(largest.status, 2);
  assert.match(largest.stderr, /rejected an unknown operation/u, "the largest payload is read whole and parsed");
  const larger = send(INPUT_LIMIT_BYTES + 1);
  assert.equal(larger.status, 2);
  assert.match(larger.stderr, /payload is too large/u);
});

test("a payload file is read only as the daemon's regular file in its workspace payload directory", async (t) => {
  const { root, victim } = await plantedRoot(t);
  const owner = { uid: process.getuid(), username: daemonUser("test") };
  const consume = (file, as = owner) => consumeManagedExecutionRequestPayload(file, as, { managedRoot: root });
  const directory = path.join(root, "test", "tmp", "managed-execution-payloads");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const payload = { operation: "managed-execution", schema: "vibe64.exec-helper.payload", schemaVersion: 1 };

  await writeFile(path.join(directory, "a.json"), JSON.stringify(payload));
  assert.deepEqual(consume(path.join(directory, "a.json")), payload);
  assert.equal(existsSync(path.join(directory, "a.json")), false, "the payload is consumed");

  for (const elsewhere of [path.join(victim, "secret"), path.join(directory, "..", "..", "..", "victim", "secret"),
    `${directory}/./b.json`, `${directory}/.hidden`]) {
    assert.throws(() => consume(elsewhere), (error) => echoesNothing(error) && /unsafe managed execution payload path/u.test(error.message));
  }
  await writeFile(path.join(directory, "not-json.json"), SECRET);
  assert.throws(() => consume(path.join(directory, "not-json.json")), echoesNothing);
  await symlink(path.join(victim, "secret"), path.join(directory, "linked.json"));
  assert.throws(() => consume(path.join(directory, "linked.json")), echoesNothing);
  await writeFile(path.join(directory, "largest.json"), payloadOfSize(INPUT_LIMIT_BYTES));
  assert.equal(consume(path.join(directory, "largest.json")).operation, "managed-execution");
  await writeFile(path.join(directory, "large.json"), payloadOfSize(INPUT_LIMIT_BYTES + 1));
  assert.throws(() => consume(path.join(directory, "large.json")), /too large/u);
  await writeFile(path.join(directory, "other.json"), JSON.stringify(payload));
  assert.throws(() => consume(path.join(directory, "other.json"), { ...owner, uid: owner.uid + 1 }));
  assert.equal(existsSync(path.join(directory, "other.json")), true, "another user's file is left in place");
  execFileSync("mkfifo", [path.join(directory, "fifo.json")]);
  assert.ok(helperInChild("helperPayload.js", "helper.consumeManagedExecutionRequestPayload(input.file, input.owner, { managedRoot: input.root })",
    { file: path.join(directory, "fifo.json"), owner, root }).error);

  // A link in place of the payload directory: the target's file of that name
  // is neither read nor removed.
  await writeFile(path.join(victim, "payload.json"), JSON.stringify(payload));
  await rename(directory, `${directory}.real`);
  await symlink(victim, directory);
  assert.throws(() => consume(path.join(directory, "payload.json")));
  assert.equal(await readFile(path.join(victim, "payload.json"), "utf8"), JSON.stringify(payload));
  assert.equal(await readFile(path.join(victim, "secret"), "utf8"), SECRET);
});

test("the helper reads no payload file outside its workspace payload directory", async (t) => {
  const { root, victim } = await plantedRoot(t);
  const fifo = path.join(root, "fifo");
  execFileSync("mkfifo", [fifo]);
  const helperPath = new URL(HELPER_SOURCE_URL).pathname;
  const run = (...args) => spawnSync(process.execPath, [helperPath, "execute", ...args], {
    encoding: "utf8", env: { ...process.env, SUDO_USER: os.userInfo().username }, timeout: 5000
  });
  for (const args of [[path.join(victim, "secret")], [fifo], [path.join(victim, "secret"), "extra"]]) {
    const result = run(...args);
    assert.equal(result.signal, null, `the helper returned for ${args.join(" ")}`);
    assert.equal(result.status, 2);
    assert.ok(echoesNothing({ message: result.stderr }), result.stderr);
  }
  assert.equal(await readFile(path.join(victim, "secret"), "utf8"), SECRET);
});

// Where the daemon keeps its people's memberships, as written on every workspace since release 20 (1 Dec 2026): the
// editor's private state, which no session, agent or Preview can reach (a hosting layer's membership store writes there). The
// folder below the state root that every session writes (`users`, before release 20) holds no membership: release 22
// read it there and refused every person on every workspace once the move left it empty.
const MEMBERSHIP_PLACE = [".local", "state", "vibe64", "editor-private", "users"];

test("a user's Vibe64 membership is read only as the daemon's regular file", async (t) => {
  const { root, victim } = await plantedRoot(t);
  const home = path.join(root, "home");
  const users = path.join(home, ...MEMBERSHIP_PLACE);
  await mkdir(users, { recursive: true });
  const owner = { home, uid: process.getuid(), username: daemonUser("test") };
  const active = (username) => JSON.stringify({ status: "active", username });
  // The helper reads it there, inside the private state every unit hides (editorPrivateState.js owns both).
  assert.deepEqual(MEMBERSHIP_DIRECTORY, MEMBERSHIP_PLACE);
  assert.ok(path.join(home, ...MEMBERSHIP_DIRECTORY).startsWith(`${editorPrivateStateRoot(owner)}${path.sep}`));
  // A membership in the old place, which any session could write as the daemon, enables no one.
  const retired = path.join(home, ".local", "state", "vibe64", "users");
  await mkdir(retired);
  await writeFile(path.join(retired, "hank.json"), active("hank"));
  assert.throws(() => assertEnabledForVibe64(owner, "hank"), /not enabled/u);
  await writeFile(path.join(users, "alice.json"), active("alice"));
  await writeFile(path.join(users, "bob.json"), JSON.stringify({ status: "disabled", username: "bob" }));
  await writeFile(path.join(users, "erin.json"), SECRET);
  await symlink(path.join(victim, "secret"), path.join(users, "carol.json"));

  assert.doesNotThrow(() => assertEnabledForVibe64(owner, "alice"));
  for (const username of ["bob", "carol", "erin", "frank"]) {
    assert.throws(() => assertEnabledForVibe64(owner, username), (error) => echoesNothing(error) && /not enabled/u.test(error.message));
  }
  assert.throws(() => assertEnabledForVibe64({ ...owner, uid: owner.uid + 1 }, "alice"), /not enabled/u);
  execFileSync("mkfifo", [path.join(users, "gina.json")]);
  assert.match(helperInChild("hostAccounts.js", "helper.assertEnabledForVibe64(input.owner, 'gina')", { owner }).error, /not enabled/u);

  // A link in place of the membership directory.
  await writeFile(path.join(victim, "dave.json"), active("dave"));
  await rename(users, `${users}.real`);
  await symlink(victim, users);
  assert.throws(() => assertEnabledForVibe64(owner, "dave"), /not enabled/u);
});

test("a managed service PID file is read and removed only through its own directory", async (t) => {
  const { root, victim } = await plantedRoot(t);
  const workspaceRoot = path.join(root, "test");
  const run = path.join(workspaceRoot, "services", "db", "run");
  await mkdir(run, { recursive: true });
  const owner = { uid: process.getuid(), username: daemonUser("test") };
  const ensure = (pidFile) => ensureManagedServiceProcessOwnership({ owner, pidFile, unitName: "vibe64-test-db.service", workspaceRoot });

  await writeFile(path.join(run, "db.pid"), `${DEAD_PID}\n`);
  ensure(path.join(run, "db.pid"));
  assert.equal(existsSync(path.join(run, "db.pid")), false, "a stale PID file is removed");
  assert.doesNotThrow(() => ensure(path.join(workspaceRoot, "services", "other", "run", "db.pid")), "a missing directory has nothing to remove");

  await writeFile(path.join(victim, "db.pid"), `${DEAD_PID}\n`);
  await symlink(path.join(victim, "db.pid"), path.join(run, "db.pid"));
  assert.throws(() => ensure(path.join(run, "db.pid")));
  await rm(path.join(run, "db.pid"));
  execFileSync("mkfifo", [path.join(run, "db.pid")]);
  assert.ok(helperInChild("serviceOperations.js", "helper.ensureManagedServiceProcessOwnership(input)",
    { owner, pidFile: path.join(run, "db.pid"), unitName: "vibe64-test-db.service", workspaceRoot }).error);

  // A link in place of the PID file's directory after its path was checked.
  await rename(run, `${run}.real`);
  await symlink(victim, run);
  assert.throws(() => ensure(path.join(run, "db.pid")));
  assert.equal(await readFile(path.join(victim, "db.pid"), "utf8"), `${DEAD_PID}\n`, "the link target's PID file stays");
});

test("an execution's result is read only as its target user's regular file in its receipt", async (t) => {
  const { root, victim } = await plantedRoot(t);
  const directory = path.join(root, "executions");
  const ids = { gid: process.getgid(), legacyUid: process.getuid(), uid: process.getuid() };
  const receipts = openManagedExecutionReceipts(directory, { ...ids, create: true });
  t.after(() => receipts.close());
  const [written, linked, large, fifo] = ["a", "b", "c", "d"].map(executionIdOf);
  const result = (executionId) => ({ executionId, execMainStatus: "7", schema: "vibe64.managed-execution.result", schemaVersion: 1 });
  for (const executionId of [written, linked, large, fifo]) {
    receipts.create(executionId, { gid: ids.gid, uid: ids.uid }, { args: [], command: "/bin/true", cwd: "/", env: {}, executionId });
  }

  await writeFile(path.join(directory, written, "result.json"), JSON.stringify(result(written)));
  assert.deepEqual(receipts.result(written), result(written));
  await writeFile(path.join(victim, "result.json"), JSON.stringify(result(linked)));
  await symlink(path.join(victim, "result.json"), path.join(directory, linked, "result.json"));
  assert.deepEqual(receipts.result(linked), {}, "a link is not followed");
  await writeFile(path.join(directory, large, "result.json"), JSON.stringify({ ...result(large), padding: " ".repeat(256 * 1024) }));
  assert.deepEqual(receipts.result(large), {}, "an oversized result is not read");
  assert.deepEqual(receipts.result(executionIdOf("e")), {}, "a missing receipt has no result");
  execFileSync("mkfifo", [path.join(directory, fifo, "result.json")]);
  assert.deepEqual(helperInChild("executionReceipts.js", `(() => {
    const receipts = helper.openManagedExecutionReceipts(input.directory, input.ids);
    try { return receipts.result(input.fifo); } finally { receipts.close(); }
  })()`, { directory, fifo, ids }).value, {});
});

// Staging environment files keep systemd's EnvironmentFile= syntax, but the
// service's own user loads them, so root never reads one.
test("staging environment files are parsed with systemd's EnvironmentFile= rules", () => {
  const text = [
    "# comment", "; comment", "",
    'QUOTED="a\\"b\\\\c\\nd\\$e"',
    "SINGLE='lit $x \\\\n'",
    "  SPACED =  value with spaces  ",
    "ESCAPED=un\\ quoted",
    'JOINED="multi\\', 'line"',
    "EMPTY=",
    "1INVALID=x", "NOEQUALS", "LAST=end"
  ].join("\n");
  assert.deepEqual(parseEnvironmentFile(text), {
    EMPTY: "", ESCAPED: "un quoted", JOINED: "multiline", LAST: "end",
    QUOTED: 'a"b\\c\\nd$e', SINGLE: "lit $x \\\\n", SPACED: "value with spaces"
  });
});

test("a staging service unit loads its environment as its user, then becomes its start script", async (t) => {
  const unit = stagingUnitFile({
    environmentFile: "/handover/r1/environment", helperPath: "/helper/vibe64-exec-helper", loopbackPort: 4100,
    owner: { username: daemonUser("test") }, requiredUnits: [], servicePath: "/usr/bin:/bin", startScript: "/handover/r1/start.sh",
    unitName: "vibe64-staging-test-shop-0123456789ab.service",
    user: { stagingAccount: { appRoot: "/area/app", databaseRoot: "/area/database" }, username: `${STAGING_ACCOUNT_USERNAME_PREFIX}0123456789ab` },
    workingDirectory: "/area/app/releases/r1/workspace"
  });
  assert.doesNotMatch(unit, /^EnvironmentFile=/mu, "systemd does not read the environment file as root");
  assert.match(unit, /^ExecStart=\/usr\/bin\/setpriv --no-new-privs -- \/helper\/vibe64-exec-helper run-staging-unit "\/handover\/r1\/environment" "\/handover\/r1\/start\.sh"$/mu);

  const root = await mkdtemp(path.join(os.tmpdir(), "v64-staging-service-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const environmentFile = path.join(root, "environment");
  const startScript = path.join(root, "start.sh");
  await writeFile(environmentFile, 'RELEASE_TEST_KEY="from-file"\nPORT="4100"\n', { mode: 0o600 });
  await writeFile(startScript, '#!/bin/sh\nprintf "%s %s %s %s" "$$" "$RELEASE_TEST_KEY" "$PORT" "$KEPT"\n', { mode: 0o700 });
  // Its working directory is in the application's area, which must be mounted nosuid: /dev/shm is, and the
  // host's root file system is not.
  const start = async (cwd) => {
    const child = spawn(process.execPath, [new URL(HELPER_SOURCE_URL).pathname, "run-staging-unit", environmentFile, startScript], {
      cwd, env: { KEPT: "unit-environment", PATH: "/usr/bin:/bin", PORT: "1" }, stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    const status = await new Promise((resolve) => child.once("close", resolve));
    return { errors, output, pid: child.pid, status };
  };
  const started = await start("/dev/shm");
  assert.equal(started.status, 0, started.errors);
  assert.equal(started.output, `${started.pid} from-file 4100 unit-environment`, "the helper's process became the start script, with the file's values over the unit's");
  const refused = await start("/");
  assert.notEqual(refused.status, 0);
  assert.equal(refused.output, "", "the start script never runs");
  assert.match(refused.errors, /this host's staging area is not mounted nosuid at \//u);
});

// /tmp, a staging service's private one included, may be noexec (mobilynet's is), so its unit names its own temporary
// folder in its area, beside its home, where programs may start. Each start makes it afresh, as a private /tmp was.
test("a staging service starts with its own temporary folder made afresh, and a JVM told to use it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-staging-temporary-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const app = path.join(root, "area", "app");
  const temporaryFolder = path.join(app, "tmp");
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(path.join(app, "home"), { recursive: true });
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "kept"), "kept");
  const environmentFile = path.join(root, "environment");
  const startScript = path.join(root, "start.sh");
  await writeFile(environmentFile, "JAVA_TOOL_OPTIONS=-Xmx64m\n", { mode: 0o600 });
  await writeFile(startScript, '#!/bin/sh\nprintf "%s|%s" "$TMPDIR" "$JAVA_TOOL_OPTIONS"\n', { mode: 0o700 });
  const start = async (unitEnvironment) => {
    const child = spawn(process.execPath, [new URL(HELPER_SOURCE_URL).pathname, "run-staging-unit", environmentFile, startScript], {
      cwd: "/dev/shm", env: { HOME: path.join(app, "home"), PATH: "/usr/bin:/bin", ...unitEnvironment },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    const status = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(status, 0, errors);
    start.errors = errors;
    return output;
  };
  const jvm = `-Djava.io.tmpdir=${temporaryFolder} -Djna.tmpdir=${temporaryFolder} -Xmx64m`;

  // What the last start left goes, a link the application planted there included, never followed.
  await mkdir(path.join(temporaryFolder, "left"), { recursive: true });
  await writeFile(path.join(temporaryFolder, "left", "file"), "old");
  await symlink(elsewhere, path.join(temporaryFolder, "link"));
  assert.equal(await start({ TMPDIR: temporaryFolder }), `${temporaryFolder}|${jvm}`, "the Env file's own JVM options follow");
  assert.deepEqual(await readdir(temporaryFolder), []);
  assert.equal((await stat(temporaryFolder)).mode & 0o7777, 0o700);
  assert.deepEqual(await readdir(elsewhere), ["kept"]);

  // The folder itself replaced by a link: the link goes, never what it names.
  await rm(temporaryFolder, { recursive: true });
  await symlink(elsewhere, temporaryFolder);
  assert.equal(await start({ TMPDIR: temporaryFolder }), `${temporaryFolder}|${jvm}`);
  assert.equal((await lstat(temporaryFolder)).isDirectory(), true);
  assert.deepEqual(await readdir(elsewhere), ["kept"]);
  // And a missing one is made.
  await rm(temporaryFolder, { recursive: true });
  assert.equal(await start({ TMPDIR: temporaryFolder }), `${temporaryFolder}|${jvm}`);
  assert.deepEqual(await readdir(temporaryFolder), []);
  // What it cannot remove (a folder it made read-only) stays, said in its log, and it starts all the same.
  const locked = path.join(temporaryFolder, "locked");
  await mkdir(locked);
  await writeFile(path.join(locked, "file"), "old");
  await chmod(locked, 0o500);
  try {
    assert.equal(await start({ TMPDIR: temporaryFolder }), `${temporaryFolder}|${jvm}`);
    if (process.getuid() !== 0) {
      assert.match(start.errors, /Vibe64 left what remains in the staging service's temporary folder .*: EACCES/u);
    }
  } finally {
    await chmod(locked, 0o700);
  }

  // Only that folder: a unit installed before it, with its private /tmp, starts as it did, and no other folder a
  // unit's TMPDIR names is ever emptied.
  assert.equal(await start({ TMPDIR: "/tmp" }), "/tmp|-Xmx64m");
  for (const other of [elsewhere, path.join(root, "area", "tmp"), path.join(app, "home"), `${temporaryFolder}/`]) {
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, "kept-too"), "kept");
    assert.equal(await start({ TMPDIR: other }), `${other}|-Xmx64m`, other);
    assert.ok((await readdir(other)).includes("kept-too"), other);
  }
});


// Every unit of a multi-service release has its own folder below the application's app/tmp, and only its own start
// empties it: a web service's start wiped a sandbox service's socket folder, and the sandboxes keep their
// state and io sockets there too. app/tmp itself is made 0700 and never emptied by a unit's start.
test("a staging unit's start empties only its own temporary folder, never another unit's", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-staging-units-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const app = path.join(root, "area", "app");
  const shared = path.join(app, "tmp");
  const web = path.join(shared, "0a1b2c3d");
  const computers = path.join(shared, "4e5f6a7b");
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(path.join(app, "home"), { recursive: true });
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "kept"), "kept");
  const environmentFile = path.join(root, "environment");
  const startScript = path.join(root, "start.sh");
  await writeFile(environmentFile, "", { mode: 0o600 });
  await writeFile(startScript, '#!/bin/sh\nprintf "%s|%s" "$TMPDIR" "$JAVA_TOOL_OPTIONS"\n', { mode: 0o700 });
  const start = async (TMPDIR) => {
    const child = spawn(process.execPath, [new URL(HELPER_SOURCE_URL).pathname, "run-staging-unit", environmentFile, startScript], {
      cwd: "/dev/shm", env: { HOME: path.join(app, "home"), PATH: "/usr/bin:/bin", TMPDIR }, stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0, errors);
    return output;
  };

  // The first start makes app/tmp, 0700, and its own folder in it.
  assert.equal(await start(computers), `${computers}|-Djava.io.tmpdir=${computers} -Djna.tmpdir=${computers}`);
  assert.equal((await stat(shared)).mode & 0o7777, 0o700);
  assert.equal((await stat(computers)).mode & 0o7777, 0o700);
  await mkdir(path.join(computers, "mbd-42-abcdefgh", "io"), { recursive: true });
  await writeFile(path.join(computers, "mbd-42-abcdefgh", "io", "gateway.sock"), "live");
  await writeFile(path.join(shared, "a-shell-file"), "kept");

  // Another unit's start makes and empties only its own folder.
  await mkdir(web);
  await writeFile(path.join(web, "left"), "old");
  assert.equal(await start(web), `${web}|-Djava.io.tmpdir=${web} -Djna.tmpdir=${web}`);
  assert.deepEqual(await readdir(web), []);
  assert.deepEqual(await readdir(path.join(computers, "mbd-42-abcdefgh", "io")), ["gateway.sock"], "the computers unit's socket stays");
  assert.ok((await readdir(shared)).includes("a-shell-file"), "app/tmp itself is never emptied");

  // Its own start empties its own folder.
  assert.equal(await start(computers), `${computers}|-Djava.io.tmpdir=${computers} -Djna.tmpdir=${computers}`);
  assert.deepEqual(await readdir(computers), []);

  // app/tmp replaced by a link: the link goes, never what it names, and a real 0700 folder takes its place.
  await rm(shared, { recursive: true });
  await symlink(elsewhere, shared);
  assert.equal(await start(web), `${web}|-Djava.io.tmpdir=${web} -Djna.tmpdir=${web}`);
  assert.equal((await lstat(shared)).isDirectory(), true);
  assert.deepEqual(await readdir(elsewhere), ["kept"]);

  // A unit an earlier release installed, whose TMPDIR is app/tmp itself, still empties it, but never a unit's folder.
  await mkdir(computers, { recursive: true });
  await writeFile(path.join(computers, "live"), "live");
  await writeFile(path.join(shared, "stale"), "old");
  assert.equal(await start(shared), `${shared}|-Djava.io.tmpdir=${shared} -Djna.tmpdir=${shared}`);
  assert.deepEqual((await readdir(shared)).sort(), ["0a1b2c3d", "4e5f6a7b"]);
  assert.deepEqual(await readdir(computers), ["live"]);

  // A TMPDIR that is no unit's folder below app/tmp starts as it is, emptied by nobody.
  for (const other of [path.join(shared, "0A1B2C3D"), path.join(shared, "0a1b2c3"), path.join(computers, "deeper")]) {
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, "kept-too"), "kept");
    assert.equal(await start(other), `${other}|`, other);
    assert.ok((await readdir(other)).includes("kept-too"), other);
  }
});

// The daemon's private state (the editor's Production Env and the key that seals it) is hidden from every execution
// and managed service the helper starts for the daemon or a person: an agent, a terminal or a Preview runs as the
// daemon's own user, which file modes alone would let read it. An application's sandbox has no home at all.
test("the daemon's and a person's executions and managed services never see the daemon's private state", async () => {
  const owner = { home: "/home/daemon", username: "daemon" };
  const line = "InaccessiblePaths=-/home/daemon/.local/state/vibe64/editor-private";
  assert.equal(editorPrivateStateLine(owner), line);
  const unit = managedServiceUnit({ owner, servicePath: "/usr/bin", startScript: "/home/daemon/services/db/start",
    unitName: "vibe64-acme-db.service", workingDirectory: "/home/daemon/services/db" });
  assert.ok(unit.split("\n").includes(line), unit);
  assert.ok(editorPrivateStateLines(owner).includes(line));
  // Every execution's arguments: the next test.
  // Without the daemon's home there is nothing to hide, so nothing starts.
  assert.throws(() => editorPrivateStateLine({ username: "daemon" }), /daemon's home/u);
  assert.throws(() => managedServiceUnit({ owner: { username: "daemon" }, servicePath: "/usr/bin", startScript: "/s",
    unitName: "vibe64-acme-db.service", workingDirectory: "/w" }), /daemon's home/u);
});

// The daemon owns every folder from its home down to its private state, so a session, which runs as the daemon, could
// rename one of them, and the next unit's InaccessiblePaths= would hide a path where nothing is. Every unit pins each of
// those folders (a bind mount onto itself, which rename(2) and rmdir(2) refuse to move), so the private state stays
// where every unit hides it. tests/server/sessionEscapesHost.unit.test.js makes the attack on a real systemd.
test("every unit pins the folders above the daemon's private state, so no session can move it out of view", async () => {
  const owner = { home: "/home/daemon", username: "daemon" };
  const pins = [
    "BindPaths=-/home/daemon/.local",
    "BindPaths=-/home/daemon/.local/state",
    "BindPaths=-/home/daemon/.local/state/vibe64"
  ];
  const unit = managedServiceUnit({ owner, servicePath: "/usr/bin", startScript: "/home/daemon/services/db/start",
    unitName: "vibe64-acme-db.service", workingDirectory: "/home/daemon/services/db" }).split("\n");
  for (const pin of pins) assert.ok(unit.includes(pin), `${pin}\n${unit.join("\n")}`);
  assert.ok(unit.includes("InaccessiblePaths=-/home/daemon/.local/state/vibe64/editor-private"), unit.join("\n"));
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  // A job unit sees its publishing toolchains alone of it, read-only (editorPrivateStateUnitLines,
  // editorPrivateToolchains.unit.test.js).
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : editorPrivateStateUnitLines\(owner, \{ job: kind === "job" \}\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
});

// A unit hides and pins folders only while they are there, so root makes them, where they are missing, before it
// starts a unit: else a session could make the folder itself, keep it open, and read what the editor later writes in
// it. A link in the chain, or a chain below a parent the daemon could write, is refused.
test("root makes the folders a unit pins and hides, never through a link, below a parent only root changes", async (t) => {
  // The group the process holds: a sandboxed run (a Vibe64 session) is not in its login's own group, so chown to it fails.
  const uid = process.getuid();
  const gid = process.getgid();
  const top = await mkdtemp(path.join(os.tmpdir(), "vibe64-hidden-folders-"));
  t.after(() => rm(top, { force: true, recursive: true }));
  const home = path.join(top, "home");
  await mkdir(home, { mode: 0o700 });
  const options = { gid, modes: [0o700, 0o700, 0o2770], parentUid: uid, uid };
  ensureOwnedFolders(home, [".local", "state", "shared"], options);
  assert.equal((await stat(path.join(home, ".local", "state"))).mode & 0o7777, 0o700);
  assert.equal((await stat(path.join(home, ".local", "state", "shared"))).mode & 0o7777, 0o2770);
  // Again, with all of it there, nothing changes.
  ensureOwnedFolders(home, [".local", "state", "shared"], options);
  const linked = path.join(top, "linked");
  await mkdir(linked, { mode: 0o700 });
  await symlink(path.join(home, ".local"), path.join(linked, ".local"));
  // A link where a folder must be is refused: ELOOP, or ENOTDIR on kernels that answer a link opened with O_DIRECTORY
  // and O_NOFOLLOW that way.
  assert.throws(() => ensureOwnedFolders(linked, [".local", "state"], options), (error) => ["ELOOP", "ENOTDIR"].includes(error.code));
  await chmod(top, 0o777);
  try {
    assert.throws(() => ensureOwnedFolders(home, [".local"], options), /only root can change/u);
  } finally {
    await chmod(top, 0o700);
  }
});

// Root makes a folder 0700 and only then gives it its owner and mode: a run cut off in between left root's 0700 folder,
// which every later run kept as it was (or, owned by root, refused as not the daemon's).
test("a folder an interrupted run made and never handed over is handed over by the next run", async (t) => {
  const uid = process.getuid();
  const gid = process.getgid();
  const top = await mkdtemp(path.join(os.tmpdir(), "vibe64-unfinished-folders-"));
  t.after(() => rm(top, { force: true, recursive: true }));
  const home = path.join(top, "home");
  await mkdir(path.join(home, ".local", "state", "shared"), { mode: 0o700, recursive: true });
  await chmod(path.join(home, ".local", "state", "shared"), 0o700);
  ensureOwnedFolders(home, [".local", "state", "shared"], { gid, modes: [0o700, 0o700, 0o2770], parentUid: uid, uid });
  assert.equal((await stat(path.join(home, ".local", "state", "shared"))).mode & 0o7777, 0o2770);
});

// 23 Dec 2026 review: any folder of root's at mode 0700 was handed over, whatever it held, so one with contents moved
// onto the path (the daemon can rename entries in the folders it owns) would have been given to the daemon. Root hands
// over a folder before it makes anything in it, so an interrupted run's is empty: one that holds something is handed
// over only below a folder only root can change. Here the folder above is writable by others, as the daemon's own
// folder is to the daemon.
test("a folder of root's that already holds something is never handed over below a folder another can change", async (t) => {
  const uid = process.getuid();
  const gid = process.getgid();
  const top = await mkdtemp(path.join(os.tmpdir(), "vibe64-held-folders-"));
  t.after(() => rm(top, { force: true, recursive: true }));
  const home = path.join(top, "home");
  const state = path.join(home, ".local", "state");
  const shared = path.join(state, "shared");
  await mkdir(shared, { mode: 0o700, recursive: true });
  await chmod(shared, 0o700);
  await writeFile(path.join(shared, "private.key"), "secret", { mode: 0o600 });
  await chmod(state, 0o777);
  const held = openHandedOverDirectory(shared, { gid, mode: 0o2770, uid });
  closeSync(held.descriptor);
  assert.equal(held.handedOver, false);
  ensureOwnedFolders(home, [".local", "state", "shared"], { gid, modes: [0o700, 0o700, 0o2770], parentUid: uid, uid });
  assert.equal((await stat(shared)).mode & 0o7777, 0o700);
  // Below a folder only root can change, it can only be root's own unfinished folder, and is handed over.
  await chmod(state, 0o700);
  const unfinished = openHandedOverDirectory(shared, { gid, mode: 0o2770, uid });
  closeSync(unfinished.descriptor);
  assert.equal(unfinished.handedOver, true);
  assert.equal((await stat(shared)).mode & 0o7777, 0o2770);
});

// Root reads a PTY's request from the workspace's payload folder, which the daemon owns, so every session (the daemon
// too) must never reach it: every unit hides it, and pins the workspace's tmp above it, which the daemon could rename.
// tests/server/sessionEscapesHost.unit.test.js makes the read and the swap on a real systemd.
test("every unit hides the editor's payload folder and pins the folder above it", async () => {
  const owner = { home: `/home/${daemonUser("acme")}`, username: daemonUser("acme") };
  const unit = managedServiceUnit({ owner, servicePath: "/usr/bin", startScript: `${owner.home}/services/db/start`,
    unitName: "vibe64-acme-db.service", workingDirectory: `${owner.home}/services/db` }).split("\n");
  for (const line of [
    `BindPaths=-${MANAGED_ROOT}/acme/tmp`,
    `InaccessiblePaths=-${MANAGED_ROOT}/acme/tmp/managed-execution-payloads`
  ]) assert.ok(unit.includes(line), `${line}\n${unit.join("\n")}`);
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : managedExecutionPayloadFolderLines\(owner\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
});

// Two more folders of the workspace hold what the editor alone may read, and both are the daemon's, as every session
// is: its own folder of the Staging area (each application's environment and start script, in its handover folder) and
// its services folder (each database server's administrator's password and data). Every unit for the daemon or a
// person hides the first and sees the second as an empty, read-only folder with only the folders the host's helper
// settings name bound back: those sessions use (a project's SQLite database), and in a managed service's unit, or an
// operation the editor runs for that service, that service's own. tests/server/sessionEscapesHost.unit.test.js makes
// the reads, the move and the rewrite on a real systemd.
test("no unit sees the workspace's Staging area, and of its services each sees only what the host's settings name for it", async () => {
  const owner = { home: `/home/${daemonUser("acme")}`, username: daemonUser("acme") };
  const services = path.join(MANAGED_ROOT, "acme", "services");
  const settings = { VIBE64_SESSION_SERVICE_FOLDERS: "sqlite", VIBE64_STAGING_AREA_ROOT: "/staging-area" };
  const unit = managedServiceUnit({ owner, serviceFolder: "postgresql", servicePath: "/usr/bin", settings,
    startScript: `${services}/postgresql/start`, unitName: "vibe64-managed-acme-postgresql.service",
    workingDirectory: `${services}/postgresql` }).split("\n");
  // A managed service's unit: its own folder alone, not even the folders sessions use.
  assert.deepEqual(unit.filter((line) => /^(TemporaryFileSystem|BindPaths|InaccessiblePaths)=.*(services|staging)/u.test(line)), [
    "InaccessiblePaths=-/staging-area/acme",
    `TemporaryFileSystem=${services}:ro`,
    `BindPaths=${services}/postgresql`
  ]);
  // An execution: the folders sessions use, and the one service folder the editor names for its own operation.
  assert.deepEqual(managedServicesLines(owner), [`TemporaryFileSystem=${services}:ro`]);
  assert.deepEqual(managedServicesLines(owner, { serviceFolder: "mariadb", sessionFolders: ["opencode", "sqlite"] }), [
    `TemporaryFileSystem=${services}:ro`,
    `BindPaths=${services}/opencode`,
    `BindPaths=${services}/sqlite`,
    `BindPaths=${services}/mariadb`
  ]);
  for (const name of ["..", ".", "a/b", "-x", "a b"]) {
    assert.throws(() => managedServicesLines(owner, { serviceFolder: name }), /managed service folder name/u, name);
  }
  // Public Vibe64 names its own OpenCode server's folder, which runs in an execution, and the host's settings name the
  // rest, each a plain name.
  assert.deepEqual(sessionServiceFolders({ VIBE64_SESSION_SERVICE_FOLDERS: " sqlite opencode sqlite " }), ["opencode", "sqlite"]);
  assert.deepEqual(sessionServiceFolders({}), ["opencode"]);
  assert.match(await readFile(new URL("../../packages/vibe64-terminals/src/server/openCodeHostPreparation.js", import.meta.url), "utf8"),
    /dbPath: path\.join\(serviceDataRoot, "opencode", "opencode\.db"\)/u);
  assert.deepEqual(managedServiceFolders({ VIBE64_MANAGED_SERVICE_FOLDERS: "mariadb postgresql" }), ["mariadb", "postgresql"]);
  assert.throws(() => managedServiceFolders({ VIBE64_MANAGED_SERVICE_FOLDERS: "mariadb ../x" }), /unsafe services folder/u);
  assert.throws(() => assertManagedServiceFolder({ uid: 1, username: daemonUser("acme") }, "mariadb", ["postgresql"]),
    /name it for no managed service/u);
  // A host without a Staging area has nothing of one to hide.
  assert.deepEqual(stagingWorkspaceAreaLines(owner, {}), []);
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : stagingWorkspaceAreaLines\(owner, settings\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : managedServicesLines\(owner, \{ serviceFolder, sessionFolders \}\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
});

// The host may name folders of the workspace's own folder that the editor alone writes (on one host, the execution
// controller's records of which session ran which execution, which decide whose journal a session's log reader reads):
// every unit for the daemon or a person, and every managed service's, has each hidden. tests/server/sessionEscapesHost
// .unit.test.js makes the read and the rewrite on a real systemd.
test("no unit sees the workspace's private folders the host's settings name", async () => {
  const owner = { home: `/home/${daemonUser("acme")}`, username: daemonUser("acme") };
  const settings = { VIBE64_PRIVATE_WORKSPACE_FOLDERS: "resource-state services", VIBE64_STAGING_AREA_ROOT: "/staging-area" };
  assert.deepEqual(privateWorkspaceFolderLines(owner, settings), [`InaccessiblePaths=-${MANAGED_ROOT}/acme/resource-state`]);
  assert.deepEqual(privateWorkspaceFolderLines(owner, {}), []);
  assert.throws(() => privateWorkspaceFolderLines(owner, { VIBE64_PRIVATE_WORKSPACE_FOLDERS: "../x" }), /unsafe/u);
  const services = path.join(MANAGED_ROOT, "acme", "services");
  const unit = managedServiceUnit({ owner, serviceFolder: "postgresql", servicePath: "/usr/bin", settings,
    startScript: `${services}/postgresql/start`, unitName: "vibe64-managed-acme-postgresql.service",
    workingDirectory: `${services}/postgresql` }).split("\n");
  assert.ok(unit.includes(`InaccessiblePaths=-${MANAGED_ROOT}/acme/resource-state`));
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : privateWorkspaceFolderLines\(owner, settings\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
});

// Each execution's receipt (its command and whole environment, until its runner takes it, and a service's private
// folder) is its own alone: every execution sees the receipts' folder with only its own receipt, since the editor's own
// jobs carry its credentials there. The values a person gives a session's secret questions (one folder per session in
// the sessions' secrets folder) are the workspace's, as its sessions are one another's: every execution sees them, and a
// managed service, which needs none, sees the sessions' secrets folder as an empty, read-only folder.
// tests/server/sessionEscapesHost.unit.test.js makes the reads on a real systemd.
test("every execution sees only its own receipt and every session's given values, and a managed service none", async () => {
  const owner = { home: `/home/${daemonUser("acme")}`, username: daemonUser("acme") };
  const services = path.join(MANAGED_ROOT, "acme", "services");
  const unit = managedServiceUnit({ owner, serviceFolder: "postgresql", servicePath: "/usr/bin",
    startScript: `${services}/postgresql/start`, unitName: "vibe64-managed-acme-postgresql.service",
    workingDirectory: `${services}/postgresql` }).split("\n");
  assert.ok(unit.includes(`TemporaryFileSystem=${MANAGED_ROOT}/acme/tmp/v64-session-secrets:ro`), unit.join("\n"));
  const values = path.join(MANAGED_ROOT, "acme", "tmp", "v64-session-secrets");
  const session = path.join(MANAGED_ROOT, "acme", "tmp", "v64s-0123456789ab");
  assert.equal(sessionSecretsFolder(session), path.join(values, "v64s-0123456789ab"));
  assert.deepEqual(sessionSecretsLines(owner), [`TemporaryFileSystem=${values}:ro`]);
  // The service's unit hides every session's values, a session's own included: no line of it binds one session's folder
  // back, since whoever sees one session's values sees them all.
  assert.deepEqual(unit.filter((line) => line.includes("v64-session-secrets")), [`TemporaryFileSystem=${values}:ro`],
    unit.join("\n"));
  for (const notASession of ["relative/v64s-0123456789ab", `${MANAGED_ROOT}/acme/tmp`, `${MANAGED_ROOT}/acme/tmp/v64s-x`]) {
    assert.throws(() => sessionSecretsFolder(notASession), /session's own temporary folder/u, notASession);
  }
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const executions = path.join(managedExecutionRuntimeBase(owner), "executions");
  const othersExecutions = path.join(managedExecutionRuntimeBase({ username: daemonUser("other") }), "executions");
  assert.deepEqual(executionReceiptLines(owner, `${executions}/${id}`),
    [`TemporaryFileSystem=${executions}:ro`, `BindPaths=${executions}/${id}`]);
  for (const notItsOwn of [`${othersExecutions}/${id}`, `${executions}/x`, executions]) {
    assert.throws(() => executionReceiptLines(owner, notItsOwn), /receipt|execution id/u, notItsOwn);
  }
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.doesNotMatch(args, /sessionSecretsLines/u);
  assert.match(args, /\.\.\.\(stagingAccount \? \[\] : executionReceiptLines\(owner, receiptRoot\)\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
});

// A session's processes see its own temporary folder as /tmp: what a program writes to /tmp itself is on disk, removed
// with the session, never in the host's shared /tmp. A staging account's unit, and one with no session folder (a
// person's, or a command whose TMPDIR names none), keep their own. tests/server/sessionEscapesHost.unit.test.js
// writes /tmp from two sessions on a real systemd.
test("a session's unit sees its own temporary folder as /tmp; a staging account's and a unit with no session folder keep theirs", async () => {
  const session = path.join(MANAGED_ROOT, "acme", "tmp", "v64s-0123456789ab");
  assert.deepEqual(sessionTempUnitLines(session), [`BindPaths=${session}:/tmp`]);
  assert.deepEqual(sessionTempUnitLines(""), []);
  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /\.\.\.sessionTempUnitLines\(sessionTemp\)\.map\(\(line\) => `--property=\$\{line\}`\),/u);
  assert.equal(args.match(/BindPaths=[^`"]*:\/tmp|sessionTempUnitLines/gu).length, 1);
  // The unit's folder is the one root checked as the command's TMPDIR (sessionTempDirectory), and a staging account's
  // is none.
  assert.match(source, /const sessionTemp = stagingAccount \? "" : sessionTempDirectory\(env\.TMPDIR, targetUser, owner\.username\);/u);
});

// A managed service's unit gets back the one folder all its paths lie in, directly below the services folder: never
// the services folder itself, nor a service whose paths name two folders.
test("a managed service's own folder is the one folder all its paths lie in", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-services-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const owner = { username: daemonUser("acme") };
  const at = (...parts) => path.join(root, ...parts);
  assert.equal(managedServiceFolder(owner, [at("postgresql"), at("postgresql", "start"), ""], root), "postgresql");
  assert.equal(managedServiceFolder(owner, [at("mariadb", "run"), at("mariadb", "start"), at("mariadb", "run", "pid")], root),
    "mariadb");
  for (const paths of [[root, at("postgresql", "start")], [at("postgresql"), at("mariadb", "start")], [], ["/elsewhere/start"]]) {
    assert.throws(() => managedServiceFolder(owner, paths, root), /one folder of its own/u, paths.join(" "));
  }
});
