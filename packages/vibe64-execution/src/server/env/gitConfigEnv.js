import path from "node:path";

import {
  normalizeText
} from "../normalize.js";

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

const GITHUB_CREDENTIAL_HELPER_GIT_CONFIG = Object.freeze([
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

// The programs a repository's own files make Git run that command-scope config switches off: its hooks (.git/hooks
// and core.hooksPath alike) and its fsmonitor. Command scope outranks the repository's config, and every program the
// command starts inherits it, Git inside Save's and a checkpoint's own child process included.
const EDITOR_GIT_PROGRAMS_OFF_CONFIG = Object.freeze([
  { key: "core.hooksPath", value: "/dev/null" },
  { key: "core.fsmonitor", value: "false" }
]);

/**
 * The editor's own Git on a project's or session's repository (Save, Update, a checkpoint, a session source's making,
 * history) runs none of the programs the repository's own files name: an AI in the session writes that repository's
 * .git, and the editor's command holds what the session's own commands do not, such as Save's push credential in its
 * environment.
 */
function editorGitProgramsOffEnv(env = {}) {
  return applyGitConfigEntriesToEnv(env, EDITOR_GIT_PROGRAMS_OFF_CONFIG);
}

const __testables = Object.freeze({ applyGitConfigEntriesToEnv, githubSshToHttpsGitEnv, gitSafeDirectoryArgs });

export {
  applyGitSafeDirectoriesToEnv,
  editorGitProgramsOffEnv,
  gitCredentialHelpersClearedEnv,
  githubGitNonInteractiveEnv,
  githubHttpsGitTransportEnv,
  githubTokenGitTransportEnv,
  __testables
};
