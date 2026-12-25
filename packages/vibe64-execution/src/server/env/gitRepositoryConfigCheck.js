// The editor's own Git on a repository a session can write runs no program that repository's config names. The
// environment switches off every one it can (editorGitProgramsOffEnv); this refuses, before the command runs, one whose
// repository config names a program no environment can switch off (gitRepositoryConfigRefusal): a filter, diff or merge
// driver, a config hook, an ssh command or a credential helper. Every runVibe64Command of an editor purpose whose
// command is git gets it; an editor command that is not git but runs Git itself (a checkpoint's one job, Save's
// operation) reads the config the same way where its Git runs. The same command is refused, too, when the repository Git
// finds where it runs is not that folder's own (gitRepositoryLayout.js): a `.git` file, link or `commondir`, or a
// core.worktree, that leads the editor's Git to another repository or another folder's files.
import { realpath } from "node:fs/promises";
import path from "node:path";

import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

import { execFileCommand } from "../engines/commandSpawner.js";
import {
  GIT_LOCAL_OPERATIONS,
  GIT_NETWORK_OPERATIONS,
  GIT_REPOSITORY_CONFIG_READ_ARGS,
  editorGitProgramsOffEnv,
  gitRepositoryConfigRefusal
} from "./gitConfigEnv.js";
import { EDITOR_GIT_PURPOSES } from "./gitEnv.js";
import { GIT_REPOSITORY_LAYOUT_ARGS, gitRepositoryLayout, gitRepositoryLayoutRefusalReason } from "./gitRepositoryLayout.js";
import { keptGitRepositoryReads } from "./gitRepositoryReadsKept.js";

const GIT_REPOSITORY_CONFIG_READ_TIMEOUT_MS = 10_000;
const GIT_REPOSITORY_CONFIG_REFUSED_CODE = "vibe64_command_git_repository_config_refused";
const GIT_REPOSITORY_CONFIG_RULE = "Vibe64's own Git on a repository its session can change runs no program that " +
  "repository names, since that program would run as Vibe64, with what Vibe64's command holds.";
// Git's own options that take the next argument as their value.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--attr-source", "--config-env", "--git-dir", "--namespace", "--work-tree"]);
// Transports whose own config clears every credential helper Git's config files name before adding its own (gitEnv.js).
const HELPER_CLEARING_TRANSPORTS = new Set(["anonymous", "github-https", "github-token"]);
// Git's own options that name the repository or work tree itself: the editor named it, so Git finds none.
const GIT_REPOSITORY_OPTIONS = /^--(?:bare|git-dir|work-tree)(?:=|$)/u;
// Operations that make the repository they run in, or only read config: they run no program its config names.
const OPERATIONS_WITHOUT_REPOSITORY_PROGRAMS = new Set(["clone", "config", "help", "init", "version"]);

/** @param {string[]} args @returns {{ operation: string, operationIndex: number }} */
function gitOperation(args) {
  for (let index = 0; index < args.length; index += 1) {
    if (GIT_OPTIONS_WITH_VALUE.has(args[index])) {
      index += 1;
    } else if (!String(args[index]).startsWith("-")) {
      return { operation: String(args[index]), operationIndex: index };
    }
  }
  return { operation: "", operationIndex: args.length };
}

function refusedError(message) {
  return new AppError(403, message, { code: GIT_REPOSITORY_CONFIG_REFUSED_CODE });
}

/**
 * The refusal of Git that would run where `stdout` (GIT_REPOSITORY_CONFIG_READ_ARGS's output) was read, or null.
 * @param {string} stdout @param {import("./gitConfigEnv.js").GitRepositoryConfigScope} [options]
 */
function gitRepositoryConfigRefusalError(stdout, options = {}) {
  const refusal = gitRepositoryConfigRefusal(stdout, options);
  if (!refusal) return null;
  return refusedError(`This repository's Git config sets ${refusal.key} (${refusal.origin}), ${refusal.reason}. ` +
    `${GIT_REPOSITORY_CONFIG_RULE} Remove it (${refusal.remove}) and try again.${refusal.advice ? ` ${refusal.advice}` : ""}`);
}

/** The folder Git runs in: `cwd` with each of the command's own -C applied. */
function commandFolder(cwd, args, operationIndex) {
  let folder = cwd;
  for (let index = 0; index < operationIndex; index += 1) {
    if (GIT_OPTIONS_WITH_VALUE.has(args[index])) {
      if (args[index] === "-C") folder = path.resolve(folder, String(args[index + 1] ?? ""));
      index += 1;
    }
  }
  return folder;
}

/**
 * Runs Git where the command runs, with the env it runs with, and returns its output, "" for a folder Git cannot enter;
 * a failure otherwise refuses the command, unless `failed` takes it.
 */
async function gitWhereCommandRuns(request, env, operationIndex, args, failed = null) {
  try {
    return (await execFileCommand("git", [...request.args.slice(0, operationIndex), ...args], {
      cwd: request.cwd,
      // git as the server finds it: a command's PATH may start with Vibe64's own git shim, which this process serves.
      env: { ...env, PATH: process.env.PATH || env.PATH },
      timeout: GIT_REPOSITORY_CONFIG_READ_TIMEOUT_MS
    })).stdout;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "EACCES") return "";
    if (failed) return failed(error);
    throw refusedError("Vibe64 could not read this repository's Git config, so its own Git there did not run: " +
      `${String(error?.stderr || error?.message || "").trim()}`);
  }
}

/** Whether the command names its repository itself (--git-dir, --work-tree, GIT_DIR, GIT_WORK_TREE): the editor's choice. */
function namesItsRepository(request, env, operationIndex) {
  return request.args.slice(0, operationIndex).some((arg) => GIT_REPOSITORY_OPTIONS.test(String(arg))) ||
    Boolean(env.GIT_DIR || env.GIT_WORK_TREE);
}

/**
 * The refusal of a command whose repository, as Git found it where the command runs (`printed`,
 * GIT_REPOSITORY_LAYOUT_ARGS's output), is not that folder's own, or null.
 */
async function gitRepositoryLayoutRefusalError(request, operationIndex, printed) {
  const layout = gitRepositoryLayout(printed);
  if (!layout) return null;
  const folder = commandFolder(request.cwd, request.args, operationIndex);
  const reason = await gitRepositoryLayoutRefusalReason(folder, layout).catch(() => "");
  if (!reason) return null;
  return refusedError(`The Git repository in ${folder} is not that folder's own: ${reason}. Vibe64's own Git works ` +
    "only on the repository a folder holds itself, since another would be read and changed as Vibe64. Put back the " +
    "folder's own .git folder, or remove its core.worktree, and try again.");
}

/**
 * The refusal of a command whose Git reads a config file, an include or a file that finds its repository that is not a
 * regular file (`irregular`, gitRepositoryReadsKept.js's): a FIFO or a device can give each Git that opens it another
 * text, so the text the check read says nothing of what the command's Git reads.
 */
function irregularFileRefusalError(irregular) {
  if (!irregular) return null;
  return refusedError(`${irregular}, which Git reads for this repository, is not a regular file (a FIFO or a device), ` +
    "so it can give Vibe64's own Git there another text than the one checked. Make it a regular file and try again.");
}

/**
 * What Git prints where the command runs: its repository's config, and (unless the command names its repository) where
 * it finds that repository, "" for a folder Git cannot enter or one it found none in, kept while nothing that decides
 * them changed (gitRepositoryReadsKept.js); with the refusal of a file Git reads there that is not a regular file. The
 * layout's refusal is judged again at every command.
 */
async function repositoryReads(request, env, operationIndex) {
  const read = async (withLayout) => {
    const [config, layout] = await Promise.all([
      gitWhereCommandRuns(request, env, operationIndex, GIT_REPOSITORY_CONFIG_READ_ARGS),
      // A bare repository, or a Git folder, prints its folders and fails on its work tree; a folder with no repository
      // prints none, and its command fails on its own.
      withLayout ? gitWhereCommandRuns(request, env, operationIndex, GIT_REPOSITORY_LAYOUT_ARGS, (error) => String(error?.stdout || "")) : ""
    ]);
    return { config, layout };
  };
  const namesRepository = namesItsRepository(request, env, operationIndex);
  const where = {
    folder: commandFolder(request.cwd, request.args, operationIndex),
    cwd: request.cwd,
    args: request.args.slice(0, operationIndex),
    env,
    keep: !namesRepository
  };
  const { irregular, ...reads } = await keptGitRepositoryReads(where, () => read(!namesRepository));
  return {
    ...reads,
    layoutRefusal: irregularFileRefusalError(irregular) ||
      (namesRepository ? null : await gitRepositoryLayoutRefusalError(request, operationIndex, reads.layout))
  };
}

/**
 * Throws the refusal when an editor-purpose git command's repository config names a program, read with the env the
 * command runs with, where it runs (its own -C and --git-dir included), or when the repository Git finds there is not
 * that folder's own. A command whose folder cannot be entered is left to fail on its own; a read that fails otherwise
 * refuses it.
 * @param {{ request?: object }} options the command's resolved request
 * @param {Record<string, string>} env the env it runs with
 */
async function refuseEditorGitRepositoryConfig({ request = {} } = {}, env = {}) {
  if (request.command !== "git" || !EDITOR_GIT_PURPOSES.has(request.purpose) || !Array.isArray(request.args)) return;
  const { operation, operationIndex } = gitOperation(request.args);
  if (OPERATIONS_WITHOUT_REPOSITORY_PROGRAMS.has(operation) || typeof request.cwd !== "string") return;
  const { config: stdout, layoutRefusal } = await repositoryReads(request, env, operationIndex);
  if (layoutRefusal) throw layoutRefusal;
  const refusal = gitRepositoryConfigRefusalError(stdout, {
    helpersCleared: HELPER_CLEARING_TRANSPORTS.has(request.gitTransport) || request.purpose === "github",
    // Git that may use HTTPS alone (a command with the session's token, githubTokenGit.js) starts no ssh program.
    httpsOnly: String(env.GIT_ALLOW_PROTOCOL || "").trim() === "https",
    localOnly: GIT_LOCAL_OPERATIONS.has(operation),
    networkOnly: GIT_NETWORK_OPERATIONS.has(operation)
  });
  if (refusal) throw refusal;
}

/**
 * Throws the same refusal for an editor command that is not git but runs Git itself where it starts (Save's operation,
 * a shell), so it never reaches the gateway's read: read here, in this process, as the gateway reads it, with no Git
 * config of a person's or the host's, for the folder it runs in.
 * @param {{ cwd: string, gitTransport?: string, httpsOnly?: boolean, purpose?: string }} command `httpsOnly` for one
 *   whose Git may reach a remote over HTTPS only (GIT_ALLOW_PROTOCOL=https)
 */
async function refuseEditorProgramGitRepositoryConfig({ cwd, gitTransport = "", httpsOnly = false, purpose = "source" } = {}) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
  const folders = [...new Set([cwd, await realpath(cwd).catch(() => cwd)])];
  const request = {
    // Git reads a repository another account owns only where it is told it is safe; this read runs no program.
    args: folders.flatMap((folder) => ["-c", `safe.directory=${folder}`]),
    command: "git",
    cwd,
    gitTransport,
    purpose
  };
  const env = editorGitProgramsOffEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const operationIndex = request.args.length;
  const { config: stdout, layoutRefusal } = await repositoryReads(request, env, operationIndex);
  if (layoutRefusal) throw layoutRefusal;
  const refusal = gitRepositoryConfigRefusalError(stdout, {
    helpersCleared: HELPER_CLEARING_TRANSPORTS.has(gitTransport) || purpose === "github",
    httpsOnly
  });
  if (refusal) throw refusal;
}

export {
  GIT_REPOSITORY_CONFIG_REFUSED_CODE,
  refuseEditorProgramGitRepositoryConfig,
  gitRepositoryConfigRefusalError,
  refuseEditorGitRepositoryConfig
};
