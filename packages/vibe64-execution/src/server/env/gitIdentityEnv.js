import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { execFileCommand, spawnCommand } from "../engines/commandSpawner.js";
import {
  firstText,
  normalizeText,
  recordValue
} from "../normalize.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const GIT_AUTHOR_NAME_ENV = "GIT_AUTHOR_NAME";
const GIT_AUTHOR_EMAIL_ENV = "GIT_AUTHOR_EMAIL";
const GIT_COMMITTER_NAME_ENV = "GIT_COMMITTER_NAME";
const GIT_COMMITTER_EMAIL_ENV = "GIT_COMMITTER_EMAIL";
const FALLBACK_EMAIL_DOMAIN = ".users.vibe64.invalid";
const GIT_CONFIG_READ_TIMEOUT_MS = 2_000;
// The one-time fill of a person's Account Git identity reads their home's Git config once, not per command.
const HOME_GIT_CONFIG_READ_TIMEOUT_MS = 10_000;
const GIT_CONFIG_IDENTITY_ARGS = ["config", "--get-regexp", "^user\\.(name|email)$"];
// How long one read answers later commands with the same directory and env.
// Editing the global config file ends it at once (see globalGitConfigRevision);
// this bounds the files a revision can't see: includes, system and repository config.
const GIT_CONFIG_IDENTITY_TTL_MS = 30_000;
// The two lines that give Git the person's own name and email.
const GIT_IDENTITY_COMMANDS = [
  "git config --global user.name \"Your Name\"",
  "git config --global user.email \"you@example.com\""
].join("\n");

// A label of the stand-in's address. The workspace's is a domain label (letters, digits, hyphens); the account's is the
// address's local part, where an underscore is kept, so an account such as sam_shop keeps its own name.
function sanitizeEmailLabel(value = "", fallback = "vibe64", { localPart = false } = {}) {
  return normalizeText(value)
    .toLowerCase()
    .replace(localPart ? /[^a-z0-9_-]+/gu : /[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63) || fallback;
}

function configuredGitIdentity(...records) {
  for (const value of records) {
    const record = recordValue(value);
    const user = recordValue(record.user);
    const name = firstText(
      record.name,
      record.userName,
      record.user_name,
      record.gitUserName,
      record.git_user_name,
      user.name,
      user.userName,
      user.user_name
    );
    const email = firstText(
      record.email,
      record.userEmail,
      record.user_email,
      record.gitUserEmail,
      record.git_user_email,
      user.email,
      user.userEmail,
      user.user_email
    );
    if (name && email) {
      return {
        authorEmail: email,
        authorName: name,
        committerEmail: email,
        committerName: name,
        source: "configured"
      };
    }
  }
  return null;
}

function githubGitIdentity(github = {}) {
  const record = recordValue(github);
  const name = firstText(record.name, record.displayName, record.login, record.username);
  const email = firstText(record.email, record.publicEmail, record.verifiedEmail);
  if (!name || !email) {
    return null;
  }
  return {
    authorEmail: email,
    authorName: name,
    committerEmail: email,
    committerName: name,
    source: "github"
  };
}

function fallbackGitIdentity({
  workspace = "",
  userKey = ""
} = {}) {
  const safeUser = sanitizeEmailLabel(userKey, "user", { localPart: true });
  const safeWorkspace = sanitizeEmailLabel(workspace, "local");
  return {
    authorEmail: `${safeUser}@${safeWorkspace}${FALLBACK_EMAIL_DOMAIN}`,
    authorName: `${safeUser} via Vibe64`,
    committerEmail: `vibe64@${safeWorkspace}${FALLBACK_EMAIL_DOMAIN}`,
    committerName: "Vibe64",
    source: "fallback"
  };
}

function absoluteDirectory(value = "") {
  const directory = normalizeText(value);
  return directory && path.isAbsolute(directory) ? directory : "";
}

function existingDirectorySync(value = "") {
  const directory = absoluteDirectory(value);
  try {
    return directory && statSync(directory).isDirectory() ? directory : "";
  } catch {
    return "";
  }
}

async function existingDirectory(value = "") {
  const directory = absoluteDirectory(value);
  return directory && await stat(directory).then((entry) => entry.isDirectory(), () => false) ? directory : "";
}

/**
 * Every scope is listed from lowest to highest priority; the last value wins.
 */
function gitConfigIdentityValues(stdout = "") {
  const values = {};
  for (const line of String(stdout || "").split("\n")) {
    const match = /^user\.(name|email)(?: (.*))?$/iu.exec(line);
    if (match) values[match[1].toLowerCase()] = normalizeText(match[2]);
  }
  return values;
}

function gitConfigReadOptions(cwd, env) {
  return {
    ...(cwd ? { cwd } : {}),
    env,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_CONFIG_READ_TIMEOUT_MS
  };
}

/**
 * Exit 1 means no user.name or user.email is set. Any other failure yields
 * null values; `transient` marks a read that never finished, as below. This
 * read starts git itself, the one finite command that does
 * (tests/server/commandSpawnerOwnership.unit.test.js lists it): a terminal's
 * environment is built synchronously and cannot wait for the spawner's reply.
 */
function readGitConfigIdentitySync(cwd, env) {
  const result = spawnSync("git", GIT_CONFIG_IDENTITY_ARGS, { ...gitConfigReadOptions(cwd, env), encoding: "utf8" });
  if (result.error || result.signal) return { transient: true, values: null };
  return { transient: false, values: result.status === 0 || result.status === 1 ? gitConfigIdentityValues(result.stdout) : null };
}

/**
 * The same read without holding the server's thread, started by the command
 * spawner. `transient` marks a read that never finished (git missing, a spawn
 * error, the timeout), which a memo must not keep.
 */
function readGitConfigIdentity(cwd, env) {
  return new Promise((resolve) => {
    const stdout = [];
    let settled = false;
    const { stdio, timeout, ...options } = gitConfigReadOptions(cwd, env);
    const child = spawnCommand("git", GIT_CONFIG_IDENTITY_ARGS, { ...options, stdio });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    child.on("stdout", (chunk) => stdout.push(chunk));
    child.once("error", () => settle({ transient: true, values: null }));
    child.once("close", (status, signal) => {
      const values = status === 0 || status === 1 ? gitConfigIdentityValues(Buffer.concat(stdout).toString("utf8")) : null;
      settle(signal ? { transient: true, values: null } : { transient: false, values });
    });
  });
}

function gitConfigIdentity(values = null) {
  if (!values?.name || !values?.email) return null;
  return {
    authorEmail: values.email,
    authorName: values.name,
    committerEmail: values.email,
    committerName: values.name,
    source: "git-config"
  };
}

/**
 * Runs with the command's env, but finds git on the server's own PATH: an
 * agent PATH can start with Vibe64's git shim, which this process serves.
 */
function gitConfigReadEnv(env = {}) {
  return { ...env, PATH: process.env.PATH || env.PATH };
}

/**
 * The files `git config --global` writes. A change to any of them is seen on
 * the next command, so Health and the next Save follow Save Git identity at once.
 */
function globalGitConfigPaths(env = {}) {
  if (Object.hasOwn(env, "GIT_CONFIG_GLOBAL")) return [String(env.GIT_CONFIG_GLOBAL)];
  const home = absoluteDirectory(env.HOME);
  const configHome = normalizeText(env.XDG_CONFIG_HOME) || (home ? path.join(home, ".config") : "");
  return [
    configHome ? path.join(configHome, "git", "config") : "",
    home ? path.join(home, ".gitconfig") : ""
  ].filter(Boolean);
}

async function globalGitConfigRevision(env = {}) {
  const revisions = await Promise.all(globalGitConfigPaths(env).map((file) => stat(file).then(
    (entry) => `${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`,
    () => "missing"
  )));
  return revisions.join("|");
}

function globalGitConfigRevisionSync(env = {}) {
  return globalGitConfigPaths(env).map((file) => {
    try {
      const entry = statSync(file);
      return `${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`;
    } catch {
      return "missing";
    }
  }).join("|");
}

// Shared by the asynchronous and synchronous reads, so either answers the other.
// readable-check: allow no-process-state - per-process: Git config identity reads, kept while the config files keep their revision, for at most 30 seconds
const gitConfigIdentityReads = new Map();

function gitConfigReadKey(repositoryDirectory, homeDirectory, env) {
  const entries = Object.entries(env).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([repositoryDirectory, homeDirectory, entries])).digest("hex");
}

/**
 * The repository's view (its own config wins there), else the HOME's view.
 */
async function readPersonGitConfigValues(repositoryDirectory, homeDirectory, env) {
  const repository = repositoryDirectory ? await readGitConfigIdentity(repositoryDirectory, env) : null;
  if (repository?.values) return repository;
  const home = await readGitConfigIdentity(homeDirectory, env);
  return { transient: Boolean(repository?.transient || home.transient), values: home.values };
}

function readPersonGitConfigValuesSync(repositoryDirectory, homeDirectory, env) {
  const repository = repositoryDirectory ? readGitConfigIdentitySync(repositoryDirectory, env) : null;
  if (repository?.values) return repository;
  const home = readGitConfigIdentitySync(homeDirectory, env);
  return { transient: Boolean(repository?.transient || home.transient), values: home.values };
}

/** The memo entry still answering this key, after dropping every expired one. */
function currentGitConfigRead(key, revision, now) {
  const cached = gitConfigIdentityReads.get(key);
  if (cached && cached.revision === revision && cached.expiresAt > now) return cached;
  for (const [entryKey, entry] of gitConfigIdentityReads) {
    if (entry.expiresAt <= now) gitConfigIdentityReads.delete(entryKey);
  }
  return null;
}

/**
 * One read answers every command with the same directories and env (the full
 * env, so include and GIT_CONFIG_* overrides keep their effect) until the TTL
 * ends or the global config file changes. Concurrent commands share one read.
 */
async function memoizedPersonGitConfigValues(repositoryDirectory, homeDirectory, env) {
  const key = gitConfigReadKey(repositoryDirectory, homeDirectory, env);
  const revision = await globalGitConfigRevision(env);
  const now = Date.now();
  const cached = currentGitConfigRead(key, revision, now);
  if (cached) return (await cached.read).values;
  const entry = {
    expiresAt: now + GIT_CONFIG_IDENTITY_TTL_MS,
    read: readPersonGitConfigValues(repositoryDirectory, homeDirectory, env),
    revision
  };
  gitConfigIdentityReads.set(key, entry);
  const outcome = await entry.read;
  if (outcome.transient) {
    if (gitConfigIdentityReads.get(key) === entry) gitConfigIdentityReads.delete(key);
  } else {
    entry.values = outcome.values;
  }
  return outcome.values;
}

/**
 * The same memo for a builder that must stay synchronous: it answers from a
 * finished read, else reads while the caller waits and keeps that read.
 */
function memoizedPersonGitConfigValuesSync(repositoryDirectory, homeDirectory, env) {
  const key = gitConfigReadKey(repositoryDirectory, homeDirectory, env);
  const revision = globalGitConfigRevisionSync(env);
  const now = Date.now();
  const cached = currentGitConfigRead(key, revision, now);
  if (cached && Object.hasOwn(cached, "values")) return cached.values;
  const outcome = readPersonGitConfigValuesSync(repositoryDirectory, homeDirectory, env);
  if (!outcome.transient) {
    gitConfigIdentityReads.set(key, {
      expiresAt: now + GIT_CONFIG_IDENTITY_TTL_MS,
      read: Promise.resolve(outcome),
      revision,
      values: outcome.values
    });
  }
  return outcome.values;
}

/**
 * The person's own Git configuration, read by git itself so global, XDG,
 * include and repository-local rules all apply.
 */
async function personGitConfigIdentity({ cwd = "", env = null } = {}) {
  if (!env || typeof env !== "object") return null;
  const [repositoryDirectory, homeDirectory] = await Promise.all([existingDirectory(cwd), existingDirectory(env.HOME)]);
  return gitConfigIdentity(await memoizedPersonGitConfigValues(repositoryDirectory, homeDirectory, gitConfigReadEnv(env)));
}

/**
 * The same identity for a builder that must stay synchronous (the Codex runtime
 * context, rebuilt for each Codex runtime it describes): the shared memo answers it,
 * and only a missing or ended read holds the caller. Commands use the read above.
 */
function personGitConfigIdentitySync({ cwd = "", env = null } = {}) {
  if (!env || typeof env !== "object") return null;
  return gitConfigIdentity(memoizedPersonGitConfigValuesSync(
    existingDirectorySync(cwd),
    existingDirectorySync(env.HOME),
    gitConfigReadEnv(env)
  ));
}

/**
 * The person's Git identity read as that person, supplied by a caller whose
 * command runs under another Unix identity (such as a Save run by the
 * workspace service for a signed-in person), where reading the command's own
 * HOME would find someone else's settings.
 */
function suppliedPersonGitIdentity(value = {}) {
  const record = recordValue(value);
  const name = normalizeText(record.name);
  const email = normalizeText(record.email);
  if (!name || !email) return null;
  return {
    authorEmail: email,
    authorName: name,
    committerEmail: email,
    committerName: name,
    source: "git-config"
  };
}

function isFallbackGitIdentityEmail(email = "") {
  return normalizeText(email).toLowerCase().endsWith(FALLBACK_EMAIL_DOMAIN);
}

/**
 * Order: explicit project/session identity, the person's Git config (as read
 * for them by the caller, else by git with the command's own env), the
 * connected GitHub account, then a clearly marked stand-in.
 */
function explicitGitIdentity({
  env,
  personGitIdentity = null,
  project = {},
  session = {}
}) {
  const metadata = recordValue(session.metadata);
  return configuredGitIdentity(
    project.gitIdentity,
    project.config?.git,
    session.gitIdentity,
    metadata.git_identity,
    {
      name: env.VIBE64_GIT_USER_NAME,
      email: env.VIBE64_GIT_USER_EMAIL
    }
  ) ||
    suppliedPersonGitIdentity(personGitIdentity);
}

function accountOrFallbackGitIdentity({
  actor = {},
  env,
  project = {},
  session = {},
  userKey = ""
}) {
  const metadata = recordValue(session.metadata);
  return githubGitIdentity(project.githubUser || session.githubUser || metadata.github_user) ||
    fallbackGitIdentity({
      workspace: firstText(project.workspace, env.VIBE64_WORKSPACE, env.VIBE64_RUNTIME_NAMESPACE),
      userKey: firstText(
        userKey,
        actor.user?.username,
        env.VIBE64_GIT_USER_KEY,
        env.VIBE64_USER_KEY,
        env.VIBE64_USER,
        env.USER,
        env.LOGNAME
      )
    });
}

async function resolveGitIdentity(options) {
  return explicitGitIdentity(options) ||
    await personGitConfigIdentity(options.gitConfig || {}) ||
    accountOrFallbackGitIdentity(options);
}

function resolveGitIdentitySync(options) {
  return explicitGitIdentity(options) ||
    personGitConfigIdentitySync(options.gitConfig || {}) ||
    accountOrFallbackGitIdentity(options);
}

function identityEnv(identity) {
  return {
    [GIT_AUTHOR_EMAIL_ENV]: identity.authorEmail,
    [GIT_AUTHOR_NAME_ENV]: identity.authorName,
    [GIT_COMMITTER_EMAIL_ENV]: identity.committerEmail,
    [GIT_COMMITTER_NAME_ENV]: identity.committerName
  };
}

/**
 * The GIT_AUTHOR_* and GIT_COMMITTER_* names for one command.
 * @param {{ env: RuntimeEnv, actor?: object, gitConfig?: object, personGitIdentity?: object | null, project?: object, session?: object, userKey?: string }} options
 *   env is the command's base environment: its VIBE64_GIT_USER_* names and workspace
 */
async function gitIdentityEnv(options) {
  return identityEnv(await resolveGitIdentity(options));
}

/**
 * gitIdentityEnv for a caller that must stay synchronous.
 * @param {Parameters<typeof gitIdentityEnv>[0]} options
 */
function gitIdentityEnvSync(options) {
  return identityEnv(resolveGitIdentitySync(options));
}

/**
 * One Git config value of the account whose home is `home`, as `git config --global` reads it there: "" when it is
 * not set (Git's exit 1), a rejection saying why when Git could not read it (a home this account may not read).
 * `execFile` runs Git: as this process's account, or as the person's own when the operator's fill runs as root.
 */
async function homeGitConfigValue(home, key, { execFile, searchPath }) {
  try {
    const { stdout } = await execFile("git", ["config", "--global", "--get", key], {
      env: { HOME: home, PATH: searchPath || "/usr/bin:/bin", XDG_CONFIG_HOME: path.join(home, ".config") },
      timeout: HOME_GIT_CONFIG_READ_TIMEOUT_MS
    });
    return String(stdout).trim();
  } catch (error) {
    if (error?.code === 1) return "";
    throw new Error(normalizeText(error?.stderr) || normalizeText(error?.message) || "git config failed", { cause: error });
  }
}

/**
 * The Git name and email in the global Git config of the account whose home is `home`: only for filling a person's
 * Account record once (a local install's account when it is made, the operator's data fix), never to name a commit.
 * @param {string} home @param {{ searchPath?: string, execFile?: typeof execFileCommand }} [options] the PATH Git is
 *   found on, and what runs it (this process's account by default; the operator's fill runs it as the person)
 * @returns {Promise<{ name: string, email: string }>}
 */
async function readHomeGitIdentity(home, { execFile = execFileCommand, searchPath = "" } = {}) {
  const [name, email] = await Promise.all([
    homeGitConfigValue(home, "user.name", { execFile, searchPath }),
    homeGitConfigValue(home, "user.email", { execFile, searchPath })
  ]);
  return { email, name };
}

export {
  fallbackGitIdentity,
  GIT_IDENTITY_COMMANDS,
  GIT_AUTHOR_EMAIL_ENV,
  GIT_AUTHOR_NAME_ENV,
  GIT_COMMITTER_EMAIL_ENV,
  GIT_COMMITTER_NAME_ENV,
  gitIdentityEnv,
  gitIdentityEnvSync,
  globalGitConfigPaths,
  isFallbackGitIdentityEmail,
  personGitConfigIdentity,
  readHomeGitIdentity
};
