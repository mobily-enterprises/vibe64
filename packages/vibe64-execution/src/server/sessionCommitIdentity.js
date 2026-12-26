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
// am, a merge, tag -a), and passing four variables costs nothing. A command there with no identity to give (the work
// carries no record, the record names nobody, or the work is another session's) gets the four variables empty: Git
// refuses every commit with an empty name ("empty ident name not allowed"), whatever the repository's own config or
// the editor account's say, and every read, checkout or reset runs as before. That refusal is put in Vibe64's words
// (sessionCommitIdentityRefusal). The editor's own account is never named there.
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

const SESSION_COMMIT_IDENTITY_UNKNOWN_CODE = "vibe64_session_commit_identity_unknown";
const IDENTITY_NAMES = Object.freeze(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]);
const NO_IDENTITY_ENV = Object.freeze(Object.fromEntries(IDENTITY_NAMES.map((name) => [name, ""])));
// Where a session's source and connected copies are, below the project's sessions folder (vibe64-core's
// sessionSourcePath.js managedSessionSourcePath and projectRepository.js's sessionConnectedCopies).
const SESSION_FOLDER = /(?:^|\/)sessions\/active\/([^/]+)\/(?:source|connected\/[^/]+)(?:\/|$)/u;
// Git's own options that take the next argument as their value.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--attr-source", "--config-env", "--git-dir", "--namespace", "--work-tree"]);
const WITHOUT_RECORD_REASON = "the work that ran this command carried no record of who last spoke in the session";

// One per process, whatever copy of this module a caller imports.
const HELD = Symbol.for("@local/vibe64-execution/sessionCommitIdentity");
// readable-check: allow no-process-state - per-process: the async context of the work running now, never a cache of identities
const held = globalThis[HELD] ??= new AsyncLocalStorage();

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
 * identity for that session, or the four variables empty.
 * @param {{ command?: string, args?: unknown, cwd?: string }} request
 * @returns {Record<string, string>}
 */
function sessionCommitIdentityEnv({ command = "", args = [], cwd = "" } = {}) {
  const git = path.basename(String(command || "")) === "git" && Array.isArray(args);
  const sessionId = sessionOfFolder(git ? gitFolder(String(cwd || ""), args) : String(cwd || ""));
  if (!sessionId) return {};
  const work = held.getStore();
  const identity = work && work.sessionId === sessionId ? work.identity : null;
  if (!identity) return { ...NO_IDENTITY_ENV };
  return {
    GIT_AUTHOR_EMAIL: identity.author.email,
    GIT_AUTHOR_NAME: identity.author.name,
    GIT_COMMITTER_EMAIL: identity.committer.email,
    GIT_COMMITTER_NAME: identity.committer.name
  };
}

/** Why a command in `sessionId`'s source had no identity to give, in a person's words. */
function missingIdentityReason(sessionId, work) {
  if (!work) return WITHOUT_RECORD_REASON;
  if (work.sessionId !== sessionId) return "the command ran in another session's source than the work it belongs to";
  return work.reason || "no person has spoken in this session yet";
}

/**
 * The refusal of a commit Git refused for the empty identity sessionCommitIdentityEnv gave it, or null: a command
 * whose env names nobody, and whose output is Git's own "empty ident name" refusal.
 * `work` is the speaker record the command's work carried (heldSessionCommitIdentity, read when it started), for a
 * caller that reads the result outside that work's async context.
 * @param {{ env?: Record<string, string>, output?: string, command?: string, args?: unknown, cwd?: string,
 *   work?: ReturnType<typeof heldSessionCommitIdentity> }} input
 * @returns {{ code: string, message: string } | null}
 */
function sessionCommitIdentityRefusal({ env = {}, output = "", command = "", args = [], cwd = "", work = held.getStore() } = {}) {
  if (!IDENTITY_NAMES.every((name) => env[name] === "")) return null;
  if (!/empty ident name/iu.test(String(output || ""))) return null;
  const git = path.basename(String(command || "")) === "git" && Array.isArray(args);
  const sessionId = sessionOfFolder(git ? gitFolder(String(cwd || ""), args) : String(cwd || ""));
  return {
    code: SESSION_COMMIT_IDENTITY_UNKNOWN_CODE,
    message: `Vibe64 can't tell who this commit is for: ${missingIdentityReason(sessionId, work)}. Nothing was committed.`
  };
}

/**
 * The refusal sessionCommitIdentityRefusal describes, as an error a caller throws (a 409: the session must first record
 * who speaks in it).
 * @param {{ code: string, message: string }} refusal
 */
function sessionCommitIdentityRefusalError(refusal) {
  return new AppError(409, refusal.message, { code: refusal.code });
}

export {
  heldSessionCommitIdentity,
  NO_IDENTITY_ENV,
  SESSION_COMMIT_IDENTITY_UNKNOWN_CODE,
  sessionCommitIdentityEnv,
  sessionCommitIdentityRefusal,
  sessionCommitIdentityRefusalError,
  sessionOfFolder,
  withSessionCommitIdentity
};
