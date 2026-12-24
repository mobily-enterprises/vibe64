// The systemd units the helper writes: their names, paths, account and sandbox lines, and the unit files of
// deployment and managed services.

import { existsSync } from "node:fs";
import path from "node:path";

import {
  DAEMON_USERNAME_PREFIX,
  HOST_SETTINGS_ROOT,
  safeUsername,
  VIBE64_GROUP,
  workspaceFromDaemonUsername,
  workspaceTempRoot
} from "./hostAccounts.js";
import { editorPrivateStateLines } from "./editorPrivateState.js";
import { managedExecutionPayloadFolderLines } from "./helperPayload.js";
import { canonicalPath, relativePathParts } from "./hostFiles.js";
import { personWorkspaceName } from "./personRegistry.js";
import { helperSystemdUnitRoot, RUNTIME_PACK_ROOT_ENV } from "./hostSettings.js";
import { managedServicesLines, privateWorkspaceFolderLines, stagingWorkspaceAreaLines } from "./workspaceHiddenFolders.js";
import { sessionSecretsLines } from "./sessionSecrets.js";

// The host provider's runtime folder: where the agent of the provider that made the machine hands the editor's own
// service what it alone may read, credentials among them, as files of the workspace's own account, which every agent,
// terminal and Preview (a project's own code and its packages) runs as. Every unit the helper starts hides it
// (InaccessiblePaths=), whichever account it runs as, so file modes are not all that stands between them. It hides the
// folder, not its files, since the provider replaces them while units run; the leading "-" lets a unit start on a host
// without one.
const HOST_PROVIDER_RUNTIME_LINE = "InaccessiblePaths=-/run/mobilynet";
// No core dump of a unit's processes: systemd-coredump skips a process whose core limit is 0.
const NO_CORE_DUMP_LINE = "LimitCORE=0";

// A person's or the daemon's execution runs as a member of the shared group;
// an application's only as itself, inside its sandbox, where its area and its
// receipt are all it may write.
//
// A person's or the daemon's execution also runs in a process space of its own (PrivatePIDs=, systemd 257 on): every
// session runs as the daemon, so the kernel let one session's commands, agents and Previews list another's processes
// (`ps`, /proc: their command lines and environments) and signal them. Its runner is that space's init, and its /proc
// lists that space alone; the editor, outside every unit, still reaches each process by the host's pid. When the
// runner ends, the kernel ends every process left there (runManagedExecutionPayload). An application's own commands
// and staging service keep the host's: their account is theirs alone and ProtectProc=invisible already hides every
// other account's processes, and a Staging login enters its service through its main process. So does a managed
// service, whose unit may fork (systemd refuses PrivatePIDs= with Type=forking) and whose PID file's process the
// helper signals by the host's pid (managedServiceUnit).
//
// Nor does any of them leave a core dump (NO_CORE_DUMP_LINE): a host that collects them (systemd-coredump) keeps each
// readable by the process's own account, which every session runs as, and a dump holds what the process held, a
// session's given values or another program's keys among them.
function accountUnitLines(targetUser = {}, { receiptRoot = "", sandboxAllowances = [] } = {}) {
  if (!targetUser.stagingAccount) {
    return [
      `User=${targetUser.username}`,
      `Group=${VIBE64_GROUP}`,
      "SupplementaryGroups=nix-users",
      "UMask=0007",
      HOST_PROVIDER_RUNTIME_LINE,
      "PrivatePIDs=yes",
      NO_CORE_DUMP_LINE
    ];
  }
  return [
    `User=${targetUser.username}`,
    `Group=${targetUser.username}`,
    "UMask=0077",
    ...stagingSandboxLines(targetUser.stagingAccount, [receiptRoot], sandboxAllowances)
  ];
}

function stagingUnitPort(value) {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Vibe64 exec helper rejected a staging service port.");
  }
  return port;
}

// What an application's commands and staging service run inside: its own area
// is all they may write, they never gain privileges, and they see no other
// user's processes, homes, temporary or shared-memory files, devices or System
// V IPC, nor the kernel's settings. They use only internet, local and netlink sockets (Node's
// os.networkInterfaces() needs netlink) and the system calls of an ordinary
// service; any other call fails with EPERM rather than killing the process.
// A set-user-ID or set-group-ID file they make does nothing: host setup mounts
// the staging area nosuid,nodev, which the helper requires before any
// application code runs (assertStagingAreaNosuid), so the kernel ignores
// those bits there for every process on the host; their private /tmp and
// /var/tmp, /dev/shm and receipt in /run are nosuid too. There is no
// RestrictSUIDSGID=: under it systemd refuses openat2() with ENOSYS, since it
// cannot see the mode inside struct open_how, and GNU tar makes every file and
// folder it unpacks with openat2(), so tar and dpkg-deb could unpack nothing.
//
// A release whose Deployment section says `Sandbox allows:` gets more, and only
// on a host whose owner lists the allowance (stagingSandboxAllowances):
// - `gvisor` lets its code start gVisor's rootless runsc, which makes its own
//   user, mount, PID, IPC, UTS and network namespaces, mounts inside them and
//   traces its own subprocesses (systrap);
// - `fuse` lets it mount a FUSE file system inside a user and mount namespace
//   of its own, through the host's /dev/fuse.
// Neither weakens anything above: inside a user namespace a process holds
// capabilities only over what that namespace owns, the mounts it inherits are
// locked (so ProtectSystem=, InaccessiblePaths= and ReadWritePaths= hold), its
// files keep their real owner outside, and it can trace only its own processes.
const STAGING_SANDBOX_ALLOWANCES = Object.freeze({
  fuse: Object.freeze({
    devices: Object.freeze(["/dev/fuse"]),
    namespaces: Object.freeze(["user", "mnt"]),
    systemCalls: Object.freeze(["@mount"])
  }),
  gvisor: Object.freeze({
    devices: Object.freeze([]),
    namespaces: Object.freeze(["user", "mnt", "pid", "ipc", "uts", "net"]),
    systemCalls: Object.freeze(["@mount", "ptrace"])
  })
});
const NAMESPACE_ORDER = Object.freeze(["user", "mnt", "pid", "ipc", "uts", "net"]);

function stagingSandboxAllowanceLines(allowances = []) {
  const profiles = allowances.map((name) => {
    const profile = STAGING_SANDBOX_ALLOWANCES[name];
    if (!profile) {
      throw new Error("Vibe64 exec helper rejected an unknown staging sandbox allowance.");
    }
    return profile;
  });
  const devices = [...new Set(profiles.flatMap((profile) => profile.devices))];
  const namespaces = new Set(profiles.flatMap((profile) => profile.namespaces));
  const systemCalls = [...new Set(profiles.flatMap((profile) => profile.systemCalls))];
  return {
    devices: devices.flatMap((device) => [`DeviceAllow=${device} rw`, `BindPaths=${device}`]),
    namespaces: namespaces.size > 0
      ? `RestrictNamespaces=${NAMESPACE_ORDER.filter((name) => namespaces.has(name)).join(" ")}`
      : "RestrictNamespaces=yes",
    systemCalls: ["SystemCallFilter=@system-service", ...systemCalls].join(" ")
  };
}

function stagingSandboxLines(identity = {}, writablePaths = [], allowances = []) {
  const allowed = stagingSandboxAllowanceLines(allowances);
  return [
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    ...allowed.devices,
    "PrivateIPC=yes",
    "TemporaryFileSystem=/dev/shm:mode=1777,nosuid,nodev",
    "ProtectSystem=strict",
    `ReadWritePaths=${[identity.appRoot, identity.databaseRoot, ...writablePaths.filter(Boolean)]
      .map(systemdUnitSafeValue).join(" ")}`,
    "ProtectHome=yes",
    "ProtectProc=invisible",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    allowed.namespaces,
    "LockPersonality=yes",
    "CapabilityBoundingSet=",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK",
    "SystemCallArchitectures=native",
    allowed.systemCalls,
    "SystemCallErrorNumber=EPERM",
    // The host's own settings, people and applications are no business of a
    // project's code, though some of those files are readable by every account;
    // nor is the host provider's runtime folder.
    `InaccessiblePaths=${HOST_SETTINGS_ROOT}`,
    HOST_PROVIDER_RUNTIME_LINE
  ];
}

function assertSafeManagedServicePath(candidatePath = "", owner = {}, label = "path") {
  const resolved = resolveAllowedManagedServicePath(candidatePath, owner);
  if (!existsSync(resolved)) {
    throw new Error(`Vibe64 managed service ${label} does not exist.`);
  }
  return resolved;
}

function managedServiceRoot(owner = {}) {
  const username = safeUsername(owner.username);
  const workspace = workspaceFromDaemonUsername(username);
  if (!workspace) {
    throw new Error("Vibe64 exec helper could not resolve the managed service workspace.");
  }
  return path.join("/var/lib/vibe64", workspace, "services");
}

function resolveAllowedManagedServicePath(candidatePath = "", owner = {}) {
  const normalized = String(candidatePath || "").trim();
  if (!normalized) {
    throw new Error("Vibe64 exec helper rejected an empty managed service path.");
  }
  const resolved = canonicalPath(normalized, { allowMissingLeaf: true });
  if (relativePathParts(canonicalPath(managedServiceRoot(owner)), resolved).length > 0) {
    return resolved;
  }
  throw new Error("Vibe64 exec helper rejected a managed service path outside the workspace service root.");
}

// A staging service unit of the calling daemon's own workspace; no daemon
// installs, stops, removes or reads another workspace's.
function assertValidStagingUnitName(unitName = "", owner = {}) {
  const normalized = String(unitName || "").trim();
  const workspace = workspaceFromDaemonUsername(safeUsername(owner.username));
  if (
    !owner.username?.startsWith(DAEMON_USERNAME_PREFIX) ||
    !normalized.startsWith(`vibe64-staging-${workspace}-`) ||
    !normalized.endsWith(".service") ||
    !/^[A-Za-z0-9_.@:-]+$/u.test(normalized) ||
    normalized.includes("/") ||
    normalized.includes("..")
  ) {
    throw new Error("Vibe64 exec helper rejected an unsafe staging unit name.");
  }
  return normalized;
}

function assertValidManagedServiceUnitName(unitName = "", owner = {}) {
  const normalized = String(unitName || "").trim();
  const workspace = path.basename(path.dirname(managedServiceRoot(owner)));
  if (
    !normalized.startsWith(`vibe64-managed-${workspace}-`) ||
    !normalized.endsWith(".service") ||
    !/^[A-Za-z0-9_.@:-]+$/u.test(normalized) ||
    normalized.includes("/") ||
    normalized.includes("..")
  ) {
    throw new Error("Vibe64 exec helper rejected an unsafe managed service unit name.");
  }
  return normalized;
}

function assertValidManagedServiceProcessModel(value = "") {
  const processModel = String(value || "").trim();
  if (processModel !== "forking" && processModel !== "simple") {
    throw new Error("Vibe64 exec helper rejected an unsupported managed service process model.");
  }
  return processModel;
}

function systemdUnitPath(unitName = "", owner = {}, unitRoot = helperSystemdUnitRoot()) {
  return path.join(unitRoot, assertValidStagingUnitName(unitName, owner));
}

function managedSystemdUnitPath(unitName = "", owner = {}, unitRoot = helperSystemdUnitRoot()) {
  return path.join(unitRoot, assertValidManagedServiceUnitName(unitName, owner));
}

// A managed service runs as the daemon, without the daemon's private state (whose folders it cannot move, either),
// the editor's payload folder, the workspace's Staging area, any other service's folder or the host provider's runtime
// folder: of the workspace's services folder it sees its own folder alone (workspaceHiddenFolders.js).
function serviceAccountUnitLines(owner = {}, { serviceFolder = "", settings = {} } = {}) {
  return [
    `User=${systemdUnitSafeValue(owner.username)}`,
    `Group=${VIBE64_GROUP}`,
    "SupplementaryGroups=nix-users",
    "UMask=0007",
    ...editorPrivateStateLines(owner),
    ...managedExecutionPayloadFolderLines(owner),
    ...stagingWorkspaceAreaLines(owner, settings),
    ...managedServicesLines(owner, { serviceFolder }),
    ...privateWorkspaceFolderLines(owner, settings),
    ...sessionSecretsLines(owner),
    HOST_PROVIDER_RUNTIME_LINE,
    NO_CORE_DUMP_LINE
  ];
}

// The one folder directly below the workspace's services folder that all of a managed service's paths lie in: the
// folder its unit alone gets back. A service whose paths name the services folder itself, or two folders, has none.
function managedServiceFolder(owner = {}, paths = [], root = canonicalPath(managedServiceRoot(owner))) {
  const folders = new Set(paths.filter(Boolean).map((candidate) => relativePathParts(root, candidate)[0] || ""));
  const [folder = ""] = folders;
  if (folders.size !== 1 || !folder) {
    throw new Error("Vibe64 exec helper rejected a managed service whose paths are not all in one folder of its own " +
      "below the workspace's services folder.");
  }
  return folder;
}

function serviceResourceUnitLines(owner = {}) {
  const workspace = personWorkspaceName(workspaceFromDaemonUsername(safeUsername(owner.username)));
  return [
    `Slice=vibe64-${workspace}-work.slice`,
    "MemoryAccounting=yes",
    "IOAccounting=yes",
    "TasksAccounting=yes",
    "KillMode=control-group",
    "OOMPolicy=stop"
  ];
}

// What a unit's command starts under so that nothing it runs ever gains privileges: no setuid program, sudo included,
// lifts it above its own user. Every execution's runner, managed service and staging service starts under it, the
// daemon's own included: the daemon's sudo rule names this helper, and its executions (an agent's commands, its
// assistant, Preview, a browser, a capture) and the start scripts of its managed services are the daemon's to change,
// so without it they could reach the helper and start work outside their own unit. setpriv sets it itself, because a
// unit's NoNewPrivileges= can be switched off by a systemd drop-in (Incus containers ship one), and execs the command,
// which stays the unit's MainPID.
const NO_NEW_PRIVILEGES_COMMAND = Object.freeze(["/usr/bin/setpriv", "--no-new-privs", "--"]);

// The line of a unit that names its runtime pack folder; a staging login reads it back from the unit.
const RUNTIME_PACK_ROOT_UNIT_LINE = `Environment=${RUNTIME_PACK_ROOT_ENV}=`;

// What a release or managed service starts with beside its own Env: the PATH the host's helper settings name and, when
// they name the runtime packs that PATH's tool wrappers come from, their folder, by which those wrappers find their
// packs (helperRuntimePackRoot). Without it a wrapper looks in its own default folder, which may not be this host's.
function serviceEnvironmentLines({ runtimePackRoot = "", servicePath = "" } = {}) {
  return [
    `Environment=PATH=${systemdUnitSafeValue(servicePath)}`,
    ...(runtimePackRoot ? [`${RUNTIME_PACK_ROOT_UNIT_LINE}${systemdUnitSafeValue(runtimePackRoot)}`] : [])
  ];
}

// A staging unit's own temporary folder: app/tmp/<the first 8 of its name's key>, so each unit of a multi-service
// release has its own, which only its own start empties (runStagingUnit). Sockets live below it, and a socket's path
// holds at most 107 bytes, so the folder adds only 13 to the app root; installing a unit whose folder another unit of
// the same application already has is refused (assertStagingUnitClaim).
const STAGING_UNIT_KEY = /-([a-f0-9]{12})\.service$/u;
const STAGING_UNIT_TEMPORARY_KEY = /^[a-f0-9]{8}$/u;

function stagingUnitTemporaryKey(unitName = "") {
  const key = STAGING_UNIT_KEY.exec(String(unitName))?.[1];
  if (!key) throw new Error(`${unitName} is no staging unit name: it ends with its 12-character key.`);
  return key.slice(0, 8);
}

function stagingUnitTemporaryFolder(appRoot = "", unitName = "") {
  return path.join(appRoot, "tmp", stagingUnitTemporaryKey(unitName));
}

function stagingUnitFile({
  environmentFile = "",
  helperPath = "",
  loopbackPort = 0,
  owner = {},
  requiredUnits = [],
  runtimePackRoot = "",
  sandboxAllowances = [],
  servicePath = "",
  startScript = "",
  unitName = "",
  user = {},
  workingDirectory = ""
} = {}) {
  const dependencies = Array.isArray(requiredUnits) ? requiredUnits : [];
  return [
    "[Unit]",
    `Description=Vibe64 staging service ${unitName}`,
    `After=${["network-online.target", ...dependencies].join(" ")}`,
    "Wants=network-online.target",
    ...(dependencies.length > 0 ? [`Requires=${dependencies.join(" ")}`] : []),
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    ...accountUnitLines(user, { sandboxAllowances }),
    ...serviceResourceUnitLines(owner),
    // It may listen on its own loopback port and nowhere else, so it can never
    // take over another service's port while that service is down. UDP stays
    // open: a UDP client (Node's dgram, for StatsD or syslog) binds before it
    // sends, often to port 0, which no port rule names, and no host service
    // listens on an unprivileged UDP port.
    `SocketBindAllow=tcp:${stagingUnitPort(loopbackPort)}`,
    "SocketBindAllow=udp",
    "SocketBindDeny=any",
    `WorkingDirectory=${systemdUnitSafeValue(workingDirectory)}`,
    ...serviceEnvironmentLines({ runtimePackRoot, servicePath }),
    // Its own temporary folder in its area, beside its home: /tmp, its private one included, may be noexec, so tools
    // that start programs they unpack there would fail. runStagingUnit makes it afresh at every start, and no other
    // unit's start touches it.
    `Environment=TMPDIR=${systemdUnitSafeValue(stagingUnitTemporaryFolder(user.stagingAccount.appRoot, unitName))}`,
    // The service's own user loads its environment at every start; see runStagingUnit.
    `ExecStart=${NO_NEW_PRIVILEGES_COMMAND.join(" ")} ${systemdUnitSafeValue(helperPath)} run-staging-unit "${systemdUnitSafeValue(environmentFile)}" "${systemdUnitSafeValue(startScript)}"`,
    "Restart=always",
    "RestartSec=3",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=30",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    ""
  ].join("\n");
}

function managedServiceUnit({
  owner = {},
  pidFile = "",
  processModel = "simple",
  runtimePackRoot = "",
  serviceFolder = "",
  servicePath = "",
  settings = {},
  startScript = "",
  unitName = "",
  workingDirectory = ""
} = {}) {
  const normalizedProcessModel = assertValidManagedServiceProcessModel(processModel);
  return [
    "[Unit]",
    `Description=Vibe64 managed service ${unitName}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `Type=${normalizedProcessModel}`,
    ...serviceAccountUnitLines(owner, { serviceFolder, settings }),
    ...serviceResourceUnitLines(owner),
    `WorkingDirectory=${systemdUnitSafeValue(workingDirectory)}`,
    ...serviceEnvironmentLines({ runtimePackRoot, servicePath }),
    `Environment=TMPDIR=${systemdUnitSafeValue(workspaceTempRoot(owner.username))}`,
    `ExecStart=${NO_NEW_PRIVILEGES_COMMAND.join(" ")} ${systemdUnitSafeValue(startScript)}`,
    ...(normalizedProcessModel === "forking" ? [`PIDFile=${systemdUnitSafeValue(pidFile)}`] : []),
    "Restart=on-failure",
    "RestartSec=3",
    "TimeoutStartSec=90",
    "TimeoutStopSec=30",
    ""
  ].join("\n");
}

// systemd expands % specifiers in every setting these values go into, and splits ReadWritePaths=, Environment= and an
// unquoted ExecStart= at whitespace, so a value holding either would reach it as another value: it is refused, naming it.
function systemdUnitSafeValue(value = "") {
  const text = String(value || "").trim();
  if (!text || /[\r\n]/u.test(text)) {
    throw new Error("Vibe64 exec helper rejected an unsafe systemd value.");
  }
  if (/[\s%]/u.test(text)) {
    throw new Error(`Vibe64 exec helper rejected the systemd unit value ${JSON.stringify(text)}: a unit's paths and ` +
      "settings may hold no whitespace or %. Rename the folder (a Deployment's Workdir, say) without them.");
  }
  return text.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

export {
  accountUnitLines,
  HOST_PROVIDER_RUNTIME_LINE,
  NO_NEW_PRIVILEGES_COMMAND,
  RUNTIME_PACK_ROOT_UNIT_LINE,
  STAGING_SANDBOX_ALLOWANCES,
  stagingSandboxLines,
  assertSafeManagedServicePath,
  assertValidStagingUnitName,
  assertValidManagedServiceProcessModel,
  assertValidManagedServiceUnitName,
  STAGING_UNIT_TEMPORARY_KEY,
  stagingUnitFile,
  stagingUnitTemporaryFolder,
  stagingUnitTemporaryKey,
  managedServiceFolder,
  managedServiceUnit,
  managedSystemdUnitPath,
  stagingUnitPort,
  resolveAllowedManagedServicePath,
  systemdUnitPath
};
