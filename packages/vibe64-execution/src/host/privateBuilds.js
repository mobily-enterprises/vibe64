// The editor's private builds: one folder per build of what the owner approves (a Production's signed release), where
// the editor checks the approved commit out, the build job runs and leaves what it built, and the editor hashes it, so
// that nothing a session's command can write is read between the checkout and the hash. A workspace is one trust
// domain (its sessions may read one another's files and keys), but no session may change what its owner approves.
//
// Every unit of the daemon's or a person's has the private builds hidden, as the private state is; a build job, a job
// whose request names one build folder (`buildFolder`, which only the editor's own requests carry, the editor deciding
// which of its operations are builds), sees that folder alone of them, writable, with its temporary folder there
// (TMPDIR), and no other build's. Root checks the folder at each start: one folder directly in the workspace's private
// builds, a plain folder of the daemon's with a plain `tmp` folder of the daemon's in it, never through a link.
//
// Where they are: in the private state (editor-private/builds), unless the host's helper settings name a root of their
// own, VIBE64_PRIVATE_BUILDS_ROOT, as <root>/<workspace>: a host whose homes do not start programs keeps them where
// programs start. Such a root, and every folder above it, is root's alone (no link, no group or other write), so no
// session can move the workspace's folder out of its next unit's view, and the workspace's folder is the daemon's.
// The editor reads the same settings to make its build folders (privateBuildsFolder), so both name one place.

import { lstatSync } from "node:fs";
import path from "node:path";

import { helperSettings } from "./commandEnvironment.js";
import { EDITOR_PRIVATE_STATE_FOLDER, editorPrivateStateRoot } from "./editorPrivateState.js";
import { safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { canonicalPath, relativePathParts } from "./hostFiles.js";

/** The private builds' folder in the private state, where a host names no root of its own. */
const PRIVATE_BUILDS_FOLDER = "builds";
/** The host's helper setting naming a root of their own: <root>/<workspace>. */
const PRIVATE_BUILDS_ROOT_SETTING = "VIBE64_PRIVATE_BUILDS_ROOT";
/** One build's folder's name. */
const PRIVATE_BUILD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** The build's temporary folder in its folder, its job's TMPDIR. */
const PRIVATE_BUILD_TEMPORARY_FOLDER = "tmp";

function plainFolder(folder) {
  return path.isAbsolute(folder) && path.resolve(folder) === folder && folder !== "/" && !/[\r\n\s"\\]/u.test(folder);
}

/**
 * The workspace's private builds folder: <stateRoot>/editor-private/builds, or <root>/<workspace> where the host's
 * helper settings name VIBE64_PRIVATE_BUILDS_ROOT. The editor and root both read it here.
 * @param {{ stateRoot: string, username: string, settings?: Record<string, string> }} input the daemon's state root
 *   (~/.local/state/vibe64) and its username
 */
function privateBuildsFolder({ stateRoot, username, settings = helperSettings() }) {
  const configured = String(settings[PRIVATE_BUILDS_ROOT_SETTING] || "").trim();
  if (!configured) {
    if (!plainFolder(String(stateRoot || ""))) throw new Error("The private builds need the workspace daemon's state root.");
    return path.join(stateRoot, EDITOR_PRIVATE_STATE_FOLDER, PRIVATE_BUILDS_FOLDER);
  }
  if (!plainFolder(configured)) {
    throw new Error(`This host's Vibe64 exec helper settings name a ${PRIVATE_BUILDS_ROOT_SETTING} that is not an absolute, ` +
      "normalized folder other than /.");
  }
  const workspace = workspaceFromDaemonUsername(safeUsername(username));
  if (!PRIVATE_BUILD_NAME.test(workspace)) throw new Error("The private builds need the workspace's name.");
  return path.join(configured, workspace);
}

/** The daemon's private builds folder, as root reads it. @param {{ home?: string, username: string }} owner */
function daemonPrivateBuildsFolder(owner, settings) {
  return privateBuildsFolder({ stateRoot: path.dirname(editorPrivateStateRoot(owner)), username: owner.username, settings });
}

/**
 * Refuses a folder, or one above it, that is a link or that anyone but root could change. One not made yet (a host's
 * setup makes the root after its settings name it) is no refusal: only root can make it below folders only root can
 * change, which are checked. @param {string} folder
 */
function assertRootsAlone(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info && current !== "/") continue;
    if (!info || info.isSymbolicLink() || !info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error(`Vibe64 exec helper refused the private builds' root: ${current} is not a folder only root can change.`);
    }
    if (current === "/") return;
  }
}

/** Refuses anything at `folder` but a plain folder of the daemon's. @param {string} folder @param {string} what */
function assertDaemonFolder(folder, owner, what) {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.uid !== owner.uid) {
    throw new Error(`Vibe64 exec helper refused the build folder: ${what} ${folder} is not a plain folder of the workspace daemon's.`);
  }
}

/**
 * The build folder a request names, checked: only the daemon's own job names one, as one folder directly in the
 * workspace's private builds folder, a plain folder of the daemon's holding a plain `tmp` folder of the daemon's.
 * @param {{ home?: string, uid: number, username: string }} owner the workspace daemon's account
 * @param {unknown} folder the request's `buildFolder`
 * @param {{ kind: string, settings: Record<string, string>, stagingAccount: unknown, targetUser: { username: string } }} unit
 * @returns {string}
 */
function checkedPrivateBuildFolder(owner, folder, { kind, settings, stagingAccount, targetUser }) {
  if (kind !== "job" || stagingAccount || targetUser.username !== owner.username) {
    throw new Error("A private build folder belongs only to the workspace daemon's own build jobs.");
  }
  const builds = daemonPrivateBuildsFolder(owner, settings);
  if (typeof folder !== "string" || !plainFolder(folder) || path.dirname(folder) !== builds ||
      !PRIVATE_BUILD_NAME.test(path.basename(folder))) {
    throw new Error("Vibe64 exec helper rejected a build folder that is not one folder of the workspace's private builds.");
  }
  if (!relativePathParts(editorPrivateStateRoot(owner), builds).length) assertRootsAlone(path.dirname(builds));
  assertDaemonFolder(builds, owner, "the private builds folder");
  assertDaemonFolder(folder, owner, "its folder");
  assertDaemonFolder(path.join(folder, PRIVATE_BUILD_TEMPORARY_FOLDER), owner, "its temporary folder");
  return folder;
}

/**
 * A build job's working folder: its build folder or a folder in it, read through any link, or the refusal.
 * @param {unknown} cwd the request's @param {string} buildFolder its checked build folder
 */
function privateBuildCwd(cwd, buildFolder) {
  const asked = String(cwd || "").trim();
  let resolved = "";
  try {
    resolved = asked && path.isAbsolute(asked) ? canonicalPath(asked) : "";
  } catch {
    // A folder that isn't there is in no build folder.
  }
  if (!resolved || (resolved !== buildFolder && !relativePathParts(buildFolder, resolved).length)) {
    throw new Error("Vibe64 exec helper rejected a build job whose working folder is not in its build folder.");
  }
  return resolved;
}

/**
 * The unit lines of the private builds for one unit: `bound`, what the unit gets back of the private state, where the
 * builds are in it (editorPrivateStateUnitLines binds it into its empty private state), and `lines`, those of a root of
 * their own: a build job sees its own build folder alone there, writable; every other unit sees none of it.
 * @param {{ home?: string, uid: number, username: string }} owner the workspace daemon's account
 * @param {{ buildFolder?: string, settings: Record<string, string> }} unit its checked build folder, if it is a build
 * @returns {{ bound: string[], lines: string[] }}
 */
function privateBuildsUnitLines(owner, { buildFolder = "", settings }) {
  const builds = daemonPrivateBuildsFolder(owner, settings);
  const own = buildFolder ? [`BindPaths=${buildFolder}`] : [];
  if (relativePathParts(editorPrivateStateRoot(owner), builds).length) return { bound: own, lines: [] };
  assertRootsAlone(path.dirname(builds));
  if (lstatSync(builds, { throwIfNoEntry: false })) assertDaemonFolder(builds, owner, "the private builds folder");
  return { bound: [], lines: buildFolder ? [`TemporaryFileSystem=${builds}:ro`, ...own] : [`InaccessiblePaths=-${builds}`] };
}

export {
  checkedPrivateBuildFolder,
  PRIVATE_BUILD_NAME,
  PRIVATE_BUILD_TEMPORARY_FOLDER,
  PRIVATE_BUILDS_FOLDER,
  PRIVATE_BUILDS_ROOT_SETTING,
  privateBuildCwd,
  privateBuildsFolder,
  privateBuildsUnitLines
};
