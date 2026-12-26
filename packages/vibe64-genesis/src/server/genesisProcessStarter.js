// The process starter Vibe64 hands Genesis (genesis-compiler's setProcessStarter): every command Genesis runs starts
// from the editor's spawner (commandSpawner.js), as the editor. Genesis runs Git over the project, often a session's
// source, whose `.git` and `.gitattributes` the session writes; Genesis itself switches off only hooks, fsmonitor and
// signing, and hands Git the editor's whole environment. So each git command it starts gets the rules of the editor's
// own Git on a repository a session can change (gitRepositoryConfigCheck.js), as Save's child gets them
// (sessionWorkLocalCommand.js): the environment switches off every program it can (editorGitProgramsOffEnv), and,
// before Git starts, the repository's config is read where it runs, so one naming a filter, diff driver, textconv or
// other program no environment can switch off is refused, as is a repository that is not that folder's own
// (gitRepositoryLayout.js). Genesis reads a git command that failed as an answer (a refused `rev-parse` reads as no
// commit), so the first refusal of an operation is kept (withGenesisGitRefusals) and the operation is refused with it,
// in its own words, instead of Genesis's reading of it. An operation that starts no git reads nothing: Preview's status
// and Project settings run Genesis's inspections on every poll and load.
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import path from "node:path";

import { spawnCommand } from "@local/vibe64-execution/server/commandSpawner";
import { editorGitProgramsOffEnv } from "@local/vibe64-execution/server/gitConfigEnv";
import { refuseEditorGitRepositoryConfig } from "@local/vibe64-execution/server/gitRepositoryConfigCheck";

// The events Genesis reads of a started command (setProcessStarter's handle).
const FORWARDED_EVENTS = Object.freeze(["stdout", "stderr", "error", "close"]);
// The running Genesis operation's first refused git command, { refusal }.
const operationRefusals = new AsyncLocalStorage();
// The variables the running Genesis operation's git commands take over its own: the session's commit identity, for a
// commit Genesis makes for the host (withGenesisGitEnv).
const operationGitEnv = new AsyncLocalStorage();

/**
 * Runs `operation` with every git command Genesis starts in it given `env` too: a pass finish's record commit names
 * the session's person (GIT_AUTHOR_* and GIT_COMMITTER_*, as the AI's own commits name them), whatever Git config the
 * editor's account has, since Genesis hands its commit the editor's own environment.
 * @template T @param {Record<string, string>} env @param {() => Promise<T>} operation @returns {Promise<T>}
 */
function withGenesisGitEnv(env, operation) {
  return operationGitEnv.run({ ...env }, operation);
}

/**
 * Runs one Genesis operation, refused with the refusal of the first git command of it the repository's config or layout
 * refused, whatever Genesis made of that command's failure (an answer, or an error of its own).
 * @template T @param {() => Promise<T>} operation @returns {Promise<T>}
 */
async function withGenesisGitRefusals(operation) {
  const kept = { refusal: null };
  let result;
  try {
    result = await operationRefusals.run(kept, operation);
  } catch (error) {
    throw kept.refusal ?? error;
  }
  if (kept.refusal) throw kept.refusal;
  return result;
}

/**
 * The environment a git command Genesis starts runs with, and the editor's read of its repository before it starts
 * (gitRepositoryConfigCheck.js), which rejects with the refusal. Every git command Genesis starts gets it
 * (startEditorGit), and so does the discovery an operation is spared (index.js's refuseGenesisDiscoveryRepository).
 * @param {string[]} args @param {{ cwd: string, env: object }} options
 * @returns {{ env: Record<string, string>, checked: Promise<void> }}
 */
function checkGenesisGit(args, { cwd, env: commandEnv }) {
  const env = editorGitProgramsOffEnv({ ...commandEnv, ...operationGitEnv.getStore() });
  return { env, checked: refuseEditorGitRepositoryConfig({ request: { args, command: "git", cwd, purpose: "source" } }, env) };
}

/**
 * Starts a git command once its repository passed the read: the handle answers at once, as Genesis expects, and a
 * refused command reports the refusal as a command that could not start ("error", then "close").
 * @param {string} command @param {string[]} args @param {{ cwd: string, env: object, stdio: string[], input?: unknown }} options
 */
function startEditorGit(command, args, options) {
  const { env, checked } = checkGenesisGit(args, options);
  const handle = new EventEmitter();
  let child = null;
  let ended = false;
  let stopSignal = null;
  Object.defineProperty(handle, "pid", { enumerable: true, get: () => child?.pid });
  handle.kill = (signal) => {
    if (child) return child.kill(signal);
    if (ended) return false;
    stopSignal = signal;
    return true;
  };
  const notStarted = (error, signal = null) => {
    ended = true;
    if (error && handle.listenerCount("error") > 0) handle.emit("error", error);
    handle.emit("close", signal ? null : 1, signal);
  };
  checked.then(() => {
    if (stopSignal) {
      notStarted(null, stopSignal);
      return;
    }
    try {
      child = spawnCommand(command, args, { ...options, env });
    } catch (error) {
      notStarted(error);
      return;
    }
    for (const event of FORWARDED_EVENTS) child.on(event, (...values) => handle.emit(event, ...values));
  }, (error) => {
    const kept = operationRefusals.getStore();
    if (kept && !kept.refusal) kept.refusal = error;
    notStarted(error);
  });
  return handle;
}

/**
 * Genesis's process starter: git with the editor's Git rules (startEditorGit), every other command as the editor's
 * spawner starts it.
 * @type {(command: string, args: string[], options: { cwd: string, env: object, stdio: string[], input?: unknown }) => EventEmitter}
 */
function genesisProcessStarter(command, args, options) {
  if (path.basename(String(command)) === "git") return startEditorGit(command, args, options);
  return spawnCommand(command, args, options);
}

export { checkGenesisGit, genesisProcessStarter, withGenesisGitEnv, withGenesisGitRefusals };
