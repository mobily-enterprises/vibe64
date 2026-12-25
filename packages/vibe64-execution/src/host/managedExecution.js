// Managed executions: starting one as a transient systemd unit, and the runner that runs its command inside
// that unit.

import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isAiPurpose } from "../shared/aiPurpose.js";
import { createConnection } from "node:net";
import { constants as osConstants } from "node:os";
import process from "node:process";

import {
  checkedStagingEnvironmentFile,
  ensureStagingWorkspaceArea,
  stagingSandboxAllowances,
  resolveStagingAccountCwd
} from "./stagingAccounts.js";
import {
  ALLOWED_COMMANDS,
  helperChildEnv,
  helperSettings,
  managedExecutionRuntimeBase,
  readEnvironmentFile,
  resolveAllowedCwd,
  sessionTempDirectory,
  usageRecordingNodeOptions
} from "./commandEnvironment.js";
import {
  MANAGED_EXECUTION_MEMORY_MAX_BYTES,
  MANAGED_EXECUTION_MEMORY_MIN_BYTES,
  MANAGED_EXECUTION_TASKS_MAX,
  MANAGED_EXECUTION_TASKS_MIN,
  MANAGED_EXECUTION_WORK_MEMORY_MAX_BYTES,
  MANAGED_EXECUTION_WORK_MEMORY_MIN_BYTES,
  managedExecutionId,
  managedExecutionInteger,
  managedExecutionKind,
  managedExecutionMode,
  managedExecutionSliceName,
  managedExecutionTargetUser,
  managedExecutionUnitName
} from "./executionIdentity.js";
import {
  executionReceiptLines,
  openStagingExecutionReceipts,
  openWorkspaceExecutionReceipts,
  writeManagedExecutionResult
} from "./executionReceipts.js";
import {
  managedExecutionInspections,
  managedExecutionStopTargets,
  managedExecutionStopTimeoutMs,
  managedRunnerCgroupMeasurements,
  managedRunnerCgroupPath,
  releaseEndedManagedExecutions,
  stopManagedExecution,
  stopManagedExecutions,
  writeManagedExecutionState
} from "./executionState.js";
import { ensureGroup, resolveOwnerUser, VIBE64_GROUP } from "./hostAccounts.js";
import { helperCommand } from "./hostSettings.js";
import {
  configureManagedExecutionWorkSlice,
  managedWorkflowIdentity,
  managedWorkflowOperation,
  managedWorkflowState
} from "./managedWorkflows.js";
import { editorPrivateStateUnitLines, ensureEditorPrivateState } from "./editorPrivateState.js";
import { ensureManagedExecutionPayloadFolder, managedExecutionPayloadFolderLines } from "./helperPayload.js";
import { ensureOwnerCredentialsFolder, ensureSessionSecretsFolders, ownerCredentialLines } from "./sessionSecrets.js";
import { checkedSessionView, sessionViewLines } from "./sessionView.js";
import {
  assertManagedServiceFolder,
  ensureManagedServicesFolder,
  hostHasStagingArea,
  managedServiceFolders,
  managedServicesLines,
  privateWorkspaceFolderLines,
  projectServiceFolders,
  sessionServiceFolders,
  stagingAreaRoot,
  stagingWorkspaceAreaLines
} from "./workspaceHiddenFolders.js";
import { linuxProcessStat, processEnded } from "../server/runtime/processEnded.js";
import { accountUnitLines, NO_NEW_PRIVILEGES_COMMAND } from "./systemdUnits.js";

const CONTROLLER_LEASE_NAME = "resource-controller.sock";
// A stopped service's process group gets SIGTERM, then SIGKILL after this grace,
// and its runner waits this much longer for the group to go before giving up.
const MANAGED_EXECUTION_STOP_GRACE_MS = 5000;
const MANAGED_EXECUTION_KILL_WAIT_MS = 5000;
// How often a finite or interactive runner reads its unit's processes while its command's leftovers run.
const MANAGED_EXECUTION_LEFTOVER_READ_MS = 200;
// What starts an interactive execution's command in a session of its own, whose controlling terminal is its unit's.
const TERMINAL_SESSION_COMMAND = Object.freeze(["/usr/bin/setsid", "--ctty", "--"]);

// The start refusals that need nothing of the host, each a function of what the request names, so each is tried alone.
function assertManagedExecutionLifecycle(mode, lifecycle) {
  const expectedLifecycle = mode === "capture"
    ? "finite"
    : mode === "pty"
      ? "interactive"
      : "service";
  if (lifecycle !== expectedLifecycle) {
    throw new Error("Vibe64 exec helper rejected a managed execution lifecycle mismatch.");
  }
}

function assertManagedExecutionRealUserCommand(command, { owner, stagingAccount, targetUser }) {
  if (!stagingAccount && targetUser.username !== owner.username && !ALLOWED_COMMANDS.has(path.basename(command))) {
    throw new Error("Vibe64 exec helper rejected an unsupported real-user managed command.");
  }
}

function assertManagedExecutionUsageRecorder(stagingAccount) {
  if (stagingAccount) {
    throw new Error("A staging account does not run the usage recorder.");
  }
}

function assertManagedExecutionServiceFolderScope(serviceFolder, { owner, stagingAccount, targetUser }) {
  if (serviceFolder && (stagingAccount || targetUser.username !== owner.username)) {
    throw new Error("A managed service's folder is seen only by the workspace daemon's own executions.");
  }
}

function assertManagedExecutionWithinWorkSlice({ memoryMaxBytes, tasksMax }, { workMemoryMaxBytes, workTasksMax }) {
  if (memoryMaxBytes > workMemoryMaxBytes || tasksMax > workTasksMax) {
    throw new Error("Vibe64 exec helper rejected an execution limit above its work-slice limit.");
  }
}

function assertManagedExecutionWithinWorkflow(state, { memoryMaxBytes, tasksMax }) {
  if (state.activeState !== "active" || !state.controlGroup || state.finishedAt) {
    throw new Error("Vibe64 exec helper rejected an execution without its active workflow group.");
  }
  if (memoryMaxBytes > state.memoryMaxBytes || tasksMax > state.tasksMax) {
    throw new Error("Vibe64 exec helper rejected an execution limit above its workflow limit.");
  }
}

function handleManagedExecutionOperation(payload = {}) {
  const owner = resolveOwnerUser();
  const groupId = ensureGroup(VIBE64_GROUP);
  const action = String(payload.action || "").trim();
  if (action.startsWith("workflow-")) {
    const result = managedWorkflowOperation(payload, owner);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.ok !== true) process.exitCode = 1;
    return;
  }
  if (action === "release-ended") {
    process.stdout.write(`${JSON.stringify(releaseEndedManagedExecutions(owner, payload.keepExecutionIds))}\n`);
    return;
  }
  // Each execution's proof is its own result, so the call itself succeeds.
  if (action === "stop-many") {
    process.stdout.write(`${JSON.stringify({ ok: true, results: stopManagedExecutions(
      managedExecutionStopTargets(payload.executionIds, owner), owner,
      { termTimeoutMs: managedExecutionStopTimeoutMs(payload.termTimeoutMs) }
    ) })}\n`);
    return;
  }
  // Each execution's inspection is its own result, as stop-many's proofs are.
  if (action === "inspect-many") {
    process.stdout.write(`${JSON.stringify({ ok: true, results: managedExecutionInspections(
      managedExecutionStopTargets(payload.executionIds, owner), owner
    ) })}\n`);
    return;
  }
  const executionId = managedExecutionId(payload.executionId);
  const unitName = managedExecutionUnitName(executionId, owner);
  if (action === "inspect") {
    writeManagedExecutionState(unitName, executionId, owner);
    return;
  }
  if (action === "stop") {
    const result = stopManagedExecution(unitName, executionId, owner, {
      termTimeoutMs: managedExecutionStopTimeoutMs(payload.termTimeoutMs)
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.scopeEmpty) {
      process.exit(1);
    }
    return;
  }
  if (action !== "start") {
    throw new Error("Vibe64 exec helper rejected an unknown managed execution action.");
  }

  const mode = managedExecutionMode(payload.mode);
  const kind = managedExecutionKind(payload.kind);
  const description = managedExecutionDescription(kind, payload.aiPurpose);
  const lifecycle = String(payload.lifecycle || "").trim();
  assertManagedExecutionLifecycle(mode, lifecycle);
  const controllerLeaseName = managedExecutionControllerLeaseName(
    payload.controllerLeaseName,
    lifecycle,
    owner
  );
  const targetUser = managedExecutionTargetUser(payload, owner);
  // A staging account's commands (its build, release file work and
  // staging database work) are finite and stay inside its own area.
  const stagingAccount = targetUser.stagingAccount || null;
  if (stagingAccount && mode !== "capture") {
    throw new Error("A staging account runs only finite commands.");
  }
  const commandOperation = String(payload.commandOperation || "").trim();
  const cwd = stagingAccount
    ? resolveStagingAccountCwd(payload.cwd || "", stagingAccount)
    : resolveAllowedCwd(payload.cwd || "", owner.username, {
      operation: commandOperation,
      targetUser
    });
  const command = String(payload.command || "").trim();
  if (!command || /[\r\n]/u.test(command)) {
    throw new Error("Vibe64 exec helper rejected an invalid managed execution command.");
  }
  assertManagedExecutionRealUserCommand(command, { owner, stagingAccount, targetUser });
  const args = Array.isArray(payload.args) ? payload.args.map((arg) => String(arg)) : [];
  const env = helperChildEnv(payload.env || {}, targetUser, owner.username, commandOperation);
  if (payload.usageRecordingPreload) {
    assertManagedExecutionUsageRecorder(stagingAccount);
    env.NODE_OPTIONS = usageRecordingNodeOptions(payload.usageRecordingPreload);
  }
  let stagingEnvironmentFile = "";
  if (payload.stagingEnvironmentFile) {
    if (!stagingAccount) {
      throw new Error("Staging environment requires a staging account's own execution.");
    }
    stagingEnvironmentFile = checkedStagingEnvironmentFile(payload.stagingEnvironmentFile, stagingAccount, {
      cwd,
      daemonUid: owner.uid,
      gid: targetUser.gid
    });
  }
  // Only a staging account's own commands may run with what its release's
  // Deployment section allows, and only what this host permits.
  if (payload.sandboxAllowances !== undefined && !stagingAccount) {
    throw new Error("Sandbox allowances require a staging account's own execution.");
  }
  const sandboxAllowances = stagingAccount ? stagingSandboxAllowances(payload.sandboxAllowances) : [];
  // Of the workspace's services folder, every execution for the daemon or a person sees the folders sessions use, as
  // the host's helper settings name them, and an operation the editor runs for one managed service (its administration
  // over its socket) also that service's folder, which it names: only the daemon's own executions ever name one.
  const settings = helperSettings();
  const sessionFolders = stagingAccount ? [] : sessionServiceFolders(settings);
  const serviceFolder = payload.serviceFolder === undefined || payload.serviceFolder === "" ? "" : payload.serviceFolder;
  assertManagedExecutionServiceFolderScope(serviceFolder, { owner, stagingAccount, targetUser });
  if (serviceFolder) assertManagedServiceFolder(owner, serviceFolder, managedServiceFolders(settings));
  const memoryMaxBytes = managedExecutionInteger(
    payload.memoryMaxBytes,
    MANAGED_EXECUTION_MEMORY_MIN_BYTES,
    MANAGED_EXECUTION_MEMORY_MAX_BYTES,
    "memory limit"
  );
  const tasksMax = managedExecutionInteger(
    payload.tasksMax,
    MANAGED_EXECUTION_TASKS_MIN,
    MANAGED_EXECUTION_TASKS_MAX,
    "task limit"
  );
  const workMemoryMaxBytes = managedExecutionInteger(
    payload.workMemoryMaxBytes,
    MANAGED_EXECUTION_WORK_MEMORY_MIN_BYTES,
    MANAGED_EXECUTION_WORK_MEMORY_MAX_BYTES,
    "work-slice memory limit"
  );
  const workTasksMax = managedExecutionInteger(
    payload.workTasksMax,
    MANAGED_EXECUTION_TASKS_MIN,
    MANAGED_EXECUTION_TASKS_MAX,
    "work-slice task limit"
  );
  assertManagedExecutionWithinWorkSlice({ memoryMaxBytes, tasksMax }, { workMemoryMaxBytes, workTasksMax });
  let executionSlice = managedExecutionSliceName(owner);
  if (payload.workflow) {
    const workflow = managedWorkflowIdentity(payload.workflow, owner);
    const state = managedWorkflowState(workflow);
    assertManagedExecutionWithinWorkflow(state, { memoryMaxBytes, tasksMax });
    executionSlice = workflow.unitName;
  } else {
    configureManagedExecutionWorkSlice(owner, {
      memoryMaxBytes: workMemoryMaxBytes,
      tasksMax: workTasksMax
    });
  }
  const receipts = stagingAccount
    ? openStagingExecutionReceipts(owner, { create: true })
    : openWorkspaceExecutionReceipts(owner, { create: true, gid: groupId });
  // The receipt is made last, just before systemd-run: everything before it that can refuse (the folders made and
  // checked, the unit's lines) leaves no receipt, whose command.json holds the command's whole environment.
  const receiptRoot = receipts.pathOf(executionId);
  // The runner reads its command as the target user, with no privilege to lend.
  const runnerPayloadPath = path.join(receiptRoot, "command.json");
  // The session whose temporary folder is the command's TMPDIR, as helperChildEnv checked it: root makes its folder of
  // given values where it is missing. A unit of a session sees only the values of its own person's sessions (sessionView.js).
  const sessionTemp = stagingAccount ? "" : sessionTempDirectory(env.TMPDIR, targetUser, owner.username);
  // The sessions a unit of one person's session sees: that person's alone (sessionView.js). The editor names them; a
  // staging account's sandbox sees no session at all.
  if (stagingAccount && payload.sessionView !== undefined) {
    throw new Error("A staging account's execution belongs to no session's view.");
  }
  const sessionView = stagingAccount ? null : checkedSessionView(payload.sessionView, owner, { settings });
  // Of the folders sessions use, those holding one folder per project (a project's SQLite databases, its speech
  // credentials), which a unit of a session sees only its own person's projects' folders of (sessionView.js).
  const walled = sessionView ? projectServiceFolders(settings) : [];
  if (!stagingAccount) {
    ensureEditorPrivateState(owner, groupId);
    ensureOwnerCredentialsFolder(owner, groupId);
    ensureManagedExecutionPayloadFolder(owner, groupId);
    ensureSessionSecretsFolders(owner, groupId, sessionTemp);
    ensureManagedServicesFolder(owner, groupId, sessionFolders);
    if (hostHasStagingArea(settings)) ensureStagingWorkspaceArea(owner, { areaRoot: stagingAreaRoot(settings) });
  }

  const helperPath = helperCommand();
  const systemdArgs = [
    "--quiet",
    `--unit=${unitName}`,
    "--service-type=exec",
    `--slice=${executionSlice}`,
    `--property=Description=${description}`,
    // Every execution's account lines hide the host provider's runtime folder (accountUnitLines).
    ...accountUnitLines(targetUser, { receiptRoot, sandboxAllowances }).map((line) => `--property=${line}`),
    // The daemon's and a person's executions never see the daemon's private state, nor move a folder above it out of
    // their next unit's view; a job (a Stage 1 build) sees its publishing toolchains, read-only, and nothing else of it
    // (editorPrivateStateUnitLines); a staging account's sandbox has no home at all.
    ...(stagingAccount ? [] : editorPrivateStateUnitLines(owner, { job: kind === "job" })).map((line) => `--property=${line}`),
    // Nor the editor's payload folder, where root reads the editor's requests (managedExecutionPayloadFolderLines).
    ...(stagingAccount ? [] : managedExecutionPayloadFolderLines(owner)).map((line) => `--property=${line}`),
    // Nor the workspace's own folder of the Staging area, where the editor hands each application its environment and
    // start script (stagingWorkspaceAreaLines).
    ...(stagingAccount ? [] : stagingWorkspaceAreaLines(owner, settings)).map((line) => `--property=${line}`),
    // Nor its services folder, but for the folders sessions use and the one the editor named for its own operation for
    // a managed service (managedServicesLines).
    // A unit of a session gets none of the folders holding a folder per project back whole (walled), only its own
    // person's projects' folders in them (sessionViewLines).
    ...(stagingAccount ? [] : managedServicesLines(owner, { serviceFolder, sessionFolders, walled })).map((line) => `--property=${line}`),
    // Nor the workspace's private folders the host names, such as the records of which session ran which execution
    // (privateWorkspaceFolderLines).
    ...(stagingAccount ? [] : privateWorkspaceFolderLines(owner, settings)).map((line) => `--property=${line}`),
    // Nor any other execution's receipt, its command and environment, or a service's private folder there
    // (executionReceiptLines); a staging account's receipts are its own, in root's folder.
    ...(stagingAccount ? [] : executionReceiptLines(owner, receiptRoot)).map((line) => `--property=${line}`),
    // Nor, for a unit of a session, any session another person made: their folders, controls, secrets and temporary
    // folders (sessionViewLines).
    ...sessionViewLines(owner, sessionView, { settings, sessionTemp }).map((line) => `--property=${line}`),
    // A unit of a session the workspace owner started sees the owner's credentials, at owner-credentials in the
    // sessions' secrets folder; any other sees nothing there (ownerCredentialLines).
    ...(stagingAccount ? [] : ownerCredentialLines(owner, { ownerSession: sessionView?.ownerSession === true }))
      .map((line) => `--property=${line}`),
    // A session's processes see its own temporary folder as /tmp.
    ...sessionTempUnitLines(sessionTemp).map((line) => `--property=${line}`),
    `--property=WorkingDirectory=${cwd}`,
    "--property=KillMode=control-group",
    `--property=ExitType=${managedExecutionExitType(kind, mode)}`,
    "--property=OOMPolicy=stop",
    "--property=MemoryAccounting=yes",
    "--property=IOAccounting=yes",
    "--property=TasksAccounting=yes",
    `--property=MemoryMax=${memoryMaxBytes}`,
    `--property=TasksMax=${tasksMax}`,
    "--property=TimeoutStopSec=10s",
    // A detached execution's runner is its process space's init (accountUnitLines), which no signal ends: it ends with
    // 128 + the signal its command ended by, and its unit counts SIGHUP's, SIGINT's, SIGPIPE's and SIGTERM's clean, as
    // systemd counts those signals themselves, so a stop's SIGTERM leaves no failed unit and a SIGKILL still does.
    ...(mode === "detached" ? ["--property=SuccessExitStatus=129 130 141 143"] : []),
    // Finite captures are frequent and their output returns to the caller, so
    // systemd keeps only their notices, warnings and errors (failures) in the
    // journal, not routine Starting/Started/Deactivated lines.
    ...(mode === "capture" ? ["--property=LogLevelMax=notice", "--wait", "--pipe"] : []),
    ...(mode === "pty" ? ["--wait", "--pty"] : []),
    // No execution ever gains privileges: a person's never rises above that person, and the daemon's own (an agent's
    // commands among them) can never reach this helper through the daemon's sudo rule to start work outside its unit.
    ...NO_NEW_PRIVILEGES_COMMAND,
    helperPath,
    "run-managed",
    runnerPayloadPath
  ];
  const started = startManagedExecutionUnit(receipts, {
    detached: mode === "detached",
    executionId,
    runnerCommand: {
      ...(stagingAccount ? { stagingAccount: true } : {}),
      args,
      command,
      controllerLeaseName,
      cwd,
      env,
      inputBase64: String(payload.inputBase64 || ""),
      inputPresent: payload.inputPresent === true,
      ...(stagingEnvironmentFile ? { stagingEnvironmentFile } : {}),
      // An interactive execution's command runs on its unit's terminal (`--pty` below).
      ...(mode === "pty" ? { terminal: true } : {}),
      executionId
    },
    systemdArgs,
    targetUser
  });
  receipts.close();
  if (started.error) {
    throw started.error;
  }
  process.exit(typeof started.status === "number" ? started.status : 1);
}

/**
 * Makes an execution's receipt and starts its unit at once, the start's last step: nothing runs between them. The
 * receipt stays only for a detached execution systemd-run started; a finite one's, and one whose start failed or threw,
 * is removed with the command and environment it holds.
 * @param {{ create: Function, remove: Function }} receipts
 * @param {{ detached: boolean, executionId: string, runnerCommand: object, systemdArgs: string[], targetUser: object }} start
 * @param {{ run?: typeof spawnSync }} [options]
 */
function startManagedExecutionUnit(receipts, { detached, executionId, runnerCommand, systemdArgs, targetUser }, {
  run = spawnSync
} = {}) {
  receipts.create(executionId, targetUser, runnerCommand, { privateDirectory: detached });
  let started = null;
  try {
    started = run("systemd-run", systemdArgs, { stdio: "inherit" });
  } finally {
    if (!detached || !started || started.error || started.status !== 0) {
      receipts.remove(executionId);
    }
  }
  return started;
}

/**
 * A session's unit sees its own temporary folder as /tmp, never the host's /tmp, which every session shared, in memory:
 * what a program writes to /tmp itself is on disk, kept across restarts, removed with the session and swept by its day
 * rule like the rest of the folder. Its TMPDIR keeps the folder's real path. A unit with no session folder (a staging
 * account's, a person's) keeps its own /tmp. sessionTempDirectory checked the folder, so its path has no space, colon or
 * backslash for systemd to read apart.
 * @param {string} sessionTemp
 */
function sessionTempUnitLines(sessionTemp = "") {
  return sessionTemp ? [`BindPaths=${sessionTemp}:/tmp`] : [];
}

// When an execution's unit ends. An agent's command is a detached job, and a job is a task: its unit ends when its
// runner ends, which is when its command ends, so systemd stops whatever the command left running (`&`, nohup, setsid,
// disown, a double fork, screen -dm), where the unit once kept it until the session closed: a test suite a session's AI
// started "fully detached" outlived its command, the turn, Stop and editor restarts. Work the AI's own tool keeps in its
// background mode is untouched, since that command is still running. Every other execution's unit runs while any of its
// processes does. Each execution of the daemon or a person runs in a process space of its own, though
// (accountUnitLines), whose init is its runner, and the kernel ends every process there when the runner ends: what a
// service (Preview, the assistant, a browser) leaves running ends with its first process too, and a finite capture's or
// an interactive terminal's runner waits for what its command left running first, since their callers wait for it.
// The exit types still decide where an execution has no process space of its own: an application's own commands, all
// finite captures, and every execution on a kernel without PID namespaces, where systemd ignores PrivatePIDs=.
/**
 * The unit's description: its kind, and an AI run's purpose ("agent-turn", "helper:prompt_hint") when it names one.
 * @param {string} kind
 * @param {unknown} aiPurpose
 */
function managedExecutionDescription(kind, aiPurpose) {
  if (aiPurpose === undefined || aiPurpose === null || aiPurpose === "") return `Vibe64 ${kind} execution`;
  if (!isAiPurpose(aiPurpose)) throw new Error("Vibe64 exec helper rejected an invalid AI run purpose.");
  return `Vibe64 ${kind} execution (${aiPurpose})`;
}

function managedExecutionExitType(kind = "", mode = "") {
  return kind === "job" && mode === "detached" ? "main" : "cgroup";
}

async function runManagedExecutionPayload(payloadPath = "") {
  const resolved = path.resolve(String(payloadPath || ""));
  const input = readFileSync(resolved, "utf8");
  unlinkSync(resolved);
  const payload = JSON.parse(input);
  if (
    payload?.schema !== "vibe64.managed-execution.command" ||
    payload?.schemaVersion !== 1
  ) {
    throw new Error("Vibe64 managed execution runner rejected an invalid payload.");
  }
  const command = String(payload.command || "").trim();
  if (!command || /[\r\n]/u.test(command)) {
    throw new Error("Vibe64 managed execution runner rejected an invalid command.");
  }
  const controllerLeaseName = managedExecutionControllerLeaseName(
    payload.controllerLeaseName,
    payload.controllerLeaseName ? "service" : ""
  );
  const controllerLease = controllerLeaseName
    ? await connectManagedExecutionController(controllerLeaseName)
    : null;
  // As its unit's UMask= says: a staging account's files are its own alone.
  process.umask(payload.stagingAccount === true ? 0o077 : 0o007);
  let child = null;
  let termination = null;
  let controllerLeaseClosed = false;
  const stopForControllerLoss = () => {
    controllerLeaseClosed = true;
    if (child && termination === null) {
      termination = terminateManagedExecutionChild(child);
    }
  };
  controllerLease?.once("close", stopForControllerLoss);
  const startedAt = new Date().toISOString();
  // Root's JVM options name only the temporary folder; the staging environment's own follow them once.
  const { JAVA_TOOL_OPTIONS: _temporaryFolderOptions, ...requested } = payload.stagingEnvironmentFile ? payload.env : {};
  const args = Array.isArray(payload.args) ? payload.args.map(String) : [];
  // An interactive execution (a terminal, a Preview) ends when its unit's terminal hangs up, as the editor holding the
  // terminal's other end (`systemd-run --pty`) ends: the kernel sends SIGHUP to the session the terminal controls. A
  // runner outside a process space of its own leads that session, as systemd started it. One that is its space's init
  // (accountUnitLines) is in no session with a terminal, since systemd's process that took the terminal left as the
  // space began, so the hangup reached no one and a Preview outlived its editor's restart, where the next editor could
  // neither see nor stop it (12 Dec 2026): its command leads that session instead.
  const [file, ...fileArgs] = payload.terminal === true && process.pid === 1
    ? [...TERMINAL_SESSION_COMMAND, command, ...args]
    : [command, ...args];
  try {
    child = spawn(file, fileArgs, {
      cwd: String(payload.cwd || "/"),
      detached: Boolean(controllerLease),
      // The runner, as the execution's own user, loads the staging environment.
      env: payload.stagingEnvironmentFile
        ? helperChildEnv({ ...process.env, ...readEnvironmentFile(payload.stagingEnvironmentFile), ...requested },
          { stagingAccount: payload.stagingAccount === true, home: requested.HOME, username: requested.USER }, requested.USER)
        : payload.env && typeof payload.env === "object" && !Array.isArray(payload.env) ? payload.env : {},
      stdio: payload.inputPresent === true
        ? ["pipe", "inherit", "inherit"]
        : "inherit"
    });
    if (payload.inputPresent === true) {
      child.stdin.end(Buffer.from(String(payload.inputBase64 || ""), "base64"));
    }
    if (controllerLeaseClosed) {
      termination = terminateManagedExecutionChild(child);
    }
    const outcome = await new Promise((resolve, reject) => {
      let exitObservedAt = "";
      child.once("exit", () => { exitObservedAt = new Date().toISOString(); });
      child.once("error", reject);
      // A command can exit without reading its input; writing it then fails with
      // EPIPE and the command's own status is the result. Any other write failure
      // fails the run, as a spawn failure does.
      child.stdin?.on("error", (error) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.once("close", (status, signal) => resolve({ signal, status, exitObservedAt }));
    });
    // A stopped service's whole tree is gone before its runner reports the stop.
    if (termination !== null) {
      await awaitManagedExecutionGroupExit(child, termination.startedAt);
    }
    const status = typeof outcome.status === "number" ? outcome.status : 1;
    writeManagedExecutionResult(path.dirname(resolved), {
      ...managedRunnerCgroupMeasurements(),
      // The runner stopped this child because the controller that admitted it
      // went away; the runner's own exit status then says nothing about the child.
      ...(controllerLeaseClosed ? { controllerLeaseClosed: true } : {}),
      executionId: managedExecutionId(payload.executionId),
      startedAt,
      exitObservedAt: outcome.exitObservedAt,
      execMainCode: outcome.signal ? "killed" : "exited",
      execMainStatus: outcome.signal || String(status),
      result: outcome.signal ? "signal" : status === 0 ? "success" : "exit-code",
      signal: String(outcome.signal || "")
    });
    // A command that a signal ended leaves its runner to end with 128 + the signal's number: its process space's init
    // (accountUnitLines) cannot end by a signal, and `systemd-run --wait` would report a finite or interactive
    // command's clean signal stop as exit 0. A detached execution's unit counts the clean ones clean
    // (SuccessExitStatus=), and its receipt says how the command itself ended.
    const childSignal = outcome.signal || "";
    process.exitCode = childSignal ? 128 + (osConstants.signals[childSignal] || 0) : status;
  } finally {
    if (termination !== null) {
      clearTimeout(termination.timer);
    }
    controllerLease?.off("close", stopForControllerLoss);
    controllerLease?.destroy();
  }
  // As its process space's init, the runner's end ends every process left there. A finite capture's or a terminal's
  // caller waits for what its command left running, as it did while systemd kept the unit until its last process
  // ended, so the runner waits for them first; a detached execution (the one kind with a controller lease) ends with
  // its first process.
  if (process.pid === 1 && !controllerLease) {
    await awaitManagedExecutionLeftovers();
  }
}

/**
 * Waits until no process but the runner is left in its unit's control group. The group's process list leaves out a
 * process that has exited and waits to be reaped: an orphan's, which the runner, its init now, never reaps, since Node
 * waits only for the children it started.
 */
async function awaitManagedExecutionLeftovers() {
  const group = managedRunnerCgroupPath();
  if (!group) return;
  for (;;) {
    let listed = "";
    try {
      listed = readFileSync(path.join(group, "cgroup.procs"), "utf8");
    } catch {
      return;
    }
    if (!listed.split("\n").some((pid) => pid !== "" && Number(pid) !== process.pid)) return;
    await new Promise((resolve) => setTimeout(resolve, MANAGED_EXECUTION_LEFTOVER_READ_MS));
  }
}

// A managed service's controller lease is the socket its controller listens
// on in the daemon's own runtime directory, where only the daemon adds
// entries and no app can reach; an abstract socket name would be any
// local account's to take first. Started for `owner`, it is exactly that
// daemon's; the runner, given it by root, checks only its shape.
function managedExecutionControllerLeaseName(value = "", lifecycle = "", owner = null) {
  const leaseName = String(value || "");
  if (lifecycle !== "service") {
    if (leaseName) {
      throw new Error("Vibe64 exec helper rejected a controller lease on a finite execution.");
    }
    return "";
  }
  const valid = owner
    ? leaseName === path.join(managedExecutionRuntimeBase(owner), CONTROLLER_LEASE_NAME)
    : path.isAbsolute(leaseName) && path.resolve(leaseName) === leaseName && path.basename(leaseName) === CONTROLLER_LEASE_NAME;
  if (!valid) {
    throw new Error("Vibe64 exec helper rejected an invalid managed service controller lease.");
  }
  return leaseName;
}

function connectManagedExecutionController(leaseName = "") {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: leaseName });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("Vibe64 managed service could not attach to its controller lease."));
    }, 3000);
    timeout.unref();
    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.removeListener("error", onError);
      socket.on("error", () => socket.destroy());
      resolve(socket);
    });
    socket.once("error", onError);

    function onError(error) {
      clearTimeout(timeout);
      socket.destroy();
      reject(new Error(`Vibe64 managed service controller lease is unavailable: ${error?.code || error}`));
    }
  });
}

function terminateManagedExecutionChild(child = null) {
  const startedAt = Date.now();
  signalManagedExecutionChild(child, "SIGTERM");
  const timer = setTimeout(() => signalManagedExecutionChild(child, "SIGKILL"), MANAGED_EXECUTION_STOP_GRACE_MS);
  timer.unref();
  return { startedAt, timer };
}

/**
 * Waits until no member of the stopped child's process group runs, so the runner's own exit means
 * the tree has stopped: the rest of SIGTERM's grace, then SIGKILL. A member that has exited holds
 * nothing, though the kernel keeps it in the group until its parent reaps it, and an orphan waits
 * for init, which a busy host can take seconds to get to: a group still there 100 ms after SIGTERM
 * is read, then 200, 400, 800 ms after each read, and only members that have not exited count. A
 * tree still there after SIGKILL's wait is left to the unit's own stop, which ends what is left.
 * @param {{ pid?: number }} child
 * @param {number} terminatedAt when SIGTERM was sent, in epoch milliseconds
 */
async function awaitManagedExecutionGroupExit(child, terminatedAt) {
  let killed = false;
  let readAt = terminatedAt + 100;
  let readEvery = 200;
  while (managedExecutionGroupExists(child)) {
    if (Date.now() >= readAt) {
      // Read twice: a member that forks and exits while the first read runs leaves a child only the second read lists.
      if (!managedExecutionGroupHasLiveMember(child) && !managedExecutionGroupHasLiveMember(child)) return;
      readAt = Date.now() + readEvery;
      readEvery *= 2;
    }
    const elapsed = Date.now() - terminatedAt;
    if (elapsed >= MANAGED_EXECUTION_STOP_GRACE_MS + MANAGED_EXECUTION_KILL_WAIT_MS) {
      process.stderr.write("Vibe64 managed service process tree did not stop after SIGKILL.\n");
      return;
    }
    if (!killed && elapsed >= MANAGED_EXECUTION_STOP_GRACE_MS) {
      signalManagedExecutionChild(child, "SIGKILL");
      killed = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Whether a member of the child's process group has not exited, from Linux's process table. The helper keeps no
 * import outside this folder, so this is its own reading of the table that the server's processGroupHasLiveMember
 * (server/runtime/processStart.js) reads, with the same rules: a process that has gone, or that hidepid hides, is
 * left out, and a table that cannot be read proves nothing, so the kernel's answer, which counts exited members,
 * decides. Elsewhere that answer always decides. The leader's own file answers while it runs; only
 * once it has exited is the whole table read.
 * @param {{ pid?: number }} child
 */
function managedExecutionGroupHasLiveMember(child) {
  const groupId = Number(child?.pid);
  if (process.platform !== "linux") return managedExecutionGroupExists(child);
  try {
    if (runsInGroup(String(groupId), groupId)) return true;
    for (const name of readdirSync("/proc")) {
      if (/^\d+$/u.test(name) && runsInGroup(name, groupId)) return true;
    }
    return false;
  } catch {
    return managedExecutionGroupExists(child);
  }
}

function runsInGroup(name, groupId) {
  const stat = linuxProcessStat(readProcessStat(name));
  return stat?.groupId === groupId && !processEnded(stat);
}

// Read without the thread pool, as the server's stop reads the table: see waitForProcessGroupEmpty (engines/detached.js).
function readProcessStat(name) {
  try {
    return readFileSync(`/proc/${name}/stat`, "utf8");
  } catch (error) {
    if (["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(error?.code)) return "";
    throw error;
  }
}

// A detached child leads its own process group, which lasts while any member, even an unreaped one, does.
function managedExecutionGroupExists(child = null) {
  const pid = Number(child?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function signalManagedExecutionChild(child = null, signal = "SIGTERM") {
  const pid = Number(child?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error?.code === "ESRCH") {
      return;
    }
    try {
      child.kill(signal);
    } catch (fallbackError) {
      if (fallbackError?.code !== "ESRCH") {
        process.stderr.write("Vibe64 managed service process tree could not be stopped.\n");
      }
    }
  }
}

export {
  assertManagedExecutionLifecycle,
  assertManagedExecutionRealUserCommand,
  assertManagedExecutionServiceFolderScope,
  assertManagedExecutionUsageRecorder,
  assertManagedExecutionWithinWorkflow,
  assertManagedExecutionWithinWorkSlice,
  awaitManagedExecutionGroupExit,
  handleManagedExecutionOperation,
  managedExecutionControllerLeaseName,
  managedExecutionDescription,
  managedExecutionExitType,
  runManagedExecutionPayload,
  sessionTempUnitLines,
  startManagedExecutionUnit
};
