// Deployment and managed services: installing, inspecting, stopping and removing their units, their processes
// without a unit, and a staging service's start.

import { chmodSync, closeSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeFileAtomicSync } from "@local/vibe64-atomic-file";

import {
  stagingUnitFiles,
  stagingSandboxAllowances,
  assertStagingAreaNosuid,
  assertStagingUnitClaim,
  ensureStagingWorkspaceArea,
  registeredStagingAccount
} from "./stagingAccounts.js";
import { helperCommandPath, helperSettings, javaTemporaryOptions, readEnvironmentFile } from "./commandEnvironment.js";
import {
  ensureGroup,
  MANAGED_ROOT,
  resolveOwnerUser,
  runRootCommand,
  runRootCommandAllowFailure,
  safeUsername,
  VIBE64_GROUP,
  workspaceFromDaemonUsername
} from "./hostAccounts.js";
import {
  canonicalPath,
  makeDirectory,
  openDirectoryBelow,
  openedPath,
  openRootOwnedDirectory,
  readOwnedFile,
  relativePathParts
} from "./hostFiles.js";
import { ensureEditorPrivateState } from "./editorPrivateState.js";
import { ensureManagedExecutionPayloadFolder } from "./helperPayload.js";
import { ensureSessionSecretsFolders } from "./sessionSecrets.js";
import {
  assertManagedServiceFolder,
  ensureManagedServicesFolder,
  hostHasStagingArea,
  managedServiceFolders,
  sessionServiceFolders,
  stagingAreaRoot
} from "./workspaceHiddenFolders.js";
import { helperCommand, helperRuntimePackRoot, helperSystemdUnitRoot, SYSTEMD_UNIT_ROOT } from "./hostSettings.js";
import {
  assertSafeManagedServicePath,
  assertValidStagingUnitName,
  assertValidManagedServiceProcessModel,
  assertValidManagedServiceUnitName,
  STAGING_UNIT_TEMPORARY_KEY,
  stagingUnitFile,
  managedServiceFolder,
  managedServiceUnit,
  managedSystemdUnitPath,
  stagingUnitPort,
  resolveAllowedManagedServicePath,
  systemdUnitPath
} from "./systemdUnits.js";

const PID_FILE_LIMIT_BYTES = 64;

function handleStagingUnitOperation(payload = {}) {
  const owner = resolveOwnerUser();
  ensureGroup(VIBE64_GROUP);
  const action = String(payload.action || "").trim();
  const unitName = assertValidStagingUnitName(payload.unitName, owner);
  if (action === "inspect") {
    inspectStagingUnit(unitName, owner);
    return;
  }
  if (action === "stop") {
    stopStagingUnit(unitName, owner);
    return;
  }
  if (action === "remove") {
    removeStagingUnit(unitName, owner);
    return;
  }
  if (action !== "install-start") {
    throw new Error("Vibe64 exec helper rejected an unknown staging unit action.");
  }
  // A staging service runs as its project's own staging account.
  const user = registeredStagingAccount(owner, payload.stagingAccount);
  const service = stagingUnitFiles(payload, user.stagingAccount, { daemonUid: owner.uid, gid: user.gid });
  const sandboxAllowances = stagingSandboxAllowances(payload.sandboxAllowances);
  const requiredUnits = [...new Set((Array.isArray(payload.requiredUnits) ? payload.requiredUnits : [])
    .map((requiredUnit) => assertValidManagedServiceUnitName(requiredUnit, owner)))];
  const loopbackPort = stagingUnitPort(payload.loopbackPort);
  const unitRoot = helperSystemdUnitRoot();
  assertStagingUnitClaim({ loopbackPort, owner, unitName, unitRoot, user });
  const unitPath = systemdUnitPath(unitName, owner, unitRoot);
  const unit = stagingUnitFile({
    ...service,
    helperPath: helperCommand(),
    loopbackPort,
    owner,
    requiredUnits,
    runtimePackRoot: helperRuntimePackRoot(),
    sandboxAllowances,
    servicePath: helperCommandPath(),
    unitName,
    user
  });
  installSystemdUnit({
    activation: "restart",
    unit,
    unitName,
    unitPath,
    unitRoot
  });
}

// How much of a staging service's output a read takes: 80 lines unless the reader names how many (at most
// 5000), optionally from a time in a form journalctl's --since takes ("2026-11-11 08:00:00", "1 hour ago",
// "today").
const STAGING_JOURNAL_DEFAULT_LINES = 80;
const STAGING_JOURNAL_MAX_LINES = 5000;
const STAGING_JOURNAL_SINCE_PATTERN = /^[0-9A-Za-z][0-9A-Za-z :.+-]{0,63}$/u;

function stagingJournalWindow({ lines = STAGING_JOURNAL_DEFAULT_LINES, since = "" } = {}) {
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > STAGING_JOURNAL_MAX_LINES) {
    throw new Error(`Vibe64 exec helper reads 1 to ${STAGING_JOURNAL_MAX_LINES} lines of a service's output.`);
  }
  if (since && !STAGING_JOURNAL_SINCE_PATTERN.test(since)) {
    throw new Error("Vibe64 exec helper rejected a service output start time.");
  }
  return { lines, since };
}

function inspectStagingUnit(unitName = "", owner = {}) {
  assertValidStagingUnitName(unitName, owner);
  printStagingUnit(unitName);
}

// A staging unit's state, then its newest output, for a unit its caller has checked is the caller's to read. A journal
// that cannot be read is said to be so: its error is journalctl's, never the service's output.
function printStagingUnit(unitName = "", {
  lines = STAGING_JOURNAL_DEFAULT_LINES,
  since = "",
  timestamps = false,
  runRoot = runRootCommand,
  runRootAllowFailure = runRootCommandAllowFailure
} = {}) {
  const state = runRoot("systemctl", [
    "show",
    unitName,
    "--no-pager",
    "--property=ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,NRestarts"
  ]);
  const journalResult = runRootAllowFailure("journalctl", [
    "--unit",
    unitName,
    "--no-pager",
    timestamps ? "--output=short-iso" : "--output=cat",
    `--lines=${lines}`,
    ...(since ? [`--since=${since}`] : [])
  ]);
  const journal = String(journalResult.stdout || "").trim();
  const output = journalResult.status !== 0
    ? ["", `The service's output could not be read: ${String(journalResult.stderr || journalResult.error?.message ||
      `journalctl ended with status ${journalResult.status}`).trim()}`]
    : journal ? ["", "Recent service output:", journal] : [];
  process.stdout.write(["Service state:", state, ...output].join("\n") + "\n");
}

function handleManagedServiceOperation(payload = {}) {
  const owner = resolveOwnerUser();
  const groupId = ensureGroup(VIBE64_GROUP);
  const action = String(payload.action || "").trim();
  const unitName = assertValidManagedServiceUnitName(payload.unitName, owner);
  if (action === "stop") {
    process.stdout.write(`${JSON.stringify(stopManagedServiceUnit(unitName))}\n`);
    return;
  }
  if (action === "restart") {
    process.stdout.write(`${JSON.stringify(restartManagedServiceUnit(unitName))}\n`);
    return;
  }
  if (action !== "install-start") {
    throw new Error("Vibe64 exec helper rejected an unknown managed service action.");
  }
  const workingDirectory = assertSafeManagedServicePath(payload.workingDirectory, owner, "workingDirectory");
  const startScript = assertSafeManagedServicePath(payload.startScript, owner, "startScript");
  const processModel = assertValidManagedServiceProcessModel(payload.processModel);
  const pidFile = processModel === "forking"
    ? resolveAllowedManagedServicePath(payload.pidFile, owner)
    : "";
  // Its own folder of the workspace's services, which its unit alone gets back: the one its paths all lie in, which the
  // host's helper settings must name as a managed service's.
  const settings = helperSettings();
  const serviceFolder = assertManagedServiceFolder(owner, managedServiceFolder(owner, [workingDirectory, startScript, pidFile]),
    managedServiceFolders(settings));
  const unitRoot = helperSystemdUnitRoot();
  const unitPath = managedSystemdUnitPath(unitName, owner, unitRoot);
  const unit = managedServiceUnit({
    owner,
    pidFile,
    processModel,
    runtimePackRoot: helperRuntimePackRoot(),
    serviceFolder,
    servicePath: helperCommandPath(),
    settings,
    startScript,
    unitName,
    workingDirectory
  });
  ensureManagedServiceProcessOwnership({
    owner,
    pidFile,
    unitName
  });
  // Its unit hides the daemon's private state, the editor's payload folder, the workspace's Staging area, its services
  // folder and the sessions' given values, and pins the folders above the first two, which must all be there to be
  // hidden.
  ensureEditorPrivateState(owner, groupId);
  ensureManagedExecutionPayloadFolder(owner, groupId);
  ensureManagedServicesFolder(owner, groupId, sessionServiceFolders(settings));
  ensureSessionSecretsFolders(owner, groupId);
  if (hostHasStagingArea(settings)) ensureStagingWorkspaceArea(owner, { areaRoot: stagingAreaRoot(settings) });
  // Started on demand only: a staging service that Requires= it starts it at
  // boot, and every other use starts it through this action again.
  installSystemdUnit({
    activation: "start",
    enable: false,
    unit,
    unitName,
    unitPath,
    unitRoot
  });
}

// Its owner found the service unused. Data stays in place, and install-start
// starts it again. A running or starting unit that Requires= it (a staging
// service) keeps it: systemd would stop that unit with it. A state that
// cannot be read counts as running.
function stopManagedServiceUnit(unitName = "", {
  query = runRootCommandAllowFailure
} = {}) {
  const state = (unit) => String(query("systemctl", ["is-active", unit]).stdout || "").trim();
  const stopped = (value) => value === "inactive" || value === "failed";
  const requiredBy = String(query("systemctl", ["show", unitName, "--property=RequiredBy", "--value"]).stdout || "")
    .split(/\s+/u).filter(Boolean).filter((dependent) => !stopped(state(dependent)));
  if (requiredBy.length > 0) {
    return { ok: true, requiredBy, state: "required" };
  }
  const active = !stopped(state(unitName));
  if (active) {
    runSystemctl(query, ["stop", unitName]);
  }
  // Units enabled by earlier releases lose their boot target here.
  if (String(query("systemctl", ["is-enabled", unitName]).stdout || "").trim() === "enabled") {
    runSystemctl(query, ["disable", unitName]);
  }
  return { ok: true, requiredBy: [], state: active ? "stopped" : "inactive" };
}

// Its owner restarts a service that hangs. systemd stops it, killing it when
// it outlasts its stop time limit, and starts it again; a running unit that
// Requires= it (a staging service) is stopped and started with it, so the
// service is never pulled from under it. Data stays in place. A unit never
// installed is "absent" and nothing runs; a state systemd does not give is an
// error, never "absent", so a restart that did nothing never reads as done.
function restartManagedServiceUnit(unitName = "", {
  query = runRootCommandAllowFailure
} = {}) {
  const loaded = query("systemctl", ["show", unitName, "--property=LoadState", "--value"]);
  const loadState = String(loaded.stdout || "").trim();
  if (loaded.status !== 0 || !loadState) {
    throw new Error(`Vibe64 could not read whether ${unitName} is installed: ` +
      `${String(loaded.stderr || "").trim() || "systemctl gave no state"}`);
  }
  if (loadState !== "loaded") {
    return { ok: true, restarted: [], state: "absent" };
  }
  const stopped = (value) => value === "inactive" || value === "failed";
  const restarted = String(query("systemctl", ["show", unitName, "--property=RequiredBy", "--value"]).stdout || "")
    .split(/\s+/u).filter(Boolean)
    .filter((dependent) => !stopped(String(query("systemctl", ["is-active", dependent]).stdout || "").trim()));
  runSystemctl(query, ["restart", unitName]);
  return { ok: true, restarted, state: "restarted" };
}

function runSystemctl(query, args = []) {
  const result = query("systemctl", args);
  if (result.status !== 0) {
    throw new Error(String(result.stderr || result.stdout || `systemctl ${args[0]} failed.`).trim());
  }
}

function ensureManagedServiceProcessOwnership({
  owner = {},
  pidFile = "",
  unitName = "",
  workspaceRoot = path.join(MANAGED_ROOT, workspaceFromDaemonUsername(safeUsername(owner.username)))
} = {}) {
  const pidFiles = pidFile ? openManagedServicePidFile(pidFile, owner, workspaceRoot) : null;
  if (!pidFiles) {
    return;
  }
  try {
    stopUnitlessManagedServiceProcess(pidFiles, owner, unitName);
  } finally {
    pidFiles.close();
  }
}

function stopUnitlessManagedServiceProcess(pidFiles, owner = {}, unitName = "") {
  const pidText = pidFiles.read();
  if (pidText === null) {
    return;
  }
  if (!/^[1-9][0-9]*$/u.test(pidText)) {
    throw new Error("Vibe64 managed service PID file is invalid.");
  }
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error("Vibe64 managed service PID is invalid.");
  }
  if (!processIsRunning(pid)) {
    pidFiles.remove(pidText);
    return;
  }
  const processUid = processRealUid(pid);
  if (processUid === null) {
    pidFiles.remove(pidText);
    return;
  }
  if (processUid !== owner.uid) {
    throw new Error("Vibe64 managed service PID belongs to another OS user.");
  }
  if (processBelongsToSystemdUnit(pid, unitName)) {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (error?.code === "ESRCH") {
      pidFiles.remove(pidText);
      return;
    }
    throw error;
  }
  const deadline = Date.now() + 30_000;
  const waitSignal = new Int32Array(new SharedArrayBuffer(4));
  while (processIsRunning(pid) && Date.now() < deadline) {
    Atomics.wait(waitSignal, 0, 0, 100);
  }
  if (processIsRunning(pid)) {
    throw new Error("Vibe64 managed service process did not stop cleanly during ownership transfer.");
  }
  pidFiles.remove(pidText);
}

// A forking service's PID file sits in the daemon's service directory, which
// the daemon can rearrange after the file's path was checked. Root opens that
// directory without following links, from the workspace directory down, and
// reads and removes the daemon's PID file only there. A directory that does
// not exist yet holds no PID file.
function openManagedServicePidFile(pidFile = "", owner = {}, workspaceRoot = "") {
  const parts = relativePathParts(canonicalPath(workspaceRoot), path.dirname(pidFile));
  if (parts.length === 0) {
    throw new Error("Vibe64 exec helper rejected a managed service PID file outside its workspace.");
  }
  let directory;
  try {
    directory = openDirectoryBelow(workspaceRoot, parts);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const name = path.basename(pidFile);
  const read = () => {
    try {
      return readOwnedFile(directory, name, { maxBytes: PID_FILE_LIMIT_BYTES, uid: owner.uid }).trim();
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  };
  return {
    close: () => closeSync(directory),
    read,
    // Only while it still names the process that was found stopped.
    remove(expectedPid = "") {
      if (read() === expectedPid) unlinkSync(openedPath(directory, name));
    }
  };
}

function processIsRunning(pid = 0) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function processRealUid(pid = 0) {
  let status = "";
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const match = String(status || "").match(/^Uid:\s+([0-9]+)/mu);
  const uid = Number(match?.[1]);
  if (!Number.isSafeInteger(uid)) {
    throw new Error("Vibe64 managed service process UID is unavailable.");
  }
  return uid;
}

function processBelongsToSystemdUnit(pid = 0, unitName = "") {
  const suffix = `/${unitName}`;
  let cgroup = "";
  try {
    cgroup = readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  return String(cgroup || "")
    .split("\n")
    .some((line) => line.trim().endsWith(suffix));
}

// A unit file is every account's to read, as systemd's own folder's are: the editor reads the installed units' ports
// (a release's port claim), and a staging login its own unit.
const UNIT_MODE = 0o644;

// A unit goes to the helper's unit folder (hostSettings.js). systemd reads its own folder itself; a unit in any
// other folder it knows only through a link in its runtime folder, made with the unit's boot target
// (`enable --runtime`) or without (`link --runtime`), which lasts until the host restarts (relinkSystemdUnits).
function installSystemdUnit({
  activation = "start",
  enable = true,
  rootUid = 0,
  run = runRootCommand,
  runAllowFailure = runRootCommandAllowFailure,
  unit = "",
  unitName = "",
  unitPath = "",
  unitRoot = helperSystemdUnitRoot()
} = {}) {
  if (activation !== "start" && activation !== "restart") {
    throw new Error("Vibe64 exec helper rejected an unsupported systemd activation.");
  }
  const linked = unitRoot !== SYSTEMD_UNIT_ROOT;
  if (linked) closeSync(openUnitRoot(unitRoot, rootUid));
  // Durable (Vibe64's atomic writer): the unit's data reaches the disk before
  // it is renamed into place, and its folder after, so a power cut never
  // leaves an empty unit. Every account reads it (UNIT_MODE), whatever umask
  // sudo gave the helper.
  writeFileAtomicSync(unitPath, unit, { createDirectory: false, fileMode: UNIT_MODE });
  // --no-reload: the one daemon-reload below loads it; a link or enable that reloaded itself reloaded systemd twice.
  if (linked) {
    run("systemctl", [
      enable ? "enable" : "link",
      "--runtime",
      "--no-reload",
      unitPath
    ]);
  }
  run("systemctl", [
    "daemon-reload"
  ]);
  if (enable && !linked) {
    run("systemctl", [
      "enable",
      unitName
    ]);
  }
  runAllowFailure("systemctl", [
    "reset-failed",
    unitName
  ]);
  try {
    run("systemctl", [
      activation,
      unitName
    ]);
  } catch (error) {
    runAllowFailure("systemctl", [
      "stop",
      unitName
    ]);
    throw error;
  }
}

// A unit folder other than systemd's own must be root's alone: systemd runs what a unit there says as root.
function openUnitRoot(unitRoot = "", rootUid = 0) {
  try {
    return openRootOwnedDirectory(unitRoot, rootUid);
  } catch (error) {
    throw new Error(`Vibe64 exec helper refused unit folder ${unitRoot}: it is not a folder only root can change` +
      `${error.code ? ` (${error.code})` : ""}.`);
  }
}

// A staging unit that sleeps: systemd stops it and keeps its unit file and boot target, so install-start starts it
// again, and so does the host's next start, whether through that boot target or, for a unit outside systemd's own
// folder, through relink-units (relinkSystemdUnits), which starts every staging unit it links.
function stopStagingUnit(unitName = "", owner = {}, run = runRootCommand) {
  run("systemctl", ["stop", assertValidStagingUnitName(unitName, owner)]);
}

function removeStagingUnit(unitName = "", owner = {}, unitRoot = helperSystemdUnitRoot()) {
  assertValidStagingUnitName(unitName, owner);
  runRootCommandAllowFailure("systemctl", [
    "stop",
    unitName
  ]);
  // A unit outside systemd's own folder loses its runtime link with its boot target.
  runRootCommandAllowFailure("systemctl", [
    "disable",
    ...(unitRoot === SYSTEMD_UNIT_ROOT ? [] : ["--runtime"]),
    unitName
  ]);
  runRootCommandAllowFailure("systemctl", [
    "reset-failed",
    unitName
  ]);
  try {
    unlinkSync(systemdUnitPath(unitName, owner, unitRoot));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  runRootCommand("systemctl", [
    "daemon-reload"
  ]);
}

// systemd's runtime folder starts empty at every boot, so a host whose units live in another folder runs the
// root-only `vibe64-exec-helper relink-units` before its services start. Each release and managed service unit
// root wrote there is linked again as it was installed: a staging unit with its boot target, and started, as a
// boot starts one from systemd's own folder; a managed one without, for the staging unit that Requires= it to
// start. Other files stay as they are. A unit root did not write, or one others may change, stays unlinked and
// is reported once every other unit is linked and started. A unit root wrote takes the mode the helper installs
// units with (UNIT_MODE): one the helper wrote under a stricter umask, before it set the mode itself, becomes
// readable again.
function relinkSystemdUnits({
  rootUid = 0,
  runAllowFailure = runRootCommandAllowFailure,
  unitRoot = helperSystemdUnitRoot()
} = {}) {
  if (unitRoot === SYSTEMD_UNIT_ROOT) return;
  const problems = [];
  const systemctl = (args, name) => {
    const result = runAllowFailure("systemctl", args);
    if (result.status === 0) return true;
    problems.push(`${name}: ${String(result.stderr || result.stdout || `systemctl ${args[0]} failed.`).trim()}`);
    return false;
  };
  const stagingUnits = [];
  const directory = openUnitRoot(unitRoot, rootUid);
  try {
    for (const name of readdirSync(openedPath(directory)).sort()) {
      const kind = /^vibe64-(staging|managed)-[A-Za-z0-9_.@:-]+\.service$/u.exec(name)?.[1];
      if (!kind) continue;
      try {
        readOwnedFile(directory, name, { maxBytes: 64 * 1024, othersMayWrite: false, uid: rootUid });
      } catch (error) {
        problems.push(`${name}: not a unit file root wrote (${error.code || error.message})`);
        continue;
      }
      // The folder is root's alone, so the regular file just read is the one this changes.
      chmodSync(openedPath(directory, name), UNIT_MODE);
      const staging = kind === "staging";
      // --no-reload: one daemon-reload after them all loads every unit. Each link or enable reloaded systemd itself
      // until 16 Dec 2026, once per unit at every start (a workspace with 7 units: 8 reloads, 9 s of an 18.8 s start).
      if (systemctl([staging ? "enable" : "link", "--runtime", "--no-reload", path.join(unitRoot, name)], name) && staging) {
        stagingUnits.push(name);
      }
    }
  } finally {
    closeSync(directory);
  }
  systemctl(["daemon-reload"], "daemon-reload");
  for (const name of stagingUnits) systemctl(["start", "--no-block", name], name);
  if (problems.length > 0) {
    throw new Error(`Vibe64 exec helper could not relink every unit in ${unitRoot}:\n${problems.join("\n")}`);
  }
}

// A staging temporary folder as its unit's start leaves it: a real folder, exactly 0700 (a folder made below a setgid
// parent would otherwise keep its setgid bit and share its group), emptied of every entry but those `keep` names, or
// left as it is unless `empty`. Something else in its place (a link the application planted) is removed, never followed.
// What cannot be removed (in a folder it made read-only, as Go's module downloads are) is said in the unit's log and
// never stops the start.
function stagingTemporaryFolder(folder, { empty = false, keep = () => false } = {}) {
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (found && !found.isDirectory()) rmSync(folder, { force: true });
  for (const entry of found?.isDirectory() && empty ? readdirSync(folder, { withFileTypes: true }) : []) {
    if (entry.isDirectory() && keep(entry.name)) continue;
    try {
      rmSync(path.join(folder, entry.name), { force: true, recursive: true });
    } catch (error) {
      process.stderr.write(`Vibe64 left what remains in the staging service's temporary folder ${folder}: ${error.message}\n`);
    }
  }
  makeDirectory(folder, 0o700);
  chmodSync(folder, 0o700);
}

// A staging service loads its environment as its own user at every start, so
// neither root nor systemd on root's behalf reads a file whose path that user
// controls. The start script then replaces this process, so nothing else stays
// running. Like every application's code it runs only while its area, where it
// works, is mounted nosuid: at every start, boot included, whatever systemd
// started first.
// `mountInfo` is the mount table it reads, /proc/self/mountinfo unless a test names its own.
function runStagingUnit(environmentFile = "", startScript = "", { mountInfo } = {}) {
  if (process.argv.length !== 5 || !path.isAbsolute(environmentFile) || !path.isAbsolute(startScript)) {
    throw new Error("Usage: vibe64-exec-helper run-staging-unit <environment-file> <start-script>");
  }
  assertStagingAreaNosuid(process.cwd(), mountInfo);
  const env = { ...process.env, ...readEnvironmentFile(environmentFile) };
  // The unit's own temporary folder, app/tmp/<its key>, beside the account's home in its area, made afresh as a private
  // /tmp is at each start: whatever the application left there goes, a link it planted removed, never followed. Only
  // that folder: app/tmp is made 0700 when missing and never emptied, so another unit's folder (its live sockets) stays.
  // A unit an earlier release installed names app/tmp itself: its start empties app/tmp but skips every unit's folder.
  // A unit that names another TMPDIR (one installed before, with TMPDIR=/tmp) starts as it did.
  const home = process.env.HOME || "";
  const app = path.dirname(home);
  const shared = path.join(app, "tmp");
  const temporaryFolder = process.env.TMPDIR || "";
  const ownFolder = path.dirname(temporaryFolder) === shared && STAGING_UNIT_TEMPORARY_KEY.test(path.basename(temporaryFolder));
  if (path.isAbsolute(home) && path.normalize(home) === home && path.basename(home) === "home" &&
    path.basename(app) === "app" && (ownFolder || temporaryFolder === shared)) {
    stagingTemporaryFolder(shared, { empty: !ownFolder, keep: (name) => STAGING_UNIT_TEMPORARY_KEY.test(name) });
    if (ownFolder) stagingTemporaryFolder(temporaryFolder, { empty: true });
    env.JAVA_TOOL_OPTIONS = javaTemporaryOptions(env);
  }
  process.execve(startScript, [startScript], env);
}

export {
  stagingJournalWindow,
  ensureManagedServiceProcessOwnership,
  handleStagingUnitOperation,
  handleManagedServiceOperation,
  installSystemdUnit,
  printStagingUnit,
  relinkSystemdUnits,
  restartManagedServiceUnit,
  runStagingUnit,
  stopManagedServiceUnit,
  stopStagingUnit
};
