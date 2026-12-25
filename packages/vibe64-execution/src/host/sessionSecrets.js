// Where a session keeps the private values a person gives its secret questions (vibe64-terminals' secretFiles.js), and
// which units see them. Each session keeps its values in a folder of its own in the sessions' secrets folder,
// `v64-session-secrets/<its temporary folder's name>` beside the sessions' temporary folders, in the editor's own
// temporary folder (sessionSecretsFolder), which root makes, where it is missing, before it starts a unit
// (ensureSessionSecretsFolders). The sessions one person made are one another's (the owner's decision of 9 Dec 2026), so
// a unit of a session sees the values of every session its own session's person made, and none of anyone else's
// (sessionView.js); an execution of no session (the editor's own work) sees every session's; a managed service, which
// needs none, sees the sessions' secrets folder as an empty, read-only folder (sessionSecretsLines).
//
// The workspace owner's credentials (owner-credentials): what a host's command line tools keep of the owner's own
// sign-ins for the sessions to use (a host's machines' keys, say), which reach the machine as its root or its
// Production's shells and so belong to the owner alone. They are kept in the editor's private state
// (`editor-private/owner-credentials`), which every unit has hidden, and only a unit of a session the workspace owner
// started sees them, bound at `owner-credentials` in the sessions' secrets folder (ownerCredentialLines); a unit of
// anyone else's session sees nothing there, as its sessions' secrets folder holds only its own person's sessions. Root
// makes the folder, where it is missing, before it starts a unit (ensureOwnerCredentialsFolder), so the bind never
// meets nothing and the owner's tools write into the private state, never into a folder another unit could see.

import path from "node:path";

import { MANAGED_ROOT, safeUsername, workspaceFromDaemonUsername } from "./hostAccounts.js";
import { DAEMON_STATE_PARTS, EDITOR_PRIVATE_STATE_FOLDER, editorPrivateStateRoot } from "./editorPrivateState.js";
import { ensureOwnedFolders } from "./hostFiles.js";

const SESSION_SECRETS_FOLDER = "v64-session-secrets";
// A session's temporary folder's name (core's sessionTempPath, the helper's sessionTempDirectory): its folder of values
// has the same name.
const SESSION_TEMP_FOLDER_NAME = /^v64s-[0-9a-f]{12}$/u;
// The owner's credentials: their folder in the editor's private state, and the name it is seen by in the sessions'
// secrets folder of a unit of the owner's session (never a session temporary folder's name).
const OWNER_CREDENTIALS_FOLDER = "owner-credentials";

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
 * in the workspace's temporary folder an empty, read-only folder. An execution of the daemon or a person gets its
 * session's person's sessions' values back instead (sessionView.js), or, of no session, every session's.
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

/**
 * Where the workspace owner's credentials are kept: their folder in the editor's private state.
 * @param {{ home?: string }} owner the workspace daemon's account
 */
function ownerCredentialsFolder(owner = {}) {
  return path.join(editorPrivateStateRoot(owner), OWNER_CREDENTIALS_FOLDER);
}

/**
 * Where a unit of the workspace owner's session sees the owner's credentials: `owner-credentials` in the sessions'
 * secrets folder.
 * @param {{ username?: string }} owner the workspace daemon's account
 */
function ownerCredentialsView(owner = {}) {
  return path.join(workspaceRoot(owner), "tmp", SESSION_SECRETS_FOLDER, OWNER_CREDENTIALS_FOLDER);
}

/**
 * The unit lines that give the workspace owner's credentials to a unit of a session the owner started (`ownerSession`,
 * which the editor decides from its own record of who started the session): the private folder bound, writable, at
 * ownerCredentialsView. Any other unit gets none, and so sees nothing there: anything but `true` is not the owner's.
 * @param {{ home?: string, username?: string }} owner the workspace daemon's account
 * @param {{ ownerSession?: boolean }} unit
 */
function ownerCredentialLines(owner = {}, { ownerSession = false } = {}) {
  if (ownerSession !== true) return [];
  return [`BindPaths=${ownerCredentialsFolder(owner)}:${ownerCredentialsView(owner)}`];
}

/**
 * Makes the owner's credentials' folder in the editor's private state, the daemon's alone (0700), where it is missing,
 * never through a link, and refuses it as another account's. Root runs it before it starts each unit for the daemon or
 * a person, after the private state itself (ensureEditorPrivateState).
 * @param {{ home?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 */
function ensureOwnerCredentialsFolder(owner, gid) {
  const home = String(owner?.home || "");
  if (!path.isAbsolute(home) || /[\r\n\s"\\]/u.test(home)) {
    throw new Error("Vibe64 exec helper needs the workspace daemon's home to keep the owner's credentials.");
  }
  const parts = [...DAEMON_STATE_PARTS, EDITOR_PRIVATE_STATE_FOLDER, OWNER_CREDENTIALS_FOLDER];
  ensureOwnedFolders(home, parts, { gid, modes: parts.map(() => 0o700), uid: owner.uid });
}

export {
  OWNER_CREDENTIALS_FOLDER,
  SESSION_SECRETS_FOLDER,
  SESSION_TEMP_FOLDER_NAME,
  ensureOwnerCredentialsFolder,
  ensureSessionSecretsFolders,
  ownerCredentialLines,
  ownerCredentialsFolder,
  ownerCredentialsView,
  sessionSecretsFolder,
  sessionSecretsLines
};
