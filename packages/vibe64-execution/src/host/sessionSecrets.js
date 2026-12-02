// Where a session keeps the private values a person gives its secret questions (vibe64-terminals' secretFiles.js), and
// which units see them. On a managed host every session runs as the workspace's daemon, so a file of the daemon's is
// every session's to read, whatever its mode: kept in a session's own temporary folder, a value was read by every other
// session of every project. So each session keeps its values in a folder of its own in the sessions' secrets folder,
// `v64-session-secrets/<its temporary folder's name>` beside the sessions' temporary folders, in the editor's own
// temporary folder (sessionSecretsFolder), and every unit the helper starts for the daemon or a person sees the
// sessions' secrets folder as an empty, read-only folder (TemporaryFileSystem=) with its own session's folder alone
// bound back, read-only: the session whose temporary folder is the unit's TMPDIR, as commandEnvironment.js's
// sessionTempDirectory checks it. A unit that started before another session's value was given sees nothing of it
// either, since its view of the folder is its own empty one. Inside the unit the folder is a mount point, which rename(2)
// refuses (EBUSY), and so is the workspace's temporary folder above it, which every unit pins (helperPayload.js's
// managedExecutionPayloadFolderLines), so no session moves either out of view. Root makes both, where they are missing,
// before it starts a unit (ensureSessionSecretsFolders), so a session's unit always has its folder bound back and sees a
// value given while it runs.

import path from "node:path";

import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { ensureOwnedFolders } from "./hostFiles.js";

const SESSION_SECRETS_FOLDER = "v64-session-secrets";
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
 * The folder that holds a session's given values, for its temporary folder `sessionTempPath`: in the sessions' secrets
 * folder beside it, named as it is.
 * @param {string} sessionTempPath
 */
function sessionSecretsFolder(sessionTempPath = "") {
  const name = sessionName(sessionTempPath);
  return path.join(path.dirname(path.resolve(sessionTempPath)), SESSION_SECRETS_FOLDER, name);
}

/**
 * The unit lines that keep every session's given values from what a unit runs: the sessions' secrets folder in the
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
 * Makes the workspace's temporary folder (the shared group's, 2770), the sessions' secrets folder in it and, for a unit
 * of a session, that session's folder there, each of the last two the daemon's alone (0700), where they are missing,
 * never through a link, and refuses any as another account's. Root runs it before it starts each unit for the daemon or
 * a person, which hides the one and binds the other back.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 * @param {string} [sessionTempFolder]
 */
function ensureSessionSecretsFolders(owner, gid, sessionTempFolder = "") {
  const parts = ["tmp", SESSION_SECRETS_FOLDER, ...(sessionTempFolder ? [sessionName(sessionTempFolder)] : [])];
  ensureOwnedFolders(workspaceRoot(owner), parts, { gid, modes: [0o2770, 0o700, 0o700], uid: owner.uid });
}

export { SESSION_SECRETS_FOLDER, ensureSessionSecretsFolders, sessionSecretsFolder, sessionSecretsLines };
