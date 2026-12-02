// The workspace daemon's private state: a folder below its state root (~/.local/state/vibe64, as studioRoots names
// it), outside every project namespace, which the editor's own service alone reads (Production's Env and the key that
// seals it, and the stores that may hold secrets, Core's privateStores.js), with the state upgrade command (its ledger
// and backups, stateUpgrades.js). Every execution and managed service the helper starts for the daemon or a person has it hidden
// (systemd's InaccessiblePaths=), so a session command, an agent or a Preview reading it is refused by the filesystem
// even as the daemon's own user. The leading "-" lets a unit start on a host whose setup has not made it yet.
//
// A hidden folder below a folder the daemon owns stays hidden only where it is: the daemon may rename any folder
// between its home and the hidden one, and so may every session, which runs as the daemon, and the next unit's
// InaccessiblePaths= would then hide a path where nothing is. Each such unit also binds each of those folders onto
// itself (BindPaths=), so inside the unit each one is a mount point, which rename(2) and rmdir(2) refuse to move
// (EBUSY), from any path and in any namespace the unit makes; the hidden folder, a mount point of its own there, is
// refused the same way. The folder the chain starts from is one whose own parent the daemon cannot write (its home,
// below the host's /home), so nothing above it can move either. Root makes the chain, where it is missing, before it
// starts each unit (ensureEditorPrivateState), so no unit starts while there is nothing to hide or pin, which would
// let a session make the folder itself and keep it open.
//
// One folder of the private state is shown to job units, read-only: the publishing toolchains (Java, the Android SDK),
// which the editor alone installs, in its own process, and runs itself with tokens and keys at hand, so no session may
// write them; a Stage 1 build (Packaging's buildApk.js, run as a job) runs them. A job unit sees the private state as
// an empty read-only folder of its own with the toolchains bound back read-only, and nothing else of it.
// A build job (privateBuilds.js) also gets its own build folder back, writable, where the private builds are in the
// private state.

import { lstatSync } from "node:fs";
import path from "node:path";

import { ensureOwnedFolders } from "./hostFiles.js";

const EDITOR_PRIVATE_STATE_FOLDER = "editor-private";
/** The publishing toolchains' folder in the private state (vibe64-publishing's service.js, publishingRoots). */
const PUBLISHING_TOOLCHAINS_FOLDER = "publishing-toolchains";
/** The daemon's state root (~/.local/state/vibe64), below its home. */
const DAEMON_STATE_PARTS = Object.freeze([".local", "state", "vibe64"]);
/**
 * The daemon's membership records, below its state root: one file of the daemon's per person, `<username>.json`, which
 * says whether that person may use the workspace. They are in the private state, so no session, agent or Preview can
 * write one (before release 20, 1 Dec 2026, they were in `users` directly below the state root, where every session
 * writes as the daemon). A host's member list writes them (the hosting layer's membership store) and root's
 * exec helper reads them before it acts as a person (hostAccounts.js, assertEnabledForVibe64): both take the folder from
 * here, so the two cannot name different places (release 22 shipped the helper reading `users` after the move had
 * emptied it, and refused every person on every workspace).
 */
const MEMBERSHIP_STATE_PARTS = Object.freeze([EDITOR_PRIVATE_STATE_FOLDER, "users"]);

/**
 * The unit lines that hide `parts` below `root`, a folder whose own parent the daemon cannot write: each folder between
 * them pinned (bound onto itself), then the folder itself hidden.
 * @param {string} root
 * @param {readonly string[]} parts
 */
function pinnedHiddenFolderLines(root, parts) {
  if (!path.isAbsolute(root) || /[\r\n\s"\\]/u.test(root) || parts.length === 0 ||
      parts.some((part) => !/^[A-Za-z0-9._-]+$/u.test(part) || part === "." || part === "..")) {
    throw new Error("Vibe64 exec helper rejected a folder to hide.");
  }
  return [
    ...parts.slice(0, -1).map((_part, index) => `BindPaths=-${path.join(root, ...parts.slice(0, index + 1))}`),
    `InaccessiblePaths=-${path.join(root, ...parts)}`
  ];
}

function daemonHome(owner = {}) {
  const home = String(owner.home || "");
  if (!path.isAbsolute(home) || /[\r\n\s"\\]/u.test(home)) {
    throw new Error("Vibe64 exec helper needs the workspace daemon's home to hide its private state.");
  }
  return home;
}

/**
 * The daemon's private state folder, below its home.
 * @param {{ home?: string }} owner the workspace daemon's account
 */
function editorPrivateStateRoot(owner = {}) {
  return path.join(daemonHome(owner), ...DAEMON_STATE_PARTS, EDITOR_PRIVATE_STATE_FOLDER);
}

/**
 * The unit line that hides the daemon's private state from what the unit runs.
 * @param {{ home?: string }} owner the workspace daemon's account
 */
function editorPrivateStateLine(owner = {}) {
  return `InaccessiblePaths=-${editorPrivateStateRoot(owner)}`;
}

/**
 * Every unit line that keeps the daemon's private state from what the unit runs: the folders above it pinned, and it
 * hidden (editorPrivateStateLine).
 * @param {{ home?: string }} owner the workspace daemon's account
 */
function editorPrivateStateLines(owner = {}) {
  return pinnedHiddenFolderLines(daemonHome(owner), [...DAEMON_STATE_PARTS, EDITOR_PRIVATE_STATE_FOLDER]);
}

/**
 * The lines that keep the daemon's private state from a unit, by its kind: a job unit's show it the publishing
 * toolchains, read-only, while they are a plain folder of the daemon's (a link there is refused), and a build job's its
 * own build folder (`bound`, privateBuilds.js), writable, alone of it; every other unit's hide it whole
 * (editorPrivateStateLines).
 * @param {{ home?: string, uid: number }} owner the workspace daemon's account
 * @param {{ job?: boolean, bound?: string[] }} unit `bound`: the lines that bind its build folder back
 */
function editorPrivateStateUnitLines(owner, { job = false, bound = [] } = {}) {
  const binds = [...(job ? publishingToolchainsLines(owner) : []), ...bound];
  const lines = editorPrivateStateLines(owner);
  if (!binds.length) return lines;
  return [...lines.slice(0, -1), `TemporaryFileSystem=${editorPrivateStateRoot(owner)}:ro`, ...binds];
}

function publishingToolchainsLines(owner) {
  const folder = path.join(editorPrivateStateRoot(owner), PUBLISHING_TOOLCHAINS_FOLDER);
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (!info) return [];
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== owner.uid) {
    throw new Error(`Vibe64 exec helper refused the publishing toolchains: ${folder} is not a plain folder of the workspace daemon's.`);
  }
  return [`BindReadOnlyPaths=${folder}`];
}

/**
 * Makes the daemon's private state and the folders above it, where they are missing, as the daemon's own private
 * folders, and refuses a chain with a link or another account's folder in it, or a home whose parent the daemon
 * could write. Root runs it before it starts each unit for the daemon or a person.
 * @param {{ home?: string, uid: number }} owner the workspace daemon's account
 * @param {number} gid the shared group
 */
function ensureEditorPrivateState(owner, gid) {
  const parts = [...DAEMON_STATE_PARTS, EDITOR_PRIVATE_STATE_FOLDER];
  ensureOwnedFolders(daemonHome(owner), parts, { gid, modes: parts.map(() => 0o700), uid: owner.uid });
}

export {
  DAEMON_STATE_PARTS,
  EDITOR_PRIVATE_STATE_FOLDER,
  ensureEditorPrivateState,
  editorPrivateStateLine,
  editorPrivateStateLines,
  editorPrivateStateRoot,
  editorPrivateStateUnitLines,
  MEMBERSHIP_STATE_PARTS,
  pinnedHiddenFolderLines,
  PUBLISHING_TOOLCHAINS_FOLDER
};
