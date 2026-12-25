// What a unit of one person's session sees of the workspace's other sessions. Every session runs as the workspace
// daemon (docs/managed-session-filesystem-contract.md), so file modes keep no session from another: only the unit's
// mount namespace can. The sessions one person started are one another's (the owner's decision of 9 Dec 2026), so a
// unit of a session sees every session its own session's person started, and none of anyone else's:
// - each project's open sessions (projects/<project>/sessions/active) as an empty, read-only folder, with that person's
//   sessions bound back into it;
// - each folder of the workspace's session helpers (VIBE64_SESSION_HELPERS_ROOT/<workspace>/<group>: a session's
//   control files and its wrappers, one folder per session, and its pending uploads, one folder per session in a
//   folder per project) the same way;
// - the sessions' secrets folder (the values a person gives a session's secret questions, sessionSecrets.js) the same
//   way;
// - each other session's temporary folder that is there when the unit starts hidden (InaccessiblePaths=): they sit
//   directly in the workspace's temporary folder beside what every unit uses (the editor's sockets among them), which
//   no unit can have emptied.
// - each folder of the workspace's services folder that holds a folder per project (VIBE64_PROJECT_SERVICE_FOLDERS,
//   workspaceHiddenFolders.js: a project's SQLite databases, which SQLite journals beside each file, so only a folder
//   can be walled, and its speech credentials) is not bound back whole (managedExecution.js leaves it out): only the
//   folders the view names, those of the projects that person has sessions in, are bound back.
// A session made after the unit started, in a project whose open sessions' folder was there at its start, is in none of
// the folders bound back, so it stays out of view: a long-running unit (a Preview, a terminal) does not see a session
// its own person made after it, and a command, which starts a new unit each time, does. A project's open sessions'
// folder made after the unit started (a new project's first session) is not hidden in it, nor is a temporary folder
// made after it started, which holds no control.
//
// The editor names the sessions in its request (`sessionView`: the folders of each session of that person, from the
// session's trusted record of who made it); root checks that each folder is one of those places, never a link, and
// hides and binds back only those. A unit whose request names no view (the editor's own work, which belongs to no
// session, or an engine runtime serving every session) keeps the workspace's whole view.
// A bound-back folder is a mount point in the unit, which rename(2) refuses (EBUSY); the folders above it are root's
// empty read-only folders, and a mount a unit inherits cannot be lifted in a user namespace it makes (it is locked).
// Each folder hidden or emptied here is a mount point too, but the folders above it, up to the workspace's folder, are
// the daemon's, which every session is: a unit that renamed one (projects/<project>/sessions, say) would have its next
// unit hide a path where nothing is and read the other person's sessions where the rename put them. So each of those
// folders is bound onto itself in the unit (pinned, as the editor's private state's are, editorPrivateState.js), which
// rename(2) refuses the same way; the workspace's folder is below root's managed root, which no unit can write.

import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { relativePathParts } from "./hostFiles.js";
import { SESSION_SECRETS_FOLDER, SESSION_TEMP_FOLDER_NAME } from "./sessionSecrets.js";
import { projectServiceFolders } from "./workspaceHiddenFolders.js";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HELPER_KEY = /^[0-9a-f]{8,64}$/u;
// A person's open sessions in one workspace; a request naming more is refused rather than cut.
const SESSION_VIEW_LIMIT = 500;
const HELPER_FOLDER_LIMIT = 8;
// The projects' service folders a view names: a few per project, and a person's sessions are in at most one project each.
const SERVICE_FOLDER_LIMIT = SESSION_VIEW_LIMIT * 4;

function workspaceRoot(owner = {}, managedRoot = MANAGED_ROOT) {
  return path.join(managedRoot, workspaceFromDaemonUsername(safeUsername(owner.username)));
}

/**
 * The workspace's session helpers' folder, which the host's helper settings name (VIBE64_SESSION_HELPERS_ROOT, as
 * <root>/<workspace>), or "" on a host that names none.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {Record<string, string>} settings the host's helper settings
 */
function sessionHelpersFolder(owner = {}, settings = {}) {
  const configured = String(settings.VIBE64_SESSION_HELPERS_ROOT || "").trim();
  if (!configured) return "";
  if (!path.isAbsolute(configured) || path.resolve(configured) !== configured || configured === "/") {
    throw new Error("This host's Vibe64 exec helper settings name a VIBE64_SESSION_HELPERS_ROOT that is not an absolute, normalized folder.");
  }
  return path.join(configured, workspaceFromDaemonUsername(safeUsername(owner.username)));
}

function refuse(what) {
  return new Error(`Vibe64 exec helper refused a session view: ${what}.`);
}

function exactPath(value, what) {
  const text = typeof value === "string" ? value : "";
  if (!path.isAbsolute(text) || path.resolve(text) !== text) throw refuse(`${what} is not an absolute, normalized path`);
  return text;
}

// Each folder above the path, from `root` down, and the path itself, is a real folder, never a link.
function assertRealFolders(root, parts) {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let entry = null;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (!entry.isDirectory()) throw refuse(`${current} is not a folder`);
  }
}

function checkedSessionFolder(value, projectsRoot) {
  const folder = exactPath(value, "a session's folder");
  const parts = relativePathParts(projectsRoot, folder);
  if (parts.length !== 4 || parts[1] !== "sessions" || parts[2] !== "active" || !SAFE_NAME.test(parts[0]) ||
      !SAFE_NAME.test(parts[3])) {
    throw refuse(`${folder} is no open session's folder of this workspace`);
  }
  assertRealFolders(projectsRoot, parts);
  return folder;
}

function checkedHelperFolder(value, helpersRoot) {
  const folder = exactPath(value, "a session's helpers folder");
  const parts = helpersRoot ? relativePathParts(helpersRoot, folder) : [];
  // <group>/<session key> (a session's Git command helpers) or <group>/<project key>/<session key> (its uploads).
  if (parts.length < 2 || parts.length > 3 || !SAFE_NAME.test(parts[0]) || !parts.slice(1).every((key) => HELPER_KEY.test(key))) {
    throw refuse(`${folder} is no session's folder in this workspace's session helpers`);
  }
  assertRealFolders(helpersRoot, parts);
  return folder;
}

function checkedTempFolder(value, tempRoot) {
  if (value === undefined || value === "") return "";
  const folder = exactPath(value, "a session's temporary folder");
  if (path.dirname(folder) !== tempRoot || !SESSION_TEMP_FOLDER_NAME.test(path.basename(folder))) {
    throw refuse(`${folder} is no session's temporary folder of this workspace`);
  }
  return folder;
}

/**
 * One project's folder of a services folder that holds a folder per project: `<folder>/<project's folder>`, `folder`
 * one the host's helper settings name (projectServiceFolders), reached through real folders, never a link.
 */
function checkedServiceFolder(value, servicesRoot, walled) {
  const parts = typeof value === "string" ? value.split("/") : [];
  if (parts.length !== 2 || !walled.includes(parts[0]) || !SAFE_NAME.test(parts[1])) {
    throw refuse(`${JSON.stringify(String(value).slice(0, 200))} is no project's folder of a services folder this host walls ` +
      "(VIBE64_PROJECT_SERVICE_FOLDERS)");
  }
  assertRealFolders(servicesRoot, parts);
  return parts.join("/");
}

/**
 * Root's check of the session view a request names: `{ ownerSession, sessions: [{ folder, helpers, temp }],
 * serviceFolders: ["<folder>/<project's folder>"] }`, every session of the person who made the unit's session, that
 * session among them, and the projects' service folders of those sessions (checkedServiceFolder). Answers null when the
 * request names none.
 * @param {unknown} value the request's `sessionView`
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {{ settings?: Record<string, string>, managedRoot?: string }} [options]
 * @returns {{ ownerSession: boolean, sessions: { folder: string, helpers: string[], temp: string }[], serviceFolders: string[] } | null}
 */
function checkedSessionView(value, owner = {}, { settings = {}, managedRoot = MANAGED_ROOT } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw refuse("it is not an object");
  const sessions = Array.isArray(value.sessions) ? value.sessions : null;
  if (!sessions || sessions.length < 1 || sessions.length > SESSION_VIEW_LIMIT) {
    throw refuse(`it names between 1 and ${SESSION_VIEW_LIMIT} sessions, the unit's own among them`);
  }
  if (value.ownerSession !== undefined && typeof value.ownerSession !== "boolean") throw refuse("ownerSession is not true or false");
  const root = workspaceRoot(owner, managedRoot);
  const projectsRoot = path.join(root, "projects");
  const tempRoot = path.join(root, "tmp");
  const helpersRoot = sessionHelpersFolder(owner, settings);
  const serviceFolders = value.serviceFolders === undefined ? [] : value.serviceFolders;
  if (!Array.isArray(serviceFolders) || serviceFolders.length > SERVICE_FOLDER_LIMIT) {
    throw refuse(`its projects' service folders are not a list of at most ${SERVICE_FOLDER_LIMIT}`);
  }
  const walled = projectServiceFolders(settings);
  return {
    ownerSession: value.ownerSession === true,
    serviceFolders: [...new Set(serviceFolders.map((folder) => checkedServiceFolder(folder, path.join(root, "services"), walled)))],
    sessions: sessions.map((session) => {
      if (!session || typeof session !== "object") throw refuse("a session is not an object");
      const helpers = session.helpers === undefined ? [] : session.helpers;
      if (!Array.isArray(helpers) || helpers.length > HELPER_FOLDER_LIMIT) throw refuse("a session's helpers are not a short list");
      return {
        folder: checkedSessionFolder(session.folder, projectsRoot),
        helpers: helpers.map((helper) => checkedHelperFolder(helper, helpersRoot)),
        temp: checkedTempFolder(session.temp, tempRoot)
      };
    })
  };
}

// The real folders directly in `folder` (none when it is missing), never a link.
function foldersIn(folder, list) {
  try {
    return list(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

/**
 * The unit lines that keep every session another person made out of a unit of `view`'s person's session (see the top
 * of this file), with its own temporary folder `sessionTemp` in view. None without a view.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {ReturnType<typeof checkedSessionView>} view
 * @param {{ settings?: Record<string, string>, sessionTemp?: string, managedRoot?: string, list?: typeof readdirSync }} [options]
 */
function sessionViewLines(owner = {}, view = null, {
  settings = {},
  sessionTemp = "",
  managedRoot = MANAGED_ROOT,
  list = readdirSync
} = {}) {
  if (!view) return [];
  const root = workspaceRoot(owner, managedRoot);
  const projectsRoot = path.join(root, "projects");
  const tempRoot = path.join(root, "tmp");
  const helpersRoot = sessionHelpersFolder(owner, settings);
  const projects = foldersIn(projectsRoot, list).filter((name) => SAFE_NAME.test(name)).sort()
    .filter((project) => foldersIn(path.join(projectsRoot, project, "sessions"), list).includes("active"));
  const helperGroups = helpersRoot ? foldersIn(helpersRoot, list).filter((name) => SAFE_NAME.test(name)).sort() : [];
  // Pinned (the top of this file): the daemon's folders above each project's open sessions and above the session
  // helpers' groups. The workspace's tmp, above the sessions' temporary folders and secrets, every unit of the daemon's
  // pins already (helperPayload.js).
  const pinned = [
    ...(projects.length ? [projectsRoot] : []),
    ...projects.flatMap((project) => [path.join(projectsRoot, project), path.join(projectsRoot, project, "sessions")]),
    ...(helperGroups.length ? [helpersRoot] : [])
  ];
  const lines = [
    ...pinned.map((folder) => `BindPaths=-${folder}`),
    ...projects.map((project) => `TemporaryFileSystem=${path.join(projectsRoot, project, "sessions", "active")}:ro`),
    ...[...new Set(view.sessions.map((session) => session.folder))].map((folder) => `BindPaths=-${folder}`)
  ];
  if (helpersRoot) {
    lines.push(...helperGroups.map((group) => `TemporaryFileSystem=${path.join(helpersRoot, group)}:ro`));
    lines.push(...[...new Set(view.sessions.flatMap((session) => session.helpers))].map((folder) => `BindPaths=-${folder}`));
  }
  const ownTemps = new Set([...view.sessions.map((session) => session.temp), sessionTemp].filter(Boolean).map((folder) => path.basename(folder)));
  for (const name of foldersIn(tempRoot, list).filter((entry) => SESSION_TEMP_FOLDER_NAME.test(entry) && !ownTemps.has(entry)).sort()) {
    lines.push(`InaccessiblePaths=-${path.join(tempRoot, name)}`);
  }
  const secrets = path.join(tempRoot, SESSION_SECRETS_FOLDER);
  lines.push(`TemporaryFileSystem=${secrets}:ro`, ...[...ownTemps].sort().map((name) => `BindPaths=-${path.join(secrets, name)}`));
  // The services folder is an empty, read-only folder in every such unit (workspaceHiddenFolders.js), and a folder
  // holding one folder per project is not bound back whole under a view: only that person's projects' folders are.
  const services = path.join(root, "services");
  lines.push(...(view.serviceFolders || []).map((folder) => `BindPaths=-${path.join(services, folder)}`));
  return lines;
}

export { checkedSessionView, sessionHelpersFolder, sessionViewLines };
