// A local Git command of the AI's runs as real Git in the session: the wrapper starts the Git binary itself, with the
// session's own stdin, stdout, terminal, signals and exit code. The editor only decides where it may run (the places
// of codexGitCommandPlaces.js) and what it runs with: that place's environment, Git config at command scope (which a
// repository's own config cannot override) and, in the source and its copies, the identity its commits take.
//
// It reaches nothing the session's other commands cannot: they run as the same account (the AI's shell is the
// editor's own account, the workspace daemon on a managed host), and no credential of the session's ever reaches it.

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { runtimePackBinPaths } from "@local/vibe64-execution/server";
import { CODEX_GIT_COMMAND_DIR_NAME } from "./codexGitCommandWrappers.js";

// The names the AI's shell has from when its assistant started: in the source and its copies the editor's identity
// replaces them, as the editor's own Git ignored them there before.
const GIT_IDENTITY_ENV_NAMES = Object.freeze(["GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME"]);
const SYSTEM_BIN_DIRECTORIES = Object.freeze(["/usr/local/bin", "/usr/bin", "/bin"]);

let foundGit = "";

/**
 * The Git binary the editor itself runs, where it really is: the host's Git runtime pack, else the first on the
 * editor's own PATH (which no session wrapper is on). An agent's PATH may hold a guard that refuses Git for an
 * undeclared runtime, so the wrapper never searches its own. A session's wrapper is never Git, wherever a link to it
 * lies (a terminal started as root links /usr/local/bin/git to its own): one would answer itself for ever.
 */
function realGitPath() {
  if (foundGit) return foundGit;
  const directories = [...runtimePackBinPaths("git"), ...String(process.env.PATH || "").split(path.delimiter), ...SYSTEM_BIN_DIRECTORIES];
  for (const directory of directories) {
    if (!path.isAbsolute(directory)) continue;
    try {
      const candidate = realpathSync(path.join(directory, "git"));
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile() && !candidate.split(path.sep).includes(CODEX_GIT_COMMAND_DIR_NAME)) {
        return (foundGit = candidate);
      }
    } catch {
      // Not here; the next folder.
    }
  }
  return "";
}

/** Whether `identity` names someone; one that names nobody (the session's record names nobody) gives no commit. */
function named(identity) {
  return Boolean(identity.author.name && identity.author.email && identity.committer.name && identity.committer.email);
}

/**
 * Git config entries that give commits `identity`: the author and committer names and emails, which beat the
 * repository's own user.* and author.* and committer.* settings.
 * @param {{ author: { name: string, email: string }, committer: { name: string, email: string } } | null} identity
 */
function identityConfig(identity) {
  if (!identity || !named(identity)) return [];
  return [
    ["user.name", identity.author.name],
    ["user.email", identity.author.email],
    ["author.name", identity.author.name],
    ["author.email", identity.author.email],
    ["committer.name", identity.committer.name],
    ["committer.email", identity.committer.email]
  ];
}

/**
 * How the wrapper runs a local command: `git` the binary, `env` set and `unset` removed from the shell's environment,
 * `config` added at command scope (GIT_CONFIG_COUNT, after the shell's own).
 * @param {object} input
 * @param {string} input.cwd the command's working directory
 * @param {{ author: { name: string, email: string }, committer: { name: string, email: string } } | null} [input.identity]
 *   the commits' identity, in the source and its copies
 * @param {{ kind: string, root: string }} input.place where it runs
 * @param {Record<string, string>} [input.placedEnv] the repository and discovery the place gives (placeGitCommand)
 * @param {string[]} [input.readRoots] the session places a temporary-folder command reads
 */
function localGitPlan({ cwd, identity = null, place, placedEnv = {}, readRoots = [] }) {
  const temp = place.kind === "temp";
  const safeDirectories = [...new Set(temp ? [cwd, ...readRoots] : [place.root, cwd])];
  return {
    config: [
      ...safeDirectories.map((directory) => ["safe.directory", directory]),
      // Plain local Git there: no credential reaches a remote, as before.
      ...(temp ? [["credential.helper", ""]] : []),
      ...identityConfig(temp ? null : identity)
    ],
    // An identity that names nobody sets the four names empty, which Git refuses every commit with, whatever the
    // repository's config says; reads, checkouts and resets run as before.
    env: {
      ...placedEnv,
      GIT_TERMINAL_PROMPT: "0",
      ...(!temp && identity && !named(identity) ? Object.fromEntries(GIT_IDENTITY_ENV_NAMES.map((name) => [name, ""])) : {})
    },
    git: realGitPath(),
    unset: temp || (identity && !named(identity)) ? [] : [...GIT_IDENTITY_ENV_NAMES]
  };
}

export {
  GIT_IDENTITY_ENV_NAMES,
  localGitPlan,
  realGitPath
};
