import { statSync } from "node:fs";
import path from "node:path";

import {
  normalizeText
} from "../normalize.js";
import { hostIsManaged } from "../hostProfile.js";

const GITHUB_SSH_TO_HTTPS_GIT_CONFIG = Object.freeze([
  {
    key: "url.https://github.com/.insteadOf",
    value: "git@github.com:"
  },
  {
    key: "url.https://github.com/.insteadOf",
    value: "ssh://git@github.com/"
  }
]);

// The empty helper first clears every one Git's own config files name (the repository's included), so none of them
// is asked for, or handed, the person's credential.
const GITHUB_CREDENTIAL_HELPER_GIT_CONFIG = Object.freeze([
  { key: "credential.helper", value: "" },
  {
    key: "credential.https://github.com.helper",
    value: "!/usr/bin/env gh auth git-credential"
  }
]);

// The empty helper first clears every one Git's own config files name (the
// repository's included), so only this one runs, and none is handed the token
// to store.
const GITHUB_TOKEN_CREDENTIAL_HELPER_GIT_CONFIG = Object.freeze([
  { key: "credential.helper", value: "" },
  {
    key: "credential.https://github.com.helper",
    value: "!f() { case \"$1\" in get) printf '%s\\n' username=x-access-token \"password=${VIBE64_GIT_AUTH_TOKEN}\" ;; esac; }; f"
  }
]);

function absoluteUniqueGitPaths(paths = []) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(paths) ? paths : [paths]) {
    const normalized = normalizeText(value);
    if (!normalized || !path.isAbsolute(normalized)) {
      continue;
    }
    const resolved = path.resolve(normalized);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    result.push(resolved);
  }
  return result;
}

function applyGitConfigEntriesToEnv(env = {}, entries = []) {
  const output = {
    ...(env && typeof env === "object" && !Array.isArray(env) ? env : {})
  };
  const currentCount = Number.parseInt(String(output.GIT_CONFIG_COUNT || "0"), 10);
  let index = Number.isSafeInteger(currentCount) && currentCount >= 0 ? currentCount : 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const key = normalizeText(entry?.key);
    if (!key) {
      continue;
    }
    output[`GIT_CONFIG_KEY_${index}`] = key;
    output[`GIT_CONFIG_VALUE_${index}`] = String(entry?.value ?? "");
    index += 1;
  }
  output.GIT_CONFIG_COUNT = String(index);
  return output;
}

function gitSafeDirectoryEntries(paths = []) {
  return absoluteUniqueGitPaths(paths).map((directory) => ({
    key: "safe.directory",
    value: directory
  }));
}

function applyGitSafeDirectoriesToEnv(env = {}, directories = []) {
  return applyGitConfigEntriesToEnv(env, gitSafeDirectoryEntries(directories));
}

function gitSafeDirectoryArgs(paths = []) {
  return gitSafeDirectoryEntries(paths).flatMap((entry) => [
    "-c",
    `${entry.key}=${entry.value}`
  ]);
}

function githubGitNonInteractiveEnv() {
  return {
    GH_PROMPT_DISABLED: "1",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat"
  };
}

function githubSshToHttpsGitEnv(env = {}) {
  return applyGitConfigEntriesToEnv(env, GITHUB_SSH_TO_HTTPS_GIT_CONFIG);
}

function githubCredentialHelperGitEnv(env = {}) {
  return applyGitConfigEntriesToEnv(env, GITHUB_CREDENTIAL_HELPER_GIT_CONFIG);
}

function githubTokenCredentialHelperGitEnv(env = {}) {
  return applyGitConfigEntriesToEnv(env, GITHUB_TOKEN_CREDENTIAL_HELPER_GIT_CONFIG);
}

function githubHttpsGitTransportEnv(env = {}) {
  return githubCredentialHelperGitEnv(githubSshToHttpsGitEnv(env));
}

function githubTokenGitTransportEnv(env = {}) {
  return githubTokenCredentialHelperGitEnv(githubSshToHttpsGitEnv(env));
}

// An empty credential.helper, given last at command scope, clears every helper
// Git's own config files name, its URL-specific ones too.
function gitCredentialHelpersClearedEnv(env = {}) {
  return applyGitConfigEntriesToEnv(env, [{ key: "credential.helper", value: "" }]);
}

// The programs a repository's own files make Git run that command-scope config switches off. Command scope outranks
// the repository's config, and every program the command starts inherits it, Git inside Save's and a checkpoint's own
// child process included:
// - its hooks (.git/hooks and core.hooksPath alike) and its fsmonitor;
// - askpass, the editor and the pager, which the environment below also names;
// - signing and signature checks (commit, tag and push signing off, no signature shown or verified), and the signing
//   programs themselves set back to Git's own, so a repository's gpg.*program is never started;
// - the ext:: transport, which runs a command a remote URL names;
// - recursion into submodules, whose own config is never read.
// What no command-scope config can switch off (filter, diff and merge drivers, config hooks, an ssh command, a
// credential helper and the rest of GIT_REPOSITORY_REFUSED_CONFIG) is refused before the command runs, from a read of
// the repository's own config (gitRepositoryConfigRefusal).
const EDITOR_GIT_PROGRAMS_OFF_CONFIG = Object.freeze([
  { key: "core.hooksPath", value: "/dev/null" },
  { key: "core.fsmonitor", value: "false" },
  { key: "core.askPass", value: "" },
  { key: "core.editor", value: ":" },
  { key: "core.pager", value: "cat" },
  { key: "sequence.editor", value: ":" },
  { key: "commit.gpgSign", value: "false" },
  { key: "tag.gpgSign", value: "false" },
  { key: "push.gpgSign", value: "false" },
  { key: "merge.verifySignatures", value: "false" },
  { key: "log.showSignature", value: "false" },
  { key: "gpg.program", value: "gpg" },
  { key: "gpg.openpgp.program", value: "gpg" },
  { key: "gpg.x509.program", value: "gpgsm" },
  { key: "gpg.ssh.program", value: "ssh-keygen" },
  { key: "protocol.ext.allow", value: "never" },
  { key: "fetch.recurseSubmodules", value: "false" },
  { key: "push.recurseSubmodules", value: "no" },
  { key: "submodule.recurse", value: "false" }
]);
// The environment outranks the config for these: no editor, sequence editor or pager the repository names, and no
// replace ref (refs/replace, which the session writes) swapping one object for another in what the editor reads.
const EDITOR_GIT_PROGRAMS_OFF_ENV = Object.freeze({
  GIT_EDITOR: ":",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_PAGER: "cat",
  GIT_SEQUENCE_EDITOR: ":",
  PAGER: "cat"
});
const NO_GLOBAL_GIT_CONFIG = "/dev/null";
const OTHERS_MAY_WRITE = 0o022;

/** The global config files Git reads with `env`, as `git config --global` names them. */
function globalGitConfigFiles(env = {}) {
  if (Object.hasOwn(env, "GIT_CONFIG_GLOBAL")) return [String(env.GIT_CONFIG_GLOBAL)];
  const home = normalizeText(env.HOME);
  const configHome = normalizeText(env.XDG_CONFIG_HOME) || (path.isAbsolute(home) ? path.join(home, ".config") : "");
  return [
    path.isAbsolute(configHome) ? path.join(configHome, "git", "config") : "",
    path.isAbsolute(home) ? path.join(home, ".gitconfig") : ""
  ].filter(Boolean);
}

/** Only root and this process's own account may write it, and no group or other user. */
function writableOnlyByOwnAccount(file) {
  const entry = statSync(file);
  return (entry.uid === 0 || entry.uid === process.getuid()) && (entry.mode & OTHERS_MAY_WRITE) === 0;
}

/**
 * Whether each global config file Git would read, and the folder that holds it (or the nearest one that exists, where
 * it could be made), is the editor's own: a file another account can write, or put in place, would name programs.
 */
function globalGitConfigIsOwn(env = {}) {
  return globalGitConfigFiles(env).every((file) => {
    if (file === NO_GLOBAL_GIT_CONFIG) return true;
    if (!path.isAbsolute(file)) return false;
    try {
      let folder = path.dirname(file);
      while (!pathExists(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
      return writableOnlyByOwnAccount(folder) && (!pathExists(file) || writableOnlyByOwnAccount(file));
    } catch {
      return false;
    }
  });
}

function pathExists(file) {
  try {
    statSync(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * `env` reading no global Git config a session can write: such a file would name programs as the repository's own
 * config could. Git then reads none (GIT_CONFIG_GLOBAL=/dev/null). On a managed host (its profile names a privileged
 * helper) every session runs as the editor's own account, so no global config is the editor's alone, its own home's
 * and config folder's included: its Git there never reads one, and takes what it needs at command scope (identity,
 * safe.directory, transport). On a person's own computer it reads one only root or the editor's account can write, the
 * person's own. An env with no HOME, XDG_CONFIG_HOME or GIT_CONFIG_GLOBAL is left as it is there: the folders it gets
 * later are checked then.
 */
function editorGitGlobalConfigEnv(env = {}) {
  const output = { ...(env && typeof env === "object" && !Array.isArray(env) ? env : {}) };
  if (hostIsManaged()) return { ...output, GIT_CONFIG_GLOBAL: NO_GLOBAL_GIT_CONFIG };
  const named = ["GIT_CONFIG_GLOBAL", "HOME", "XDG_CONFIG_HOME"].some((name) => Object.hasOwn(output, name));
  if (!named || globalGitConfigIsOwn(output)) return output;
  return { ...output, GIT_CONFIG_GLOBAL: NO_GLOBAL_GIT_CONFIG };
}

/**
 * The editor's own Git on a project's or session's repository (Save, Update, a checkpoint, a session source's making,
 * history) runs none of the programs the repository's own files name: an AI in the session writes that repository's
 * .git, and the editor's command holds what the session's own commands do not, such as Save's push credential in its
 * environment. This switches off every one the environment can (EDITOR_GIT_PROGRAMS_OFF_CONFIG and _ENV) and reads no
 * global config a session can write (editorGitGlobalConfigEnv); gitRepositoryConfigRefusal refuses the rest.
 */
function editorGitProgramsOffEnv(env = {}) {
  return editorGitGlobalConfigEnv({
    ...applyGitConfigEntriesToEnv(env, EDITOR_GIT_PROGRAMS_OFF_CONFIG),
    ...EDITOR_GIT_PROGRAMS_OFF_ENV
  });
}

const TLS_SETTING = "a TLS setting under which another program could read what Git sends";
// Repository config naming a program that no environment switches off, or a TLS setting. Keys as `git config --list`
// shows them, in lower case. Any Git command can run a config hook; one that talks to a remote can run the second list
// too, and one that merges, checks out, adds or diffs the third.
const HOOK_REFUSED_CONFIG = Object.freeze([
  [/^hook\..+\.command$/u, "a hook Git runs"]
]);
const REMOTE_REFUSED_CONFIG = Object.freeze([
  [/^core\.alternaterefscommand$/u, "a program Git runs"],
  [/^http\.(?:.+\.)?(?:curloptresolve|sslcainfo|sslcapath)$/u, TLS_SETTING]
]);
// Programs Git runs to reach a remote over ssh, git:// or a local path, never over HTTPS: a command whose Git may only
// use HTTPS (GIT_ALLOW_PROTOCOL=https) cannot start them.
const NON_HTTPS_REMOTE_REFUSED_CONFIG = Object.freeze([
  [/^core\.(?:gitproxy|sshcommand)$/u, "a program Git runs to reach a remote"],
  [/^remote\..+\.(?:receivepack|uploadpack)$/u, "a program Git runs to reach a remote"]
]);
const WORK_TREE_REFUSED_CONFIG = Object.freeze([
  [/^diff\.(?:external|.+\.(?:command|textconv))$/u, "a diff program Git runs"],
  [/^filter\..+\.(?:clean|process|smudge)$/u, "a filter program Git runs"],
  [/^lfs\.(?:customtransfer\..+\.path|extension\..+\.(?:clean|smudge))$/u, "a program Git LFS runs"],
  [/^merge\..+\.driver$/u, "a merge driver Git runs"],
  [/^core\.worktree$/u, "a work tree in another folder, which Git would read and change in place of this one"]
]);
// Git LFS's own settings: its filter (`git lfs install --local` writes filter.lfs.*) and its programs.
const GIT_LFS_SETTING = /^(?:filter\.lfs\.|lfs\.)/u;
// What a refusal of a Git LFS setting adds: what is refused, and what a project that needs Git LFS does instead.
const GIT_LFS_ADVICE = "That setting is Git LFS's, and Vibe64's own Git never runs Git LFS: Save, Update and Genesis " +
  "refuse a repository whose own config runs it, rather than commit or read its LFS files without it. If the project " +
  "doesn't use Git LFS, `git lfs uninstall --local` removes it. If it needs Git LFS, move its files out of LFS first " +
  "(`git lfs migrate export --everything --include=\"<patterns>\"` on a computer of your own, which rewrites the " +
  "project's history, then push), or work on it outside Vibe64.";
// Git operations that only talk to the remote, and ones that never do.
const GIT_NETWORK_OPERATIONS = new Set(["fetch", "ls-remote", "push", "remote"]);
const GIT_LOCAL_OPERATIONS = new Set(["add", "am", "apply", "blame", "branch", "cat-file", "check-attr", "check-ignore",
  "checkout", "cherry-pick", "clean", "commit", "commit-tree", "count-objects", "describe", "diff", "diff-files",
  "diff-index", "diff-tree", "for-each-ref", "format-patch", "grep", "hash-object", "log", "ls-files", "ls-tree",
  "merge", "merge-base", "mv", "name-rev", "notes", "prune", "read-tree", "rebase", "reset", "restore", "rev-list",
  "rev-parse", "revert", "rm", "show", "show-ref", "status", "switch", "symbolic-ref", "tag", "update-index",
  "update-ref", "worktree", "write-tree"]);
const GIT_FALSE = /^(?:false|no|off|0|)$/iu;
const BUILTIN_MERGE_STRATEGIES = new Set(["octopus", "ort", "ours", "recursive", "resolve", "subtree"]);
// `git config` over the repository's own config files, and every file they include, with each entry's scope and file.
const GIT_REPOSITORY_CONFIG_READ_ARGS = Object.freeze(["config", "--list", "--includes", "--show-scope", "--show-origin", "-z"]);
const REPOSITORY_SCOPES = new Set(["local", "worktree"]);
// The repository's own config file, which Git names from its top folder, not a file it includes.
const REPOSITORY_CONFIG_FILE = /(?:^|\/)config(?:\.worktree)?$/u;

/**
 * @typedef {object} GitRepositoryConfigScope what the command does
 * @property {boolean} [networkOnly] it only talks to the remote (GIT_NETWORK_OPERATIONS)
 * @property {boolean} [localOnly] it never talks to a remote (GIT_LOCAL_OPERATIONS)
 * @property {boolean} [helpersCleared] its transport clears every credential helper Git's config files name
 * @property {boolean} [httpsOnly] its Git may reach a remote over HTTPS only (GIT_ALLOW_PROTOCOL=https)
 */

/**
 * Why repository config would make Git run a program, or "".
 * @param {string} key as Git lists it
 * @param {string | null} value null for a key given without one
 * @param {GitRepositoryConfigScope} [options]
 */
function gitRepositoryConfigRefusalReason(key, value, {
  helpersCleared = false,
  httpsOnly = false,
  localOnly = false,
  networkOnly = false
} = {}) {
  const name = String(key || "").toLowerCase();
  const refused = [
    ...HOOK_REFUSED_CONFIG,
    ...(localOnly ? [] : REMOTE_REFUSED_CONFIG),
    ...(localOnly || httpsOnly ? [] : NON_HTTPS_REMOTE_REFUSED_CONFIG),
    ...(networkOnly ? [] : WORK_TREE_REFUSED_CONFIG)
  ].find(([pattern]) => pattern.test(name));
  if (refused) return refused[1];
  if (!localOnly) {
    // An empty helper only clears the ones before it.
    if (!helpersCleared && /^credential\.(?:.+\.)?helper$/u.test(name) && String(value ?? "").trim()) {
      return "a credential helper Git runs and hands the credential";
    }
    if (/^http\.(?:.+\.)?sslverify$/u.test(name) && value !== null && GIT_FALSE.test(value.trim())) return TLS_SETTING;
  }
  if (!networkOnly && /^pull\.(?:octopus|twohead)$/u.test(name) &&
      String(value ?? "").split(/\s+/u).some((strategy) => strategy && !BUILTIN_MERGE_STRATEGIES.has(strategy))) {
    return "a merge strategy, a program Git runs";
  }
  return "";
}

/** `git config --list --show-scope --show-origin -z` entries. */
function gitRepositoryConfigEntries(stdout = "") {
  const fields = String(stdout || "").split("\0");
  const entries = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [scope, origin, item] = fields.slice(index, index + 3);
    const newline = item.indexOf("\n");
    entries.push({
      key: newline >= 0 ? item.slice(0, newline) : item,
      origin: origin.replace(/^file:/u, ""),
      scope,
      value: newline >= 0 ? item.slice(newline + 1) : null
    });
  }
  return entries;
}

/**
 * The first entry of the repository's own config (local and worktree scope, with what they include) that names a
 * program the command could run, with why and how to remove it, and `advice` for a setting that is Git LFS's (what is
 * refused and what to do when the project needs Git LFS; "" for any other); null when there is none. The host's own
 * config (system) is root's, and the global config the editor's Git reads only the person's own
 * (editorGitGlobalConfigEnv).
 * @param {string} stdout what GIT_REPOSITORY_CONFIG_READ_ARGS printed, where the command runs
 * @param {GitRepositoryConfigScope} [options]
 * @returns {{ key: string, origin: string, reason: string, remove: string, advice: string } | null}
 */
function gitRepositoryConfigRefusal(stdout = "", options = {}) {
  for (const { key, origin, scope, value } of gitRepositoryConfigEntries(stdout)) {
    const reason = REPOSITORY_SCOPES.has(scope) ? gitRepositoryConfigRefusalReason(key, value, options) : "";
    if (reason) {
      const file = REPOSITORY_CONFIG_FILE.test(origin) ? `--${scope}` : `--file ${origin}`;
      const advice = GIT_LFS_SETTING.test(key.toLowerCase()) ? GIT_LFS_ADVICE : "";
      return { key, origin, reason, remove: `git config ${file} --unset-all ${key}`, advice };
    }
  }
  return null;
}

const __testables = Object.freeze({ applyGitConfigEntriesToEnv, githubSshToHttpsGitEnv, gitSafeDirectoryArgs });

export {
  applyGitSafeDirectoriesToEnv,
  editorGitGlobalConfigEnv,
  editorGitProgramsOffEnv,
  GIT_LOCAL_OPERATIONS,
  GIT_NETWORK_OPERATIONS,
  GIT_REPOSITORY_CONFIG_READ_ARGS,
  gitRepositoryConfigEntries,
  gitRepositoryConfigRefusal,
  gitRepositoryConfigRefusalReason,
  gitCredentialHelpersClearedEnv,
  githubGitNonInteractiveEnv,
  githubHttpsGitTransportEnv,
  githubTokenGitTransportEnv,
  __testables
};
