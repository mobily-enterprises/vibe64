// Two folders per session beside the sessions' temporary folders, in the editor's own temporary folder, each named as
// the session's temporary folder is:
// - its given values, `v64-session-values/<name>` (sessionValuesFolder): the private values a person gives the session's
//   secret questions (vibe64-terminals' secretFiles.js). A workspace is one trust domain and its sessions one
//   another's (the owner's principle, 1 Dec 2026), so every execution of the daemon or a person sees every session's
//   values; a managed service, which needs none, sees the folder as an empty, read-only one (sessionValuesLines).
// - its secrets, `v64-session-secrets/<name>` (sessionSecretsFolder): what only that session's own units may read, which
//   a host's hosting layer gives it (a copy of the key that logs in to its project's Staging, while the workspace's
//   owner allows it). This is the one exception to the principle, the owner's of 1 Dec 2026: every unit for the
//   daemon or a person sees the sessions' secrets folder as an empty, read-only folder with only its own session's folder
//   bound back, read-only (sessionSecretsLines): the session whose temporary folder is the unit's TMPDIR, as
//   commandEnvironment.js's sessionTempDirectory checks it. A unit that started before another session's secret was
//   given sees nothing of it either, since its view of the folder is its own empty one. Inside the unit the folder is a
//   mount point, which rename(2) refuses (EBUSY), and so is the workspace's temporary folder above it, which every unit
//   pins (helperPayload.js's managedExecutionPayloadFolderLines), so no session moves either out of view, and its own
//   folder is read-only there, so a session changes none of its secrets. Root makes both folders, and the session's
//   secrets folder, where they are missing, before it starts a unit (ensureSessionSecretsFolders), so a session's unit
//   always has its folder bound back and sees a secret given while it runs.

import path from "node:path";

import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { ensureOwnedFolders } from "./hostFiles.js";

const SESSION_SECRETS_FOLDER = "v64-session-secrets";
const SESSION_VALUES_FOLDER = "v64-session-values";
// A session's temporary folder's name (core's sessionTempPath, the helper's sessionTempDirectory): its folder of values
// has the same name.
const SESSION_TEMP_FOLDER_NAME = /^v64s-[0-9a-f]{12}$/u;

function workspaceRoot(owner = {}) {
  return path.join(MANAGED_ROOT, workspaceFromDaemonUsername(safeUsername(owner.username)));
}

/** The name of the session temporary folder `sessionTempPath` names, or a refusal. @param {string} sessionTempPath */
function sessionName(sessionTempPath = "") {
  const name = path.basename(String(sessionTempPath || ""));
  if (!path.isAbsolute(String(sessionTempPath || "")) || !SESSION_TEMP_FOLDER_NAME.test(name)) {
    throw new Error("A session's secrets folder needs the session's own temporary folder.");
  }
  return name;
}

/**
 * The folder that holds what only the session's own units read, for its temporary folder `sessionTempPath`: in the
 * sessions' secrets folder beside it, named as it is.
 * @param {string} sessionTempPath
 */
function sessionSecretsFolder(sessionTempPath = "") {
  const name = sessionName(sessionTempPath);
  return path.join(path.dirname(path.resolve(sessionTempPath)), SESSION_SECRETS_FOLDER, name);
}

/**
 * The folder that holds a session's given values, for its temporary folder `sessionTempPath`: in the sessions' values
 * folder beside it, named as it is.
 * @param {string} sessionTempPath
 */
function sessionValuesFolder(sessionTempPath = "") {
  const name = sessionName(sessionTempPath);
  return path.join(path.dirname(path.resolve(sessionTempPath)), SESSION_VALUES_FOLDER, name);
}

/**
 * The unit lines that keep every other session's secrets from what a unit runs: the sessions' secrets folder in the
 * workspace's temporary folder an empty, read-only folder, with the folder of the session whose temporary folder is
 * `sessionTempFolder` (the unit's own TMPDIR, checked) bound back read-only, when it is a session's.
 * @param {{ username?: string }} owner the workspace daemon's account
 * @param {string} [sessionTempFolder]
 */
function sessionSecretsLines(owner = {}, sessionTempFolder = "") {
  const root = path.join(workspaceRoot(owner), "tmp", SESSION_SECRETS_FOLDER);
  return [
    `TemporaryFileSystem=${root}:ro`,
    ...(sessionTempFolder ? [`BindReadOnlyPaths=${path.join(root, sessionName(sessionTempFolder))}`] : [])
  ];
}

/**
 * The unit lines that keep every session's given values from a managed service, which needs none: the sessions' values
 * folder an empty, read-only folder.
 * @param {{ username?: string }} owner the workspace daemon's account
 */
function sessionValuesLines(owner = {}) {
  return [`TemporaryFileSystem=${path.join(workspaceRoot(owner), "tmp", SESSION_VALUES_FOLDER)}:ro`];
}

/**
 * Makes the workspace's temporary folder (the shared group's, 2770), the sessions' secrets and values folders in it
 * and, for a unit of a session, that session's secrets folder, each but the first the daemon's alone (0700), where they
 * are missing, never through a link, and refuses any as another account's. Root runs it before it starts each unit for
 * the daemon or a person, which hides the secrets folder and binds the session's own back (and, for a managed service,
 * hides the values folder).
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 * @param {string} [sessionTempFolder]
 */
function ensureSessionSecretsFolders(owner, gid, sessionTempFolder = "") {
  const parts = ["tmp", SESSION_SECRETS_FOLDER, ...(sessionTempFolder ? [sessionName(sessionTempFolder)] : [])];
  ensureOwnedFolders(workspaceRoot(owner), parts, { gid, modes: [0o2770, 0o700, 0o700], uid: owner.uid });
  ensureOwnedFolders(workspaceRoot(owner), ["tmp", SESSION_VALUES_FOLDER], { gid, modes: [0o2770, 0o700], uid: owner.uid });
}

export {
  SESSION_SECRETS_FOLDER,
  SESSION_VALUES_FOLDER,
  ensureSessionSecretsFolders,
  sessionSecretsFolder,
  sessionSecretsLines,
  sessionValuesFolder,
  sessionValuesLines
};
