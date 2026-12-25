// Beside the daemon's private state (editorPrivateState.js) and the editor's payload folder (helperPayload.js), two
// folders of the workspace hold what the editor alone may read, and both are the daemon's, as every session is, so
// every unit the helper starts for the daemon or a person keeps them out of view:
// - the workspace's own folder of the Staging area, where the editor hands each application its environment (its
//   Staging Env) and its start script, which the application runs as itself. Root's folders lead down to it and it is
//   root's (stagingAccounts.js), so no session can move it out of view;
// - the workspace's services folder, where each managed service (a database) keeps its administrator's password and
//   its data. It is the daemon's, below the daemon's own workspace folder, below root's managed root. Inside the unit
//   it is a mount point (below), which rename(2) refuses (EBUSY) from any path and in any namespace the unit makes, and
//   so is each folder bound back into it.
// Root makes each, where it is missing, before it starts a unit, so none starts while there is nothing to hide, which
// would let a session make the folder itself and keep it open.
//
// Every such unit sees the services folder as an empty, read-only folder (TemporaryFileSystem=) with only some of its
// folders bound back into it; below a folder hidden with InaccessiblePaths= nothing bound back could be reached. Only
// public Vibe64 itself and the host's helper settings, which root alone writes, name those folders, never a daemon's
// request:
// - the folders sessions use directly: public Vibe64's own OpenCode server keeps its database in `opencode`
//   (openCodeHostPreparation.js), and VIBE64_SESSION_SERVICE_FOLDERS names the host's (a project's SQLite database
//   lives in one, which its Preview, its tests and its agent's database tool open). Every execution for the daemon or a
//   person gets them back.
//   Of those, VIBE64_PROJECT_SERVICE_FOLDERS names the ones that hold a folder per project (a project's SQLite databases,
//   its speech credentials): a unit of a session (sessionView.js) does not get them back whole, only the folders of
//   the projects its own person has sessions in, which the editor names in its view; any other unit gets them whole.
// - VIBE64_MANAGED_SERVICE_FOLDERS: the folders of managed services (a database server's, with its administrator's
//   password and its data). A managed service's own unit gets back its own folder alone, and an operation the editor
//   runs for that service (its administration over its socket) gets it back by naming it.
// Anything else there no unit sees.
//
// The host's helper settings may also name folders of the workspace's own folder that hold what the editor alone may
// write (VIBE64_PRIVATE_WORKSPACE_FOLDERS: on a host, the execution controller's resource-state, whose records say which
// session ran which execution, and so whose journal a session's log reader may read). Every unit for the daemon or a
// person has each hidden (InaccessiblePaths=), a mount point there that rename(2) refuses; the workspace's own folder
// is below root's managed root, so nothing above it moves either.

import { closeSync, fstatSync, lstatSync } from "node:fs";
import path from "node:path";

import { helperSettings } from "./commandEnvironment.js";
import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { ensureOwnedFolders, openDirectoryBelow } from "./hostFiles.js";

const SERVICES_FOLDER = "services";
// The folder of the services folder where public Vibe64's OpenCode server, which runs in an execution, keeps its
// database (openCodeHostPreparation.js).
const OPENCODE_SERVICE_FOLDER = "opencode";
const SERVICE_FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function workspaceOf(owner = {}) {
  return workspaceFromDaemonUsername(safeUsername(owner.username));
}

/**
 * The folder staging accounts have their areas below, which only the host's helper settings name.
 * @param {Record<string, string>} [settings] the host's helper settings
 */
function stagingAreaRoot(settings = helperSettings()) {
  const configured = String(settings.VIBE64_STAGING_AREA_ROOT || "").trim();
  if (!path.isAbsolute(configured) || path.resolve(configured) !== configured || configured === "/") {
    throw new Error("This host's Vibe64 exec helper settings name no staging area (VIBE64_STAGING_AREA_ROOT).");
  }
  return configured;
}

/** Whether the host's helper settings name a staging area. */
function hostHasStagingArea(settings = helperSettings()) {
  return Boolean(String(settings.VIBE64_STAGING_AREA_ROOT || "").trim());
}

/**
 * The unit lines that hide the workspace's own folder of the Staging area, on a host that has one.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {Record<string, string>} settings the host's helper settings
 */
function stagingWorkspaceAreaLines(owner = {}, settings = {}) {
  if (!hostHasStagingArea(settings)) return [];
  return [`InaccessiblePaths=-${path.join(stagingAreaRoot(settings), workspaceOf(owner))}`];
}

/**
 * The unit lines that hide the workspace's private folders the host's helper settings name.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {Record<string, string>} settings the host's helper settings
 */
function privateWorkspaceFolderLines(owner = {}, settings = {}) {
  return serviceFolderSetting(settings, "VIBE64_PRIVATE_WORKSPACE_FOLDERS")
    .filter((name) => name !== SERVICES_FOLDER)
    .map((name) => `InaccessiblePaths=-${path.join(MANAGED_ROOT, workspaceOf(owner), name)}`);
}

function serviceFolderName(name = "") {
  if (typeof name !== "string" || !SERVICE_FOLDER_NAME.test(name)) {
    throw new Error("Vibe64 exec helper rejected a managed service folder name.");
  }
  return name;
}

function serviceFolderSetting(settings = {}, name = "") {
  const names = String(settings[name] || "").split(/\s+/u).filter(Boolean);
  for (const folder of names) {
    if (!SERVICE_FOLDER_NAME.test(folder)) {
      throw new Error(`This host's Vibe64 exec helper settings name an unsafe services folder in ${name}.`);
    }
  }
  return [...new Set(names)];
}

/**
 * The folders of the workspace's services folder that sessions use directly: OpenCode's, and those the host's helper
 * settings name.
 * @param {Record<string, string>} settings the host's helper settings
 */
function sessionServiceFolders(settings = {}) {
  return [...new Set([OPENCODE_SERVICE_FOLDER, ...serviceFolderSetting(settings, "VIBE64_SESSION_SERVICE_FOLDERS")])];
}

/**
 * The folders sessions use that hold one folder per project (VIBE64_PROJECT_SERVICE_FOLDERS, each one of
 * sessionServiceFolders): a unit of a session sees of each only its own person's projects' folders (sessionView.js).
 * @param {Record<string, string>} settings the host's helper settings
 */
function projectServiceFolders(settings = {}) {
  const shared = sessionServiceFolders(settings);
  const named = serviceFolderSetting(settings, "VIBE64_PROJECT_SERVICE_FOLDERS");
  for (const folder of named) {
    if (!shared.includes(folder)) {
      throw new Error(`This host's Vibe64 exec helper settings name ${folder} in VIBE64_PROJECT_SERVICE_FOLDERS, which is no ` +
        "folder sessions use (VIBE64_SESSION_SERVICE_FOLDERS).");
    }
  }
  return named;
}

/**
 * The folders of the workspace's services folder that managed services own, as the host's helper settings name them.
 * @param {Record<string, string>} settings the host's helper settings
 */
function managedServiceFolders(settings = {}) {
  return serviceFolderSetting(settings, "VIBE64_MANAGED_SERVICE_FOLDERS");
}

/**
 * The unit lines that keep the workspace's services folder from what a unit runs: an empty, read-only folder, with
 * `sessionFolders` and `serviceFolder` (each a folder directly below it) bound back into it, but for those in `walled`
 * (a unit of a session's: the folders holding a folder per project, of which its view binds back its own person's
 * projects' alone, sessionView.js).
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {{ serviceFolder?: string, sessionFolders?: string[], walled?: string[], managedRoot?: string }} [folders]
 */
function managedServicesLines(owner = {}, { serviceFolder = "", sessionFolders = [], walled = [], managedRoot = MANAGED_ROOT } = {}) {
  const services = path.join(managedRoot, workspaceOf(owner), SERVICES_FOLDER);
  const bound = [...new Set([...sessionFolders.filter((name) => !walled.includes(name)), ...(serviceFolder ? [serviceFolder] : [])])];
  return [
    `TemporaryFileSystem=${services}:ro`,
    ...bound.map((name) => `BindPaths=${path.join(services, serviceFolderName(name))}`)
  ];
}

/**
 * Root's check of the one service folder a unit gets back for its service: one the host's helper settings name
 * (`allowed`), a folder of the daemon's directly below the workspace's services folder, reached through real folders,
 * never a link.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {string} name
 * @param {string[]} allowed the folders the host's helper settings name for it
 */
function assertManagedServiceFolder(owner, name, allowed) {
  if (!allowed.includes(serviceFolderName(name))) {
    throw new Error(`Vibe64 exec helper refused the services folder ${name}: this host's helper settings name it for ` +
      "no managed service (VIBE64_MANAGED_SERVICE_FOLDERS).");
  }
  const descriptor = openDirectoryBelow(path.join(MANAGED_ROOT, workspaceOf(owner)), [SERVICES_FOLDER, name]);
  try {
    if (fstatSync(descriptor).uid !== owner.uid) {
      throw new Error(`Vibe64 exec helper refused the managed service folder ${name}: it is not the workspace daemon's.`);
    }
  } finally {
    closeSync(descriptor);
  }
  return name;
}

/**
 * Makes the workspace's services folder (the daemon's alone, 0700) and the folders sessions use there (`sessionFolders`,
 * in the services folder's group), where they are missing, never through a link, and refuses any as another account's.
 * Root runs it before it starts each unit for the daemon or a person, which binds them back and must find them.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 * @param {string[]} [sessionFolders]
 * @param {{ managedRoot?: string, parentUid?: number }} [options] the folder the workspaces are below and the one
 *   account that must own it, which only a test of another place names
 */
function ensureManagedServicesFolder(owner, gid, sessionFolders = [], { managedRoot = MANAGED_ROOT, parentUid = 0 } = {}) {
  const root = path.join(managedRoot, workspaceOf(owner));
  ensureOwnedFolders(root, [SERVICES_FOLDER], { gid, modes: [0o700], parentUid, uid: owner.uid });
  const servicesGid = lstatSync(path.join(root, SERVICES_FOLDER)).gid;
  for (const name of sessionFolders) {
    ensureOwnedFolders(root, [SERVICES_FOLDER, serviceFolderName(name)], { gid: servicesGid, modes: [0o700, 0o700], parentUid, uid: owner.uid });
  }
}

export {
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
};
