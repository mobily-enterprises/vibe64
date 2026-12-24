// Where a session keeps the private values a person gives its secret questions (vibe64-terminals' secretFiles.js), and
// which units see them. Each session keeps its values in a folder of its own in the sessions' secrets folder,
// `v64-session-secrets/<its temporary folder's name>` beside the sessions' temporary folders, in the editor's own
// temporary folder (sessionSecretsFolder), which root makes, where it is missing, before it starts a unit
// (ensureSessionSecretsFolders). A workspace is one trust domain and its sessions one another's (the owner's principle,
// 1 Dec 2026), so every execution of the daemon or a person sees every session's values; a managed service, which
// needs none, sees the sessions' secrets folder as an empty, read-only folder (sessionSecretsLines).

import path from "node:path";

import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { ensureOwnedFolders } from "./hostFiles.js";

const SESSION_SECRETS_FOLDER = "v64-session-secrets";
// A session's temporary folder's name (core's sessionTempPath, the helper's sessionTempDirectory): its folder of values
// has the same name.
const SESSION_TEMP_FOLDER_NAME = /^v64s-[0-9a-f]{12}$/u;

function workspaceRoot(owner = {}, managedRoot = MANAGED_ROOT) {
  return path.join(managedRoot, workspaceFromDaemonUsername(safeUsername(owner.username)));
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
 * The unit lines that keep every session's given values from what a managed service runs: the sessions' secrets folder
 * in the workspace's temporary folder an empty, read-only folder. An execution of the daemon or a person gets none, and
 * so sees every session's values.
 * @param {{ username?: string }} owner the workspace daemon's account
 */
function sessionSecretsLines(owner = {}) {
  return [`TemporaryFileSystem=${path.join(workspaceRoot(owner), "tmp", SESSION_SECRETS_FOLDER)}:ro`];
}

/**
 * Makes the workspace's temporary folder (the shared group's, 2770), the sessions' secrets folder in it and, for a unit
 * of a session, that session's folder there, each of the last two the daemon's alone (0700), where they are missing,
 * never through a link, and refuses any as another account's. Root runs it before it starts each unit: an execution's,
 * with the session whose temporary folder is its TMPDIR, so that session's values have their folder, and a managed
 * service's, whose unit hides the sessions' secrets folder, which must be there to be hidden.
 * @param {{ username?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 * @param {string} [sessionTempFolder]
 * @param {{ managedRoot?: string, parentUid?: number }} [options] the folder the workspaces are below and the one
 *   account that must own it, which only a test of another place names
 */
function ensureSessionSecretsFolders(owner, gid, sessionTempFolder = "", { managedRoot = MANAGED_ROOT, parentUid = 0 } = {}) {
  const parts = ["tmp", SESSION_SECRETS_FOLDER, ...(sessionTempFolder ? [sessionName(sessionTempFolder)] : [])];
  ensureOwnedFolders(workspaceRoot(owner, managedRoot), parts, { gid, modes: [0o2770, 0o700, 0o700], parentUid, uid: owner.uid });
}

export { SESSION_SECRETS_FOLDER, ensureSessionSecretsFolders, sessionSecretsFolder, sessionSecretsLines };
