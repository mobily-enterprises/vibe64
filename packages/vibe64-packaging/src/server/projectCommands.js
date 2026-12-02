// Release builds and checks on the saved commit run the project's own code
// (build scripts, Gradle plugins, postinstall scripts, test commands). Like every
// other project command they go through Vibe64's one command gateway, so a host
// that confines project commands confines these too. They inherit nothing from
// the editor's own environment: the caller's credential-free HOME, caches and
// declared variables are all they get. The gateway supplies PATH; folders the
// caller put in front of the editor's own PATH (a tool venv) stay in front.
// On a host that shows each unit only the folders its request names, such a
// command sees its own folders (where it runs and what its build may write),
// its throwaway HOME and its cache, writable, and the folders it names to read
// (the repository a shared clone borrows from), and nothing else of the
// daemon's state: the editor makes those folders in its own temporary folder,
// which a viewed unit sees empty.
import path from "node:path";

import { runVibe64Command } from "@local/vibe64-execution/server";

import { publishError } from "./errors.js";
import { tail } from "./tail.js";

const COMMAND_TIMEOUT_MS = 60 * 60_000;
// The gateway owns these: HOME and the XDG folders become the command's own
// home, PATH comes from the tools the host provides.
const GATEWAY_OWNED = /^(?:HOME|PATH|TMPDIR|LOGNAME|USER|XDG_[A-Z_]+)$/u;

function callerPathFolders(env) {
  const inherited = new Set(String(process.env.PATH || "").split(path.delimiter));
  return String(env.PATH || "").split(path.delimiter).filter((folder) => path.isAbsolute(folder) && !inherited.has(folder));
}

/** `folders` without those inside another of them, each once. */
function outermost(folders) {
  const unique = [...new Set(folders.filter((folder) => path.isAbsolute(folder || "")).map((folder) => path.resolve(folder)))];
  return unique.filter((folder) => !unique.some((other) => other !== folder && folder.startsWith(`${other}${path.sep}`)));
}

function projectCommandRequest({
  command, args = [], cwd, env = {}, signal = null, projectSlug = "", operationId, timeout, read = [], write = []
}) {
  if (!env.HOME) throw new TypeError("A project command needs its own credential-free HOME.");
  return {
    actor: "app",
    command,
    args,
    cwd,
    allowedRoots: [cwd],
    credentialHome: {
      home: env.HOME,
      ...(env.XDG_CACHE_HOME ? { cacheRoot: env.XDG_CACHE_HOME } : {}),
      ...(env.XDG_CONFIG_HOME ? { configRoot: env.XDG_CONFIG_HOME } : {})
    },
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !GATEWAY_OWNED.test(name))),
    baseEnv: {},
    shimDirs: callerPathFolders(env),
    inheritProcessEnv: false,
    envPolicy: "project",
    purpose: "output",
    mode: "capture",
    execution: { kind: "job", lifecycle: "finite", operationId, ...(projectSlug ? { projectSlug } : {}) },
    ...(projectSlug ? { project: { slug: projectSlug } } : {}),
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeout || COMMAND_TIMEOUT_MS,
    view: {
      read: outermost(read),
      write: outermost([cwd, ...write, env.HOME, env.XDG_CACHE_HOME, env.XDG_CONFIG_HOME])
    },
    ...(signal ? { signal } : {})
  };
}

/**
 * Stage 1's runner: { command, args, cwd, env, signal, roots } -> { ok, exitCode, stdout, stderr, error }; `roots` are
 * the build's own folders, which it may write.
 */
async function runStageCommand({ command, args, cwd, env, signal, projectSlug, roots = [] } = {}, { runCommand = runVibe64Command } = {}) {
  const result = await runCommand(projectCommandRequest({
    command, args, cwd, env, signal, projectSlug, operationId: "publish-build", write: roots
  }));
  return {
    ok: result?.ok === true,
    exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
    stdout: tail(result?.stdout),
    stderr: tail(result?.stderr),
    ...(result?.ok === true ? {} : { error: String(result?.error || "") })
  };
}

/**
 * A Genesis `processRunner` for checks on the saved commit: resolves on success,
 * throws with the command's output otherwise, as Genesis's own runner does. Its
 * caller adds the checkout it may write (`write`) and the folders it reads
 * (`read`) to Genesis's options.
 */
function checkCommandRunner({ projectSlug = "", runCommand = runVibe64Command } = {}) {
  return async (command, args, options = {}) => {
    const { cwd, env = {}, signal, timeoutMs, code = "VERIFICATION_FAILED", read = [], write = [] } = options;
    const result = await runCommand(projectCommandRequest({
      command,
      args,
      cwd,
      env,
      signal,
      projectSlug,
      operationId: "publish-check",
      timeout: timeoutMs,
      read,
      write
    }));
    if (result?.ok === true) {
      return {
        status: 0,
        signal: null,
        stdout: Buffer.from(result.stdout || ""),
        stderr: Buffer.from(result.stderr || "")
      };
    }
    const reason = result?.timedOut
      ? "timed out"
      : result?.exitCode == null ? String(result?.error || "could not start") : `exited with status ${result.exitCode}`;
    throw publishError(result?.timedOut ? "PROCESS_TIMEOUT" : code, `${command} failed: ${reason}.`, {
      command,
      args,
      status: result?.exitCode ?? null,
      stdout: tail(result?.stdout),
      stderr: tail(result?.stderr || result?.error)
    });
  };
}

export { checkCommandRunner, projectCommandRequest, runStageCommand };
