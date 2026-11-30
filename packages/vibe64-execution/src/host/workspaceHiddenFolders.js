// Beside the daemon's private state (editorPrivateState.js) and the editor's payload folder (helperPayload.js), two
// folders of the workspace hold what the editor alone may read, and both are the daemon's, as every session is, so
// every unit the helper starts for the daemon or a person keeps them out of view:
// - the workspace's own folder of the Staging area, where the editor hands each application its environment (its
//   Staging Env) and its start script, which the application runs as itself. Root's folders lead down to it and it is
//   root's (stagingAccounts.js), so no session can move it out of view;
// - the workspace's services folder, where each managed service (a database) keeps its administrator's password and
//   its data. It is the daemon's, below the daemon's own workspace folder, below root's managed root. Hidden, it is a
//   mount point inside the unit, which rename(2) refuses (EBUSY) from any path and in any namespace the unit makes.
// Root makes each, where it is missing, before it starts a unit, so none starts while there is nothing to hide, which
// would let a session make the folder itself and keep it open.
//
// A managed service's own unit, and an execution the editor runs for one service (its administration over its socket,
// a SQLite database's operation), sees that one service's folder and nothing else there: the services folder is an
// empty, read-only folder in that unit (TemporaryFileSystem=), with that one folder bound back into it. Below a folder
// hidden with InaccessiblePaths= nothing can be bound back: systemd binds it, but no one can reach it there.

import { closeSync, fstatSync } from "node:fs";
import path from "node:path";

import { helperSettings } from "./commandEnvironment.js";
import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { ensureOwnedFolders, openDirectoryBelow } from "./hostFiles.js";

const SERVICES_FOLDER = "services";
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

function serviceFolderName(name = "") {
  if (typeof name !== "string" || !SERVICE_FOLDER_NAME.test(name)) {
    throw new Error("Vibe64 exec helper rejected a managed service folder name.");
  }
  return name;
}

/**
 * The unit lines that keep the workspace's managed services' folders from what a unit runs: the services folder
 * hidden, or, for a unit of one service (`serviceFolder`, a folder directly below it), an empty read-only folder with
 * that one folder bound back into it.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {string} [serviceFolder]
 */
function managedServicesLines(owner = {}, serviceFolder = "") {
  const services = path.join(MANAGED_ROOT, workspaceOf(owner), SERVICES_FOLDER);
  if (!serviceFolder) return [`InaccessiblePaths=-${services}`];
  return [`TemporaryFileSystem=${services}:ro`, `BindPaths=${path.join(services, serviceFolderName(serviceFolder))}`];
}

/**
 * Root's check of the one service folder a unit gets back: a folder of the daemon's, directly below the workspace's
 * services folder, reached through real folders, never a link.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {string} name
 */
function assertManagedServiceFolder(owner, name) {
  const descriptor = openDirectoryBelow(path.join(MANAGED_ROOT, workspaceOf(owner)), [SERVICES_FOLDER, serviceFolderName(name)]);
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
 * Makes the workspace's services folder (the daemon's alone, 0700) where it is missing, never through a link, and
 * refuses it as another account's. Root runs it before it starts each unit for the daemon or a person.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 */
function ensureManagedServicesFolder(owner, gid) {
  ensureOwnedFolders(path.join(MANAGED_ROOT, workspaceOf(owner)), [SERVICES_FOLDER], { gid, modes: [0o700], uid: owner.uid });
}

export {
  assertManagedServiceFolder,
  ensureManagedServicesFolder,
  hostHasStagingArea,
  managedServicesLines,
  stagingAreaRoot,
  stagingWorkspaceAreaLines
};
