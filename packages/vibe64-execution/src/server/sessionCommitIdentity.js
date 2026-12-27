// Who a commit in a session's source names: one rule for every command the editor starts there, whoever starts it.
//
// A session's commits name the person who last spoke in it. Who that is, with the Git name and email their Account
// gives (or "<person> via Vibe64" when it gives none), is kept in the session's own durable speaker record, written by
// the same write that records a new speaker (Terminals' sessionCommitIdentityRecord.js). The work that starts commands
// in a session's source (a turn's managed Git, a pass finish, Save, Update, a guidance refresh, a turn's checkpoint)
// has loaded that record already, on whichever server runs it, and runs inside withSessionCommitIdentity with it. Every
// command that work starts whose folder is in that session's source or one of its connected copies then gets the
// record's identity as GIT_AUTHOR_* and GIT_COMMITTER_*, set by the starter itself (runVibe64Command's environment and
// Genesis's process starter), never by the caller. So nothing is looked up per command: no file, no Git, no cache that
// another server could hold stale.
//
// Every command there gets it, not only those that commit: telling which ones commit would miss some (stash, notes,
// am, a merge, tag -a), and passing four variables costs nothing. A command there whose work gives no person to name
// (the work carries no record, as a daemon's job outside any request may; its record names nobody, as one written
// before records held an identity does; or the work is another session's) names Vibe64 itself
// (vibe64CommitIdentity: "Vibe64" at the workspace's stand-in address, the committer every stand-in already names).
// Such a commit is made, never refused: a checkpoint, a pass finish or Save must not fail for want of a name (F58).
// The speaker's Account is not read per command for a record that names nobody: the next speaker write fills the
// record, and the commits after it name that person. No command there is ever given an empty name, and the editor's
// own account is never named there.
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import { fallbackGitIdentity } from "./env/gitIdentityEnv.js";

// Where a session's source and connected copies are, below the project's sessions folder (vibe64-core's
// sessionSourcePath.js managedSessionSourcePath and projectRepository.js's sessionConnectedCopies).
const SESSION_FOLDER = /(?:^|\/)sessions\/active\/([^/]+)\/(?:source|connected\/[^/]+)(?:\/|$)/u;
// Git's own options that take the next argument as their value.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--attr-source", "--config-env", "--git-dir", "--namespace", "--work-tree"]);

// One per process, whatever copy of this module a caller imports.
const HELD = Symbol.for("@local/vibe64-execution/sessionCommitIdentity");
// readable-check: allow no-process-state - per-process: the async context of the work running now, never a cache of identities
const held = globalThis[HELD] ??= new AsyncLocalStorage();
const FALLBACK = Symbol.for("@local/vibe64-execution/sessionCommitIdentity/workspace");
// readable-check: allow no-process-state - per-process: the workspace Vibe64's own stand-in address names, set once at boot, never a cache of identities
const fallbackWorkspace = globalThis[FALLBACK] ??= { workspace: "" };

/**
 * @typedef {{ name: string, email: string }} GitPerson
 * @typedef {{ author: GitPerson, committer: GitPerson, version?: number }} SessionCommitIdentity
 * @typedef {{ sessionId: string, identity: SessionCommitIdentity | null, reason?: string }} SessionCommitIdentityRecord
 */

/** The session whose source or connected copy holds `folder`, or "". */
function sessionOfFolder(folder = "") {
  const text = String(folder || "");
  if (!text || !path.isAbsolute(text)) return "";
  return SESSION_FOLDER.exec(path.resolve(text))?.[1] || "";
}

/** The folder a git command runs in: `cwd` with each of its own -C applied. */
function gitFolder(cwd, args) {
  let folder = cwd;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === "-C") folder = path.resolve(folder || "/", String(args[index + 1] ?? ""));
      index += 1;
    } else if (!arg.startsWith("-")) {
      break;
    }
  }
  return folder;
}

function usable(person) {
  return Boolean(person && String(person.name || "").trim() && String(person.email || "").trim());
}

/**
 * Sets, once at boot, the workspace Vibe64's own commit identity names (vibe64-core's configureAccountCommitIdentities,
 * which names the same workspace in each person's stand-in).
 * @param {{ workspace?: string }} sources
 */
function configureVibe64CommitIdentity({ workspace = "" } = {}) {
  fallbackWorkspace.workspace = String(workspace || "").trim();
}

/**
 * Vibe64's own commit identity, author and committer: the committer every stand-in names ("Vibe64" at the workspace's
 * stand-in address, Execution's fallbackGitIdentity), never the editor's account or login name.
 * @returns {SessionCommitIdentity}
 */
function vibe64CommitIdentity() {
  const stand = fallbackGitIdentity({ workspace: fallbackWorkspace.workspace });
  const vibe64 = Object.freeze({
    email: stand.committerEmail,
    name: stand.committerName
  });
  return Object.freeze({
    author: vibe64,
    committer: vibe64
  });
}

/**
 * Runs `operation` with `record` as the speaker record of the work: each command it starts in that session's source
 * or connected copies takes the record's identity.
 * @template T @param {SessionCommitIdentityRecord} record @param {() => T} operation @returns {T}
 */
function withSessionCommitIdentity(record, operation) {
  const identity = record?.identity && usable(record.identity.author) && usable(record.identity.committer)
    ? record.identity
    : null;
  return held.run(Object.freeze({
    identity,
    reason: String(record?.reason || ""),
    sessionId: String(record?.sessionId || "")
  }), operation);
}

/** The speaker record the running work carries, or null. */
function heldSessionCommitIdentity() {
  return held.getStore() || null;
}

/**
 * The GIT_AUTHOR_* and GIT_COMMITTER_* a command takes: {} outside every session's source, else the running work's
 * identity for that session, or Vibe64's own (vibe64CommitIdentity) when that work gives none. Never an empty name.
 * @param {{ command?: string, args?: unknown, cwd?: string }} request
 * @returns {Record<string, string>}
 */
function sessionCommitIdentityEnv({ command = "", args = [], cwd = "" } = {}) {
  const git = path.basename(String(command || "")) === "git" && Array.isArray(args);
  const sessionId = sessionOfFolder(git ? gitFolder(String(cwd || ""), args) : String(cwd || ""));
  if (!sessionId) return {};
  const work = held.getStore();
  const identity = (work && work.sessionId === sessionId ? work.identity : null) || vibe64CommitIdentity();
  return {
    GIT_AUTHOR_EMAIL: identity.author.email,
    GIT_AUTHOR_NAME: identity.author.name,
    GIT_COMMITTER_EMAIL: identity.committer.email,
    GIT_COMMITTER_NAME: identity.committer.name
  };
}

export {
  configureVibe64CommitIdentity,
  heldSessionCommitIdentity,
  sessionCommitIdentityEnv,
  sessionOfFolder,
  vibe64CommitIdentity,
  withSessionCommitIdentity
};
