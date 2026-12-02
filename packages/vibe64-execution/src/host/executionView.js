// What an execution sees of the workspace daemon's state when the editor names its view: its own session's and
// project's folders, the shared tools, and nothing else of the daemon's home, the workspace's folders or the session
// helpers' folder.
//
// Every session runs as the workspace's daemon, so every file of the daemon's is every session's to read, whatever its
// mode, unless the unit's own view of the filesystem leaves it out. Hiding the private parts one by one
// (InaccessiblePaths=) left everything not named in reach: every project's sources and records, every session's
// temporary folder and attachments, the engines' homes and sign-ins, the publishing keys, the Preview exchange secret.
// So the unit of an execution whose request names a view (an AI's command, a Preview, an output target, a test run, a
// managed browser: the code of a project and its packages) sees, as empty folders of its own (TemporaryFileSystem=):
// - the daemon's home, writable and dropped when the unit ends, where a tool's own dotfiles go;
// - the workspace's folder, read-only, with its temporary folder an empty writable folder of the unit's own, so the
//   workspace's TMPDIR, and /tmp (PrivateTmp=), are the unit's alone;
// - each folder the editor names for it to hide (the session helpers' folder, outside both on a managed host): only
//   the daemon's own private folder, never another account's or one others may enter.
// Into those it binds back:
// - from the home, its package caches (~/.cache and ~/.npm) and each folder the host's settings name for sessions
//   (VIBE64_SESSION_HOME_FOLDERS: a command line tool's own settings, such as the keys a host lends sessions to reach
//   its machines, which every session of the workspace shares and signs in to from its commands) writable, each made
//   where it is missing so a first sign-in keeps what it writes; its Git identity (~/.gitconfig and ~/.config/git)
//   read-only; and each folder of the host's tools there (the runtime pack folder and the PATH the helper's settings
//   name), read-only;
// - its own session's temporary folder, its TMPDIR (commandEnvironment.js's sessionTempDirectory), writable; its
//   session's given values and its receipt are bound as in every unit (sessionSecrets.js, executionReceipts.js);
// - the folders the editor names: writable (its session's source, the run's own output) and read-only (its helper
//   programs, its attachments).
// Of the workspace's services folder such a unit gets back no folder whole, unlike every other unit (which gets the
// folders the host's settings name for sessions: OpenCode's, every project's SQLite databases, every session's and every
// Staging application's speech tokens), only what the editor names below one: sqlite/<database>/, one database's own
// folder, and the folder of its own session's resources (its speech token's), never a managed service's.
// (Not what its environment names: a session's own command passes its environment on.)
// Before it is bound each named folder is checked: below a hidden folder (one that is not is in view anyway and stays
// as it is), reached through no link from there, the daemon's own, and neither in nor above the editor's private state,
// the payload folder, the sessions' secrets, the services folder or a hidden folder itself. A folder that is missing
// is not bound, and a unit whose working folder is in no bound folder starts nothing. Inside the unit every bound folder is a mount point, which rename(2) refuses (EBUSY), and the folders
// above it are the unit's own read-only ones, so nothing the unit runs can move one or put a link in its place.
//
// A unit of the daemon's of a viewed kind (executionViewKinds.js: a job, a Preview, a browser, the browser-test wrapper,
// a service) whose request names no view gets an empty one: it sees none of these folders, so a caller that forgot its
// view fails closed, and its working folder in them starts nothing, with a refusal naming the fix. The editor's gateway
// gives every such command of the daemon's its allowedRoots as its view's writable folders (request.js).
//
// What a view does not cover yet: the engines' units and the AI Terminal's and sign-in terminals' units that name no view
// keep the folders they always saw, with the private parts hidden, and could swap a folder a later unit binds for a link
// in the moment between the check and the mount. The helper's `session-reach` answer (sessionReachAnswer) names them.

import { lstatSync } from "node:fs";
import path from "node:path";

import { editorPrivateStateRoot, daemonHome } from "./editorPrivateState.js";
import { MANAGED_EXECUTION_PAYLOAD_PARTS, managedExecutionWorkspaceRoot } from "./helperPayload.js";
import { ensureOwnedFolders } from "./hostFiles.js";
import { helperRuntimePackRoot } from "./hostSettings.js";
import { UNIT_VIEWS, VIEWED, VIEWED_EXECUTION_KINDS } from "./executionViewKinds.js";
import { SESSION_SECRETS_FOLDER } from "./sessionSecrets.js";
import { managedServiceFolders } from "./workspaceHiddenFolders.js";

// The kinds of execution a view may name: the viewed kinds, and a terminal (an output target's), which keeps the daemon's
// folders when it names none. An engine's unit keeps the daemon's home.
const VIEW_KINDS = Object.freeze([...VIEWED_EXECUTION_KINDS, "terminal"]);
const VIEW_FIELDS = Object.freeze(["hide", "read", "write"]);
const VIEW_FOLDER_LIMIT = 64;
// What of the daemon's home every viewed unit gets back: package caches writable, the Git identity read-only.
const HOME_WRITABLE = Object.freeze([".cache", ".npm"]);
const HOME_READABLE = Object.freeze([".gitconfig", path.join(".config", "git")]);
const PATH_TEXT = /^\/[^\0\r\n\s"\\:]*$/u;
const HOME_FOLDER_TEXT = /^[A-Za-z0-9._][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._][A-Za-z0-9._-]*)*$/u;

function viewRefusal(message) {
  return new Error(`Vibe64 exec helper rejected an execution's view: ${message}`);
}

function inside(parent, child) {
  return child.startsWith(`${parent}${path.sep}`);
}

function viewPath(value) {
  const text = typeof value === "string" ? value : "";
  if (!PATH_TEXT.test(text) || path.resolve(text) !== text || text === "/") {
    throw viewRefusal("it names a folder that is not an absolute, normalized path.");
  }
  return text;
}

/**
 * The view a request names, checked for its shape. Only the daemon's own executions of the kinds a view covers may name
 * one. When it names none: an empty view for the daemon's own execution of a viewed kind, which so sees none of the
 * daemon's folders (`unnamed`, for its refusal), and null for any other, which keeps the folders it always saw.
 * @param {unknown} value the request's `view`
 * @param {{ kind: string, owner: { username: string }, stagingAccount?: unknown, targetUser: { username: string } }} context
 * @returns {{ hide: string[], read: string[], write: string[], unnamed?: true } | null}
 */
function parseExecutionView(value, { kind, owner, stagingAccount, targetUser }) {
  if (value === undefined || value === null) {
    const daemons = !stagingAccount && targetUser.username === owner.username;
    return daemons && VIEWED_EXECUTION_KINDS.includes(kind) ? { hide: [], read: [], unnamed: true, write: [] } : null;
  }
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !VIEW_FIELDS.includes(key))) {
    throw viewRefusal("it is not an object of hide, read and write folders.");
  }
  if (stagingAccount || targetUser.username !== owner.username) {
    throw viewRefusal("only the workspace daemon's own executions name one.");
  }
  if (!VIEW_KINDS.includes(kind)) {
    throw viewRefusal(`a ${kind} execution keeps the daemon's home.`);
  }
  const view = {};
  for (const field of VIEW_FIELDS) {
    const list = value[field] ?? [];
    if (!Array.isArray(list) || list.length > VIEW_FOLDER_LIMIT) {
      throw viewRefusal(`its ${field} folders are not a list of at most ${VIEW_FOLDER_LIMIT}.`);
    }
    view[field] = [...new Set(list.map(viewPath))];
  }
  return view;
}

/**
 * `candidate` as it may be bound, when it lies below one of `roots`: every folder on the way down from that root a
 * real folder, never a link, and `candidate` itself the daemon's folder (or, read-only, its file). "" when it lies
 * below none of them (it is in the unit's view anyway) or is missing; a refusal when it is a link, another account's,
 * or in or above a folder the unit never sees.
 */
function boundPath(candidate, { file = false, forbidden, roots, uid }) {
  const root = roots.find((hidden) => inside(hidden, candidate));
  if (!root) return "";
  const clash = forbidden.find((folder) => folder === candidate || inside(folder, candidate) || inside(candidate, folder));
  if (clash) throw viewRefusal(`${candidate} is in or above a folder no execution sees (${clash}).`);
  let current = root;
  let info = null;
  for (const part of path.relative(root, candidate).split(path.sep)) {
    current = path.join(current, part);
    info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) return "";
    if (info.isSymbolicLink()) throw viewRefusal(`${current} is a link.`);
    if (current !== candidate && !info.isDirectory()) throw viewRefusal(`${current} is not a folder.`);
  }
  if (!(info.isDirectory() || (file && info.isFile()))) throw viewRefusal(`${candidate} is not a folder.`);
  if (info.uid !== uid) throw viewRefusal(`${candidate} is not the workspace daemon's.`);
  return candidate;
}

/**
 * `candidate`, when it may be bound as a folder of the workspace's services: never the services folder or above it,
 * nothing of a managed service's folder (its data, its administrator's password), and no folder directly below it
 * whole, which holds every project's or every session's: a viewed unit gets back only sqlite/<database>/ (one
 * database's own folder) and the folder of its own session's resources (its speech token's), which the editor names.
 * A database in the folder's old layout, directly in sqlite/, so starts nothing rather than show every database.
 */
function serviceBind(candidate, { managed, root }) {
  if (candidate === root || inside(candidate, root)) throw viewRefusal(`${candidate} is or holds the workspace's services folder.`);
  if (!inside(root, candidate)) return candidate;
  const [folder, ...below] = path.relative(root, candidate).split(path.sep);
  if (managed.includes(folder)) throw viewRefusal(`${candidate} is a managed service's.`);
  if (!below.length) {
    throw viewRefusal(`${candidate} is a whole service folder, every project's or session's: a view names one database's or one session's folder below it.`);
  }
  return candidate;
}

/** A further folder to hide: the daemon's own private folder, or "" when it is hidden already. */
function hiddenRoot(candidate, { roots, uid }) {
  if (roots.some((root) => root === candidate || inside(root, candidate))) return "";
  const info = lstatSync(candidate, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw viewRefusal(`${candidate} is not the workspace daemon's own private folder.`);
  }
  if (roots.some((root) => inside(candidate, root))) {
    throw viewRefusal(`${candidate} holds a folder the view hides on its own.`);
  }
  return candidate;
}

/**
 * The folders of the daemon's home, relative to it, that the host's settings name for every viewed unit, writable:
 * VIBE64_SESSION_HOME_FOLDERS, separated by spaces.
 * @param {Record<string, string>} settings the host's helper settings
 */
function sessionHomeFolders(settings = {}) {
  const folders = String(settings.VIBE64_SESSION_HOME_FOLDERS || "").split(/\s+/u).filter(Boolean);
  for (const folder of folders) {
    if (!HOME_FOLDER_TEXT.test(folder) || folder.split("/").some((part) => part === "." || part === "..")) {
      throw new Error(`Vibe64 exec helper settings name a VIBE64_SESSION_HOME_FOLDERS folder that is not a plain folder of the home: ${folder}`);
    }
  }
  return [...new Set(folders)];
}

/** The folders of the host's tools its settings name: the runtime pack folder and each folder of their PATH. */
function hostToolFolders(settings = {}) {
  const pack = helperRuntimePackRoot(settings);
  const pathFolders = String(settings.PATH || "").split(":").filter((folder) => PATH_TEXT.test(folder));
  return [...new Set([pack, ...pathFolders].filter(Boolean).map((folder) => path.resolve(folder)))];
}

/**
 * The unit lines of an execution's view (above). Root runs it as it starts the unit, after the folders it makes.
 * @param {{ home: string, uid: number, username: string }} owner the workspace daemon's account
 * @param {{ hide: string[], read: string[], write: string[] }} view as parseExecutionView checked it
 * @param {{ cwd?: string, gid: number, serviceFolder?: string, sessionTemp?: string, settings?: Record<string, string> }} options
 *   `serviceFolder`: the managed service's folder the unit gets back by its request (managedServicesLines), which it may
 *   work in
 */
function executionViewLines(owner, view, { cwd = "", gid, serviceFolder = "", sessionTemp = "", settings = {} }) {
  const home = daemonHome(owner);
  const workspace = managedExecutionWorkspaceRoot(owner);
  const workspaceTemp = path.join(workspace, "tmp");
  const base = [home, workspace];
  const roots = [...base, ...view.hide.map((candidate) => hiddenRoot(candidate, { roots: base, uid: owner.uid })).filter(Boolean)];
  const forbidden = [
    editorPrivateStateRoot(owner),
    path.join(workspace, ...MANAGED_EXECUTION_PAYLOAD_PARTS),
    path.join(workspaceTemp, SESSION_SECRETS_FOLDER)
  ];
  const services = { managed: managedServiceFolders(settings), root: path.join(workspace, "services") };
  const check = (candidate, file = false) => boundPath(serviceBind(candidate, services), { file, forbidden, roots, uid: owner.uid });
  const writable = [
    ...[...HOME_WRITABLE, ...sessionHomeFolders(settings)].map((name) => check(path.join(home, name))),
    ...(sessionTemp ? [check(sessionTemp)] : []),
    ...view.write.map((candidate) => check(candidate))
  ].filter(Boolean);
  const readable = [
    ...HOME_READABLE.map((name) => check(path.join(home, name), true)),
    ...hostToolFolders(settings).filter((folder) => inside(home, folder)).map((folder) => check(folder)),
    ...view.read.map((candidate) => check(candidate, true))
  ].filter((candidate) => candidate && !writable.includes(candidate));
  const service = serviceFolder ? [path.join(services.root, serviceFolder)] : [];
  if (cwd && roots.some((root) => cwd === root || inside(root, cwd)) &&
      ![...writable, ...readable, ...service].some((folder) => folder === cwd || inside(folder, cwd))) {
    throw viewRefusal(view.unnamed
      ? `its request names no view, so it sees none of the daemon's folders, and its working folder ${cwd} is one of ` +
        "them: its caller names the folders it works in, as its request's view or, through the editor's command " +
        "gateway, as its allowedRoots, which a command of the daemon's that names no view gets as its writable folders."
      : `its working folder ${cwd} is in none of the folders it names.`);
  }
  return [
    `TemporaryFileSystem=${home}:mode=0700,uid=${owner.uid},gid=${gid}`,
    `TemporaryFileSystem=${workspace}:ro`,
    `TemporaryFileSystem=${workspaceTemp}:mode=0700,uid=${owner.uid},gid=${gid}`,
    ...roots.slice(base.length).map((root) => `TemporaryFileSystem=${root}:ro`),
    "PrivateTmp=yes",
    ...[...new Set(writable)].map((candidate) => `BindPaths=${candidate}`),
    ...[...new Set(readable)].map((candidate) => `BindReadOnlyPaths=${candidate}`)
  ];
}

/**
 * Makes the daemon's package caches and the folders the host's settings name for sessions in its home, where they are
 * missing, as its own private folders, so a viewed unit has them bound back writable and what it writes there stays;
 * refuses one as a link or another account's folder.
 * @param {{ home: string, uid: number }} owner
 * @param {number} gid
 * @param {Record<string, string>} settings the host's helper settings
 */
function ensureExecutionViewFolders(owner, gid, settings = {}) {
  for (const name of [...HOME_WRITABLE, ...sessionHomeFolders(settings)]) {
    const parts = name.split("/");
    ensureOwnedFolders(daemonHome(owner), parts, { gid, modes: parts.map(() => 0o700), uid: owner.uid });
  }
}

/**
 * The helper's answer to `session-reach`, which a host's rotation of secrets reads before it rotates anything:
 * `allow-list` once every kind of unit it starts for the daemon sees only its own view or is exempt, else
 * `partial: ` and the kinds that do not yet (executionViewKinds.js).
 * @param {Record<string, string>} [units] each kind's view, as executionViewKinds.js's UNIT_VIEWS
 */
function sessionReachAnswer(units = UNIT_VIEWS) {
  // Anything but viewed or exempt with a reason counts as not yet, so a mistyped entry never reads as covered.
  const notYet = Object.keys(units).filter((kind) => units[kind] !== VIEWED && !/^exempt: \S/u.test(units[kind])).sort();
  if (!notYet.length) return "allow-list";
  const named = notYet.length > 1 ? `${notYet.slice(0, -1).join(", ")} and ${notYet.at(-1)}` : notYet[0];
  return `partial: ${named} units that name no view keep the daemon's folders`;
}

export {
  ensureExecutionViewFolders,
  executionViewLines,
  parseExecutionView,
  sessionReachAnswer
};
