// Each person's Account Git identity: the Git name and email their commits in a session name, the one source of them.
// Save Git identity (Account settings → GitHub) and GitHub sign-in write it, beside the `git config --global` they
// write in the person's tool home; nothing reads that Git config to find whom a commit names. A person with no record
// is named "<person> via Vibe64" (Execution's fallbackGitIdentity), and Account tells them to save their identity.
//
// One file per person in the editor's private state (trustedSessionRecords.js's trustedStatePath), which every
// session, agent and Preview has hidden, at editor-private/accounts/git-identity/<key>.json, where <key> is the
// sha256 of the person's key: their Vibe64 username where each person has their own account, "local" on a
// single-account install. Each write replaces the file atomically and adds one to its version, so whichever server
// reads it next reads one whole record; a session's speaker record copies the version with the identity.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { execFileCommand } from "@local/vibe64-execution/server/commandSpawner";
import { fallbackGitIdentity } from "@local/vibe64-execution/server/gitIdentityEnv";
import { writeJsonFileAtomic } from "./atomicFile.js";
import { isMissingPathError, isPlainObject, vibe64Error } from "./core.js";
import { sha256Hex } from "./sha256Hex.js";
import { trustedStatePath } from "./trustedSessionRecords.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const ACCOUNT_GIT_IDENTITY_DIRECTORY = ["accounts", "git-identity"];
const ACCOUNT_GIT_IDENTITY_SCHEMA = 1;
const MAX_VALUE_LENGTH = 512;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const COMMIT_IDENTITY_UNKNOWN_CODE = "vibe64_session_commit_identity_unknown";
const GIT_CONFIG_READ_TIMEOUT_MS = 10_000;

// readable-check: allow no-process-state - per-process: where this server reads people's Account identities and its account mode, set once at boot, never a cache of identities
const commitIdentitySources = { accountMode: "local", accountStore: null, workspace: "" };

/**
 * Whose record a person's is: "local" on a single-account install (whatever its account is called), else their
 * Vibe64 username. Accounts' writers and Terminals' speaker record use this one rule.
 * @param {{ accountMode?: string, userKey?: string }} person
 */
function accountGitIdentityPersonKey({ accountMode = "", userKey = "" } = {}) {
  return toText(accountMode) === "user" ? toText(userKey) : "local";
}

function personKeyOf(value = "") {
  const key = toText(value);
  if (!key) throw vibe64Error("An Account Git identity belongs to a person.", "vibe64_account_git_identity_person_required");
  return key;
}

function accountGitIdentityPath(systemRoot = "", personKey = "") {
  const root = toText(systemRoot);
  if (!root) throw vibe64Error("Account Git identities require the Vibe64 system root.", "vibe64_account_git_identity_root_required");
  return trustedStatePath(path.resolve(root), ...ACCOUNT_GIT_IDENTITY_DIRECTORY, `${sha256Hex(personKeyOf(personKey))}.json`);
}

/** The name and email as a record keeps them, or a refusal naming what is wrong. */
function normalizedIdentity(value = {}) {
  const name = toText(value.name).replace(/\s+/gu, " ");
  const email = toText(value.email);
  if (!name || /\p{Cc}/u.test(name) || name.length > MAX_VALUE_LENGTH) {
    throw vibe64Error("An Account Git identity needs a name.", "vibe64_account_git_identity_invalid");
  }
  if (!EMAIL.test(email) || email.length > MAX_VALUE_LENGTH) {
    throw vibe64Error("An Account Git identity needs a valid email address.", "vibe64_account_git_identity_invalid");
  }
  return { email, name };
}

/** A stored record, or null for one that is missing or that this release cannot read. */
function storedRecord(text, personKey) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(value) || value.schema !== ACCOUNT_GIT_IDENTITY_SCHEMA || value.personKey !== personKey) return null;
  if (!Number.isSafeInteger(value.version) || value.version < 1) return null;
  try {
    return { ...normalizedIdentity(value), personKey, version: value.version };
  } catch {
    return null;
  }
}

/**
 * @param {{ systemRoot: string }} options
 */
function createAccountGitIdentityStore({ systemRoot = "" } = {}) {
  const root = toText(systemRoot);
  accountGitIdentityPath(root, "check");

  /**
   * The person's record, `{ name, email, personKey, version }`, or null when they have none.
   * @param {string} personKey
   */
  async function read(personKey) {
    const key = personKeyOf(personKey);
    try {
      return storedRecord(await readFile(accountGitIdentityPath(root, key), "utf8"), key);
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
  }

  /**
   * Writes the person's record, one version past the one there; `onlyIfMissing` leaves an existing record as it is
   * (the operator's fill of existing people). Resolves to `{ record, written }`.
   * @param {string} personKey @param {{ name: string, email: string }} identity @param {{ onlyIfMissing?: boolean }} [options]
   */
  async function write(personKey, identity, { onlyIfMissing = false } = {}) {
    const key = personKeyOf(personKey);
    const value = normalizedIdentity(identity);
    const existing = await read(key);
    if (existing && onlyIfMissing) return { record: existing, written: false };
    const record = { ...value, personKey: key, schema: ACCOUNT_GIT_IDENTITY_SCHEMA, version: (existing?.version || 0) + 1 };
    await writeJsonFileAtomic(accountGitIdentityPath(root, key), record, { directoryMode: 0o700, fileMode: 0o600 });
    const { schema: _schema, ...written } = record;
    return {
      record: written,
      written: true
    };
  }

  return Object.freeze({
    read,
    write
  });
}

/**
 * Sets, once at boot, where this server reads a person's Account Git identity when it resolves whom their commits name:
 * the editor's Account store, whether each person has their own account ("user") or the install has one ("local"), and
 * the workspace a stand-in's email names.
 * @param {{ accountMode?: string, accountStore?: { read: (personKey: string) => Promise<object | null> } | null,
 *   workspace?: string }} sources
 */
function configureAccountCommitIdentities({ accountMode = "local", accountStore = null, workspace = "" } = {}) {
  commitIdentitySources.accountMode = toText(accountMode) === "user" ? "user" : "local";
  commitIdentitySources.accountStore = accountStore;
  commitIdentitySources.workspace = toText(workspace);
}

const gitPerson = (name = "", email = "") => ({ email: toText(email), name: toText(name) });

/**
 * The commit identity of a person: their Account record's name and email, else "<person> via Vibe64" (committer
 * Vibe64). Null when no person is named. Reads the Account store once; nothing reads Git config.
 * @param {{ accountMode?: string, userKey?: string }} person their account mode (the server's by default) and Vibe64
 *   username ("local" on a single-account install, whatever it is given)
 * @returns {Promise<{ author: { name: string, email: string }, committer: { name: string, email: string },
 *   personKey: string, source: "account" | "stand-in", version: number } | null>}
 */
async function personCommitIdentity({ accountMode = commitIdentitySources.accountMode, userKey = "" } = {}) {
  const personKey = accountGitIdentityPersonKey({ accountMode, userKey });
  if (!personKey) return null;
  const account = commitIdentitySources.accountStore ? await commitIdentitySources.accountStore.read(personKey) : null;
  if (account) {
    const named = gitPerson(account.name, account.email);
    return { author: named, committer: named, personKey, source: "account", version: account.version };
  }
  const stand = fallbackGitIdentity({ userKey: personKey, workspace: commitIdentitySources.workspace });
  return {
    author: gitPerson(stand.authorName, stand.authorEmail),
    committer: gitPerson(stand.committerName, stand.committerEmail),
    personKey,
    source: "stand-in",
    version: 0
  };
}

/**
 * The commit identity of the person a request comes from (`vibe64User`), for a commit made outside any session (a new
 * project's first commit), or a refusal when no person is behind it where each person has their own account. Never
 * the editor's own account.
 * @param {{ username?: string, osUsername?: string } | null} vibe64User
 */
async function creatorCommitIdentity(vibe64User = null) {
  const userKey = toText(vibe64User?.username || vibe64User?.osUsername);
  const identity = await personCommitIdentity({ userKey });
  if (!identity) {
    throw vibe64Error(
      "Vibe64 can't tell who this commit is for: no person is behind this request. Nothing was committed.",
      COMMIT_IDENTITY_UNKNOWN_CODE
    );
  }
  return identity;
}

/**
 * One Git config value of the account whose home is `home`, as `git config --global` reads it there: "" when it is
 * not set (Git's exit 1), a rejection saying why when Git could not read it (a home this account may not read).
 */
async function homeGitConfigValue(home, key, searchPath) {
  try {
    const { stdout } = await execFileCommand("git", ["config", "--global", "--get", key], {
      env: { HOME: home, PATH: searchPath || "/usr/bin:/bin", XDG_CONFIG_HOME: path.join(home, ".config") },
      timeout: GIT_CONFIG_READ_TIMEOUT_MS
    });
    return String(stdout).trim();
  } catch (error) {
    if (error?.code === 1) return "";
    throw new Error(toText(error?.stderr) || toText(error?.message) || "git config failed", { cause: error });
  }
}

/**
 * The Git name and email in the global Git config of the account whose home is `home`: only for filling a person's
 * Account record once (a local install's account when it is made, the operator's data fix), never to name a commit.
 * @param {string} home @param {{ searchPath?: string }} [options] the PATH Git is found on
 * @returns {Promise<{ name: string, email: string }>}
 */
async function readHomeGitIdentity(home, { searchPath = "" } = {}) {
  const [name, email] = await Promise.all([
    homeGitConfigValue(home, "user.name", searchPath),
    homeGitConfigValue(home, "user.email", searchPath)
  ]);
  return { email, name };
}

/**
 * Fills each person's missing Account Git identity record from their Git config, through the record writer, never
 * replacing one they have. Reports each person: filled, already recorded, or not filled and why.
 * @param {{ store: ReturnType<typeof createAccountGitIdentityStore>,
 *   people: Array<{ personKey: string, home?: string, osUser?: string }>,
 *   readGitIdentity: (person: { personKey: string, home?: string, osUser?: string }) => Promise<{ name: string, email: string }> }} input
 * @returns {Promise<Array<{ person: string, outcome: "filled" | "already-recorded" | "not-filled", reason?: string,
 *   name?: string, email?: string }>>}
 */
async function fillAccountGitIdentities({ store, people, readGitIdentity }) {
  const report = [];
  for (const person of people) {
    if (await store.read(person.personKey)) {
      report.push({ outcome: "already-recorded", person: person.personKey });
      continue;
    }
    let identity;
    try {
      identity = await readGitIdentity(person);
    } catch (error) {
      report.push({ outcome: "not-filled", person: person.personKey, reason: `their Git config could not be read: ${error?.message || error}` });
      continue;
    }
    if (!identity?.name || !identity?.email) {
      report.push({ outcome: "not-filled", person: person.personKey, reason: "their Git config has no user.name and user.email" });
      continue;
    }
    if (!EMAIL.test(identity.email)) {
      report.push({ outcome: "not-filled", person: person.personKey, reason: `their Git email "${identity.email}" is not an email address` });
      continue;
    }
    let outcome;
    try {
      outcome = await store.write(person.personKey, identity, { onlyIfMissing: true });
    } catch (error) {
      report.push({ outcome: "not-filled", person: person.personKey, reason: `their Git name and email could not be recorded: ${error?.message || error}` });
      continue;
    }
    const { record, written } = outcome;
    report.push(written
      ? { email: record.email, name: record.name, outcome: "filled", person: person.personKey }
      : { outcome: "already-recorded", person: person.personKey });
  }
  return report;
}

export {
  accountGitIdentityPath,
  accountGitIdentityPersonKey,
  configureAccountCommitIdentities,
  createAccountGitIdentityStore,
  creatorCommitIdentity,
  fillAccountGitIdentities,
  personCommitIdentity,
  readHomeGitIdentity
};
