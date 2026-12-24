import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createConversationProcessIdentity } from "@jskit-ai/assistant-core/server/conversation";
import { managedExecutionExitType } from "../../packages/vibe64-execution/src/host/managedExecution.js";
import { accountUnitLines } from "../../packages/vibe64-execution/src/host/systemdUnits.js";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { execHelperSource as helperSource } from "../fixtures/execHelperSource.js";

// An agent's command is a detached job, and a job is a task: nothing it starts outlives it. Its unit ends when its
// runner ends, so systemd stops whatever the command left running, however it left it (`&`, nohup, setsid, a double
// fork; screen -dm is setsid and a fork), where before the unit kept it until the session closed: a test suite the
// session's AI started "fully detached" outlived its command, the turn, Stop and editor restarts (25 Nov 2026). Work the
// agent's own tool keeps in its background mode is untouched, since that command is still running. Every other
// execution's unit runs while any of its processes does: what that means where an execution has a process space of
// its own, as each of the daemon's and a person's has, is below.

test("a detached job's unit ends with its runner; every other execution's runs while any of its processes does", async () => {
  assert.equal(managedExecutionExitType("job", "detached"), "main");
  for (const kind of ["assistant", "browser", "control", "preview", "service", "terminal"]) {
    assert.equal(managedExecutionExitType(kind, "detached"), "cgroup", kind);
  }
  // A finite capture's caller waits for its descendants, and an interactive terminal's for its own.
  assert.equal(managedExecutionExitType("job", "capture"), "cgroup");
  assert.equal(managedExecutionExitType("terminal", "pty"), "cgroup");

  const source = await helperSource();
  const args = source.slice(source.indexOf("const systemdArgs = ["), source.indexOf("const started = startManagedExecutionUnit("));
  assert.match(args, /"--property=KillMode=control-group",\n {4}`--property=ExitType=\$\{managedExecutionExitType\(kind, mode\)\}`,/u);
  assert.equal(args.match(/--property=ExitType/gu).length, 1);
});

// The same unit properties on this machine's own systemd, through the user's manager: no root, and skipped without one.
function userManagerSkipReason() {
  if (process.platform !== "linux") return "it needs systemd";
  const probe = spawnSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "true"], { encoding: "utf8", timeout: 15_000 });
  return probe.status === 0 ? false
    : "it needs a systemd user manager (systemd-run --user); no declared run is known to have one, so run this file on a machine that has one (npm test -- tests/server/vibe64ManagedJobContainment.integration.test.js)";
}

const LEFTOVERS = ["background", "nohup", "setsid", "double-fork"];

// The unit's command, a script beside its pids (systemd would expand a `$` given on its command line): it leaves a
// process running each way, then runs until the test releases it.
const COMMAND = [
  'dir="$1"',
  'sleep 300 & echo $! > "$dir/background"',
  'nohup sleep 300 > /dev/null 2>&1 & echo $! > "$dir/nohup"',
  "setsid sh -c 'echo $$ > \"$1/setsid\"; exec sleep 300' sh \"$dir\" &",
  "( sh -c 'echo $$ > \"$1/double-fork\"; exec sleep 300' sh \"$dir\" & )",
  'while [ ! -e "$dir/release" ]; do sleep 0.1; done'
].join("\n");

function processStart(pid) {
  try {
    const stat = linuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return stat && !processEnded(stat) ? stat.startTimeTicks : "";
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return "";
    throw error;
  }
}

async function until(check, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    await delay(50);
  }
}

/** Starts the command in a transient unit with the helper's lifetime properties for KIND, as MODE. */
async function startUnit(t, kind) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "v64-job-containment-"));
  const unit = `v64-job-containment-${randomUUID()}.service`;
  t.after(async () => {
    spawnSync("systemctl", ["--user", "stop", unit], { timeout: 30_000 });
    spawnSync("systemctl", ["--user", "reset-failed", unit], { timeout: 15_000 });
    await rm(dir, { force: true, recursive: true });
  });
  await writeFile(path.join(dir, "command.sh"), `${COMMAND}\n`);
  const started = spawnSync("systemd-run", [
    "--user", "--quiet", `--unit=${unit}`, "--service-type=exec", "--collect",
    "--property=KillMode=control-group",
    `--property=ExitType=${managedExecutionExitType(kind, "detached")}`,
    "--property=TimeoutStopSec=10s",
    "/bin/sh", path.join(dir, "command.sh"), dir
  ], { encoding: "utf8", timeout: 30_000 });
  assert.equal(started.status, 0, started.stderr);
  await until(() => LEFTOVERS.every((name) => existsSync(path.join(dir, name)) &&
    /^\d+$/u.test(readFileSync(path.join(dir, name), "utf8").trim())), "each leftover's pid");
  const pids = Object.fromEntries(LEFTOVERS.map((name) => {
    const pid = Number(readFileSync(path.join(dir, name), "utf8").trim());
    return [name, { pid, start: processStart(pid) }];
  }));
  const running = () => Object.entries(pids)
    .filter(([, entry]) => entry.start && processStart(entry.pid) === entry.start).map(([name]) => name);
  const active = () => spawnSync("systemctl", ["--user", "is-active", unit], { encoding: "utf8" }).stdout.trim();
  const mainPid = () => spawnSync("systemctl", ["--user", "show", "--property=MainPID", "--value", unit], { encoding: "utf8" }).stdout.trim();
  return { active, dir, mainPid, running };
}

test("an agent's command keeps its background work while it runs, and ends what it left running when it ends", {
  skip: userManagerSkipReason()
}, async (t) => {
  const job = await startUnit(t, "job");
  // While the command runs, everything it started runs.
  assert.deepEqual(job.running(), LEFTOVERS);
  assert.equal(job.active(), "active");

  await writeFile(path.join(job.dir, "release"), "");
  await until(() => job.running().length === 0, () => `the job's leftovers to stop (still running: ${job.running().join(", ")})`);
  await until(() => job.active() !== "active" && job.active() !== "deactivating", "the job's unit to end");
});

// Each execution of the daemon or a person runs in a process space of its own (PrivatePIDs=, accountUnitLines), where
// the helper's runner is the init. Every session runs as the daemon, so before, one session's commands, agents and
// Previews listed another's processes and signalled them. Here the real runner runs in units with the lines a person's
// execution gets and the helper's lifetime properties, on this machine's own systemd through the user's manager.
const HELPER = fileURLToPath(new URL("../../packages/vibe64-execution/src/host/execHelper.js", import.meta.url));
const PROCESS_SPACE = accountUnitLines({ username: "alice" }).filter((line) => line.startsWith("PrivatePIDs="));
// A detached execution's runner ends with 128 + the signal its command ended by, which the helper's unit counts clean
// for SIGHUP, SIGINT, SIGPIPE and SIGTERM (vibe64ExecutionHostSettings.unit.test.js pins the line).
const DETACHED_SUCCESS = "SuccessExitStatus=129 130 141 143";

function processSpaceSkipReason() {
  const manager = userManagerSkipReason();
  if (manager) return manager;
  const probe = spawnSync("systemd-run", ["--user", "--quiet", "--wait", "--pipe", "--collect", "--property=PrivatePIDs=yes",
    "/bin/cat", "/proc/1/comm"], { encoding: "utf8", timeout: 15_000 });
  return probe.status === 0 && probe.stdout.trim() === "cat" ? false
    : "it needs a systemd that gives a unit a process space of its own (PrivatePIDs=, systemd 257 on); no declared run is known to have one, so run this file on a machine that has one (npm test -- tests/server/vibe64ManagedJobContainment.integration.test.js)";
}

/** The pids a process has in each process space it is in, this host's first (/proc/<pid>/status's NSpid). */
function processSpaces(pid) {
  try {
    return readFileSync(`/proc/${pid}/status`, "utf8").match(/^NSpid:\s+(.*)$/mu)?.[1].split(/\s+/u).map(Number) || [];
  } catch {
    return [];
  }
}

/** The editor's resource controller's lease, which a detached execution's runner holds while its command runs. */
async function controllerLease(t) {
  const folder = await mkdtemp("/tmp/v64-ps-");
  const leaseName = path.join(folder, "resource-controller.sock");
  const held = new Set();
  const server = net.createServer((socket) => {
    held.add(socket);
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(leaseName, resolve);
  });
  t.after(async () => {
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(folder, { force: true, recursive: true });
  });
  return leaseName;
}

/**
 * Runs the helper's runner for SCRIPT in a transient unit, as the helper starts a KIND execution in MODE: a detached one
 * starts and is returned, an interactive one (pty) starts on its unit's terminal, which the returned `caller` holds as
 * the editor's systemd-run does, and a capture is waited for and answers its output and how long it took. ENV is added
 * to the command's.
 */
async function runner(t, { kind, mode, script, lease = "", env = {} }) {
  const receipt = await mkdtemp(path.join(os.tmpdir(), "v64-process-space-"));
  const unit = `v64-process-space-${randomUUID()}.service`;
  t.after(async () => {
    spawnSync("systemctl", ["--user", "stop", unit], { timeout: 30_000 });
    spawnSync("systemctl", ["--user", "reset-failed", unit], { timeout: 15_000 });
    await rm(receipt, { force: true, recursive: true });
  });
  await writeFile(path.join(receipt, "command.json"), `${JSON.stringify({
    schema: "vibe64.managed-execution.command", schemaVersion: 1, executionId: randomUUID(), command: "/bin/sh",
    args: ["-c", script], cwd: receipt, env: { PATH: process.env.PATH, ...env }, inputBase64: "", inputPresent: false,
    controllerLeaseName: lease, ...(mode === "pty" ? { terminal: true } : {})
  })}\n`);
  const args = ["--user", "--quiet", `--unit=${unit}`, "--service-type=exec", "--property=KillMode=control-group",
    `--property=ExitType=${managedExecutionExitType(kind, mode)}`, "--property=TimeoutStopSec=10s",
    ...PROCESS_SPACE.map((line) => `--property=${line}`),
    ...(mode === "detached" ? [`--property=${DETACHED_SUCCESS}`] : ["--wait", mode === "pty" ? "--pty" : "--pipe"]),
    process.execPath, HELPER, "run-managed", path.join(receipt, "command.json")];
  const result = () => JSON.parse(readFileSync(path.join(receipt, "result.json"), "utf8"));
  if (mode === "pty") {
    const caller = spawn("systemd-run", args, { stdio: "ignore" });
    t.after(() => caller.kill("SIGKILL"));
    return { caller, result, unit };
  }
  const startedAt = Date.now();
  const ran = spawnSync("systemd-run", args, { encoding: "utf8", timeout: 60_000 });
  if (mode === "detached") assert.equal(ran.status, 0, ran.stderr);
  return { elapsedMs: Date.now() - startedAt, result, status: ran.status, stderr: ran.stderr, stdout: ran.stdout, unit };
}

/** This host's pids of a unit's processes, from its control group, its main process (the runner) first. */
async function unitProcesses(unit, count) {
  const show = (property) => spawnSync("systemctl", ["--user", "show", `--property=${property}`, "--value", unit],
    { encoding: "utf8" }).stdout.trim();
  let listed = [];
  await until(() => {
    const group = show("ControlGroup");
    listed = group ? readFileSync(path.join("/sys/fs/cgroup", group, "cgroup.procs"), "utf8").split("\n").map(Number)
      .filter((pid) => pid > 0) : [];
    return listed.length >= count && listed.includes(Number(show("MainPID")));
  }, () => `${unit} to run ${count} processes (it runs ${listed.length})`);
  const main = Number(show("MainPID"));
  return [main, ...listed.filter((pid) => pid !== main)];
}

test("a command in its own process space neither sees nor signals another's, and the editor still reaches and stops each by pid", {
  skip: processSpaceSkipReason()
}, async (t) => {
  const lease = await controllerLease(t);
  const preview = await runner(t, { kind: "preview", mode: "detached", script: "exec sleep 300", lease });
  const [previewRunner, previewCommand] = await unitProcesses(preview.unit, 2);
  // Its runner is the init of a process space of its own.
  assert.deepEqual(processSpaces(previewRunner), [previewRunner, 1]);
  const starts = [processStart(previewRunner), processStart(previewCommand)];

  const look = await runner(t, { kind: "job", mode: "capture", script: [
    "for entry in /proc/[0-9]*; do echo \"process ${entry#/proc/} $(cat \"$entry/comm\" 2> /dev/null)\"; done",
    ...[previewRunner, previewCommand].map((pid) =>
      `[ -e /proc/${pid} ] && echo "listed ${pid}"; kill -0 ${pid} 2> /dev/null && echo "reached ${pid}"`),
    `kill -TERM ${previewCommand} ${previewRunner} 2> /dev/null && echo signalled`,
    "true"
  ].join("; ") });
  assert.equal(look.status, 0, look.stderr);
  const lines = look.stdout.split("\n");
  const seen = lines.filter((line) => line.startsWith("process ")).map((line) => line.split(" ").slice(1));
  assert.deepEqual({
    listedTheOtherCommand: seen.some(([, name]) => name === "sleep"),
    listedByPid: lines.filter((line) => line.startsWith("listed ")),
    reachedByPid: lines.filter((line) => line.startsWith("reached ")),
    signalled: lines.includes("signalled")
  }, { listedTheOtherCommand: false, listedByPid: [], reachedByPid: [], signalled: false }, look.stdout);
  // It lists its own processes alone: its runner, the init, and its shell.
  assert.deepEqual(seen.map(([pid, name]) => (pid === "1" ? "init" : name)), ["init", "sh"], look.stdout);
  assert.deepEqual([processStart(previewRunner), processStart(previewCommand)], starts, "the other command still runs");

  // The editor, outside every unit, reaches the command by this host's pid, and its SIGTERM stops it: the runner
  // records how the command ended and ends with it, and its unit counts the stop clean.
  process.kill(previewCommand, 0);
  process.kill(previewCommand, "SIGTERM");
  await until(() => !processStart(previewRunner) && !processStart(previewCommand), "the stopped command and its runner to end");
  assert.deepEqual([preview.result().execMainCode, preview.result().execMainStatus], ["killed", "SIGTERM"]);
  await until(() => !["active", "deactivating"].includes(spawnSync("systemctl", ["--user", "is-active", preview.unit],
    { encoding: "utf8" }).stdout.trim()), "the stopped unit to end");
  assert.notEqual(spawnSync("systemctl", ["--user", "is-failed", preview.unit], { encoding: "utf8" }).stdout.trim(), "failed");

  // SIGKILL to a runner, by this host's pid, ends everything in its process space.
  const killed = await runner(t, { kind: "preview", mode: "detached", script: "sleep 300 & exec sleep 300", lease });
  const processes = await unitProcesses(killed.unit, 3);
  process.kill(processes[0], "SIGKILL");
  await until(() => processes.every((pid) => !processStart(pid)), "every process of the killed runner's unit to end");
});

// In its own process space the kernel ends every process left there when its init, the runner, ends: what a Preview,
// the assistant or a browser leaves running ends with its first process, as an agent's command's always has.
test("what a detached execution leaves running ends when its first process ends", {
  skip: processSpaceSkipReason()
}, async (t) => {
  const lease = await controllerLease(t);
  const service = await runner(t, { kind: "service", mode: "detached", script: "sleep 300 & sleep 3", lease });
  const processes = await unitProcesses(service.unit, 3);
  assert.deepEqual(processSpaces(processes[0]), [processes[0], 1]);
  await until(() => processes.every((pid) => !processStart(pid)), () =>
    `what the service left to end with it (still running: ${processes.filter((pid) => processStart(pid)).join(", ")})`);
  assert.deepEqual([service.result().execMainCode, service.result().execMainStatus], ["exited", "0"]);
});

// A detached start answers its command's pid, this host's, the leader of a process group of its own, as a start without
// a provider answers its child; a Codex app-server's process identity records that leader and owns its group. A managed
// host's provider answers its unit's main process, the helper's runner, which in its own process space is the init, in
// a process group of systemd's outside the space: no app-server's ownership could be recorded with it, and Codex did not
// start on a workspace (12 Dec 2026). Each app-server's identity finds its own group alone, and its unit's stop ends it.
const CODEX_IDENTITY = Object.freeze({
  runtimeTokenEnvironmentName: "VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN",
  commandHashEnvironmentName: "VIBE64_CODEX_APP_SERVER_COMMAND_HASH",
  label: "Vibe64 Codex app-server",
  unavailableCode: "vibe64_codex_app_server_process_identity_unavailable"
});

test("a managed host's detached start answers its command, whose group alone a Codex app-server's identity owns", {
  skip: processSpaceSkipReason()
}, async (t) => {
  const lease = await controllerLease(t);
  const identity = createConversationProcessIdentity(CODEX_IDENTITY);
  const { runtimeTokenEnvironmentName: tokenName, commandHashEnvironmentName: hashName } = CODEX_IDENTITY;
  const mainPid = (unit) => Number(spawnSync("systemctl", ["--user", "show", "--property=MainPID", "--value", unit],
    { encoding: "utf8" }).stdout.trim());
  let unit = "";
  // As a managed host's provider does: the helper starts the execution's unit, and one inspection right after answers
  // the unit's main process, while its runner may still be starting.
  t.after(installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      ({ unit } = await runner(t, { kind: request.execution.kind, mode: "detached", script: "exec sleep 300", lease,
        env: { [tokenName]: context.env[tokenName], [hashName]: context.env[hashName] } }));
      return { execution: request.execution, ok: true, pid: mainPid(unit) };
    },
    stopExecution: async () => ({ ok: true })
  }));
  async function start() {
    const owner = { commandHash: randomBytes(6).toString("hex"), runtimeToken: randomUUID() };
    const started = await runVibe64Command({
      command: "/bin/sh", args: ["-c", "exec sleep 300"], mode: "detached", runtimes: [],
      execution: { kind: "assistant", ownerId: "codex-app-server" },
      baseEnv: { [tokenName]: owner.runtimeToken, [hashName]: owner.commandHash }
    });
    assert.equal(started.ok, true, started.output);
    const processIdentity = await identity.capture({ ...owner, pid: started.pid });
    const runnerPid = mainPid(unit);
    const stat = linuxProcessStat(readFileSync(`/proc/${started.pid}/stat`, "utf8"));
    assert.deepEqual([processSpaces(runnerPid).at(-1), stat.parentId, stat.groupId], [1, runnerPid, started.pid]);
    // An app-server answers on its socket, running its own program, before its identity is checked.
    await until(() => readFileSync(`/proc/${started.pid}/environ`, "utf8").includes(owner.runtimeToken), "the command's own program");
    return { pid: started.pid, processIdentity, processState: "running", unit };
  }
  const first = await start();
  const second = await start();
  assert.deepEqual(await identity.inspect(first), { processGroupIds: [first.pid], status: "exact" });
  assert.deepEqual(await identity.inspect(second), { processGroupIds: [second.pid], status: "exact" });

  // A managed host stops an app-server by its unit, which ends its group and no other.
  spawnSync("systemctl", ["--user", "stop", first.unit], { timeout: 30_000 });
  assert.deepEqual(await identity.inspect(first), { processGroupIds: [], status: "absent" });
  assert.deepEqual(await identity.inspect(second), { processGroupIds: [second.pid], status: "exact" });
});

// An interactive execution (a terminal, a Preview) runs on its unit's terminal, which the editor's `systemd-run --pty`
// holds: when the editor ends, so does that systemd-run, the terminal hangs up, and the kernel's SIGHUP ends the command
// as the editor's own terminals end. In its own process space the runner, the init, has no controlling terminal, so the
// hangup reached no one: a session's Preview outlived its editor's restart, untracked, neither seen nor stopped by the
// next editor, and still holding its dev machine (12 Dec 2026).
test("an interactive execution's command ends when its terminal hangs up, as when its editor ends", {
  skip: processSpaceSkipReason()
}, async (t) => {
  const preview = await runner(t, { kind: "preview", mode: "pty", script: "exec sleep 300" });
  const processes = await unitProcesses(preview.unit, 2);
  assert.deepEqual(processSpaces(processes[0]), [processes[0], 1]);

  preview.caller.kill("SIGKILL");
  await until(() => processes.every((pid) => !processStart(pid)), () =>
    `the hung-up terminal's command and runner to end (still running: ${processes.filter((pid) => processStart(pid)).join(", ")})`);
  assert.deepEqual([preview.result().execMainCode, preview.result().execMainStatus], ["killed", "SIGHUP"]);
  // The helper's start says a pty execution runs on its unit's terminal, as this test's receipt does.
  assert.match(await helperSource(), /\.\.\.\(mode === "pty" \? \{ terminal: true \} : \{\}\),/u);
});

// A finite command's caller waits for what the command left running, as it did while systemd kept the unit until its
// last process ended: the runner, the init, waits for them before it ends, and its status is the command's. An orphan
// that has ended waits for the init to reap it, which a Node runner never does for a process it did not start; it is
// no longer in the unit's process list, so it holds nothing.
test("a finite command in its own process space still returns after what it left running, and an ended orphan does not hold it", {
  skip: processSpaceSkipReason()
}, async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "v64-process-space-left-"));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const late = path.join(folder, "late");
  const capture = await runner(t, { kind: "job", mode: "capture", script:
    `( sleep 0.2 & ); ( sleep 2; echo late > '${late}' ) & echo "init $(tr '\\0' ' ' < /proc/1/cmdline)"; exit 3` });
  assert.equal(capture.status, 3, capture.stderr);
  assert.match(capture.stdout, /^init .* run-managed /mu);
  // What the command left running wrote its file after 2 s, so a return that came sooner would find none: the file is
  // the proof the caller waited for it, whatever the machine's speed.
  assert.equal(existsSync(late) ? readFileSync(late, "utf8").trim() : "", "late");
});
