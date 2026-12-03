// The git and gh wrappers an agent session gets: their folder, script and environment.

import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  agentControlEnvironmentIdentitySource,
  agentControlFilePath,
  normalizeText,
  writeAgentControlFile
} from "@local/vibe64-execution/server";
import { codexAttachmentHostRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";
import { CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES } from "./codexGitCommandPlaces.js";
import { CODEX_GIT_COMMAND_PROGRAM_ENV_NAMES } from "./codexGitCommandToken.js";
import { writeExecutableFileIfChanged } from "./writeExecutableFileIfChanged.js";
import { shortCommandHash, unixCommandSocketPath } from "./unixJsonCommand.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const CODEX_GIT_COMMAND_DIR_NAME = "codex-git-command";
const CODEX_GIT_COMMAND_WRAPPER_NAMES = Object.freeze(["git", "gh", "vibe64-github"]);

const CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS = 2000;

const VIBE64_CODEX_GIT_COMMAND_ENV_PREFIX = "VIBE64_CODEX_GIT_COMMAND";
const VIBE64_CODEX_GIT_COMMAND_SESSION_ID_ENV = "VIBE64_CODEX_GIT_COMMAND_SESSION_ID";
const VIBE64_CODEX_GIT_COMMAND_SOCKET_ENV = "VIBE64_CODEX_GIT_COMMAND_SOCKET";
const VIBE64_CODEX_GIT_COMMAND_TOKEN_ENV = "VIBE64_CODEX_GIT_COMMAND_TOKEN";
const VIBE64_CODEX_GIT_COMMAND_GENERATION_ENV = "VIBE64_CODEX_GIT_COMMAND_GENERATION";
const VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV = "VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR";

function attachmentRuntimeKey({
  sessionId = "",
  stateRoot = ""
} = {}) {
  return shortCommandHash([
    normalizeText(stateRoot),
    normalizeText(sessionId)
  ].join("\n"));
}

/**
 * A session's Git command helper directory, under the attachment host root.
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 */
function commandHostDir({
  env,
  sessionId = "",
  stateRoot = ""
}) {
  return path.join(
    codexAttachmentHostRoot({
      env
    }),
    CODEX_GIT_COMMAND_DIR_NAME,
    attachmentRuntimeKey({
      sessionId,
      stateRoot
    })
  );
}

/** @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options */
function commandSocketHostPath({
  env,
  sessionId = "",
  stateRoot = ""
}) {
  const hostDir = commandHostDir({ env, sessionId, stateRoot });
  return unixCommandSocketPath(path.join(hostDir, "git-command.sock"), { env });
}

/**
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 * @param {string} command
 */
function wrapperHostPath(options, command = "") {
  return path.join(commandHostDir(options), command);
}

/** @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options */
function controlFileHostPath(options) {
  return agentControlFilePath(commandHostDir(options), "git");
}

/** @param {string} controlFilePath */
function wrapperScriptSource(controlFilePath) {
  return `#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { fstatSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import tty from "node:tty";

const allowedCommands = new Set(${JSON.stringify(CODEX_GIT_COMMAND_WRAPPER_NAMES)});
const command = path.basename(process.argv[1] || "");
const args = process.argv.slice(2);

function fail(message, code = 1) {
  process.stderr.write(String(message || "Codex git command failed.") + "\\n");
  process.exit(code);
}

// A regular file, a pipe or socket, or anything else (a terminal, /dev/null, a closed stdin).
function stdinKind() {
  try {
    const entry = fstatSync(0);
    if (entry.isFile()) return "file";
    if (entry.isFIFO() || entry.isSocket()) return "pipe";
  } catch {
    // No stdin at all.
  }
  return "other";
}

// Whether a command Vibe64 runs (gh, and Git that reaches GitHub) reads stdin: only then does a pipe that nobody may
// ever close get read. Local Git keeps its own stdin.
function takesInput() {
  const has = (...names) => args.some((arg) => names.some((name) => arg === name || arg.startsWith(name + "=")));
  if (command === "git") return args.includes("fetch") && args.includes("--stdin");
  if (command !== "gh") return false;
  if (args.some((arg) => arg === "-" || arg.endsWith("=-") || arg.endsWith("@-"))) return true;
  const [group, action, ...rest] = args.filter((arg) => !arg.startsWith("-"));
  if ((group === "secret" || group === "variable") && action === "set") return !has("-b", "--body", "-f", "--env-file");
  if ((group === "ssh-key" || group === "gpg-key") && action === "add") return rest.length === 0;
  if (group === "gist" && action === "create") return rest.length === 0;
  if (group === "workflow" && action === "run") return has("--json");
  return false;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    process.stdin.once("error", reject);
    process.stdin.once("end", () => resolve(Buffer.concat(chunks)));
  });
}

function requestSocket({ body, socketPath }) {
  const requestBody = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let connected = false;
    const request = http.request({
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: "/codex-git-command/run",
      socketPath
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.once("end", () => resolve({
        statusCode: response.statusCode,
        text
      }));
      response.once("error", rejectTransport);
    });
    // Only connection establishment has a transport deadline. The executor
    // owns the command budget and must finish cleanup before returning a result.
    const connectionTimer = setTimeout(() => {
      const error = new Error("Managed Git control connection timed out.");
      error.code = "ETIMEDOUT";
      request.destroy(error);
    }, ${CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS});
    function rejectTransport(error) {
      clearTimeout(connectionTimer);
      error.controlConnected = connected;
      reject(error);
    }
    request.once("error", rejectTransport);
    request.once("socket", (socket) => {
      const onConnect = () => {
        connected = true;
        clearTimeout(connectionTimer);
      };
      if (socket.connecting) {
        socket.once("connect", onConnect);
      } else {
        onConnect();
      }
    });
    request.end(requestBody);
  });
}

// Real Git, as the editor's answer says: its binary, with the shell's environment, those names removed and set, and
// the answer's config after the shell's own GIT_CONFIG_COUNT entries. It takes this process's place where Node can
// (process.execve), so its stdin, stdout, terminal, signals and exit code are the session's own.
function runRealGit(plan, input) {
  const gitPath = String(plan?.git || "");
  if (!path.isAbsolute(gitPath)) {
    fail("vibe64_codex_git_command_response_invalid: Managed Git returned no Git program. The requested command was not submitted.");
  }
  const env = { ...process.env };
  for (const name of Array.isArray(plan.unset) ? plan.unset : []) delete env[name];
  for (const [name, value] of Object.entries(plan.env || {})) env[name] = String(value);
  const config = Array.isArray(plan.config) ? plan.config : [];
  if (config.length) {
    const given = Number.parseInt(env.GIT_CONFIG_COUNT || "", 10);
    let count = Number.isInteger(given) && given >= 0 ? given : 0;
    for (const [key, value] of config) {
      env["GIT_CONFIG_KEY_" + count] = String(key);
      env["GIT_CONFIG_VALUE_" + count] = String(value);
      count += 1;
    }
    env.GIT_CONFIG_COUNT = String(count);
  }
  // A commit, merge or rebase that would open an editor with no terminal to answer it ends at once, as before. Asked
  // of the descriptor, never of process.stdin: opening that makes a shared pipe non-blocking, and Git, which replaces
  // this process, would leave it so for the shell's next command. (So this script uses the global process: importing
  // node:process reads every property of it, process.stdin too.)
  if (!tty.isatty(0) && !env.GIT_EDITOR) env.GIT_EDITOR = ":";
  if (input === undefined && typeof process.execve === "function") {
    // Node puts stdin's flags back when it exits, but Git replaces it instead, so a pipe that anything in this process
    // made non-blocking (Node's process.stdin, opened by a preload the shell's NODE_OPTIONS names) would stay so for
    // the shell's next command. A child that inherits stdin is started with it blocking, which, the flag being the
    // pipe's own, makes it blocking here too: Git's own --version, which reads nothing.
    if (stdinKind() === "pipe") spawnSync(gitPath, ["--version"], { stdio: ["inherit", "ignore", "ignore"] });
    try {
      process.execve(gitPath, ["git", ...args], env);
    } catch (error) {
      fail("vibe64_codex_git_command_git_missing: Git could not start (" + String(error?.code || error) + ").");
    }
  }
  const child = spawn(gitPath, args, { argv0: "git", env, stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"] });
  if (input !== undefined) child.stdin.end(input);
  // A terminal sends Ctrl-C and Ctrl-\\ to Git as well; anything else that stops this process stops Git.
  for (const signal of ["SIGINT", "SIGQUIT"]) process.on(signal, () => {});
  for (const signal of ["SIGHUP", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.once("error", (error) => fail("vibe64_codex_git_command_git_missing: Git could not start (" + String(error?.code || error) + ")."));
  child.once("exit", (exitCode, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(exitCode ?? 1);
  });
}

if (!allowedCommands.has(command)) {
  fail("Codex git command wrapper was invoked with an unsupported command.");
}

${agentControlEnvironmentIdentitySource({ controlFilePath, envPrefix: VIBE64_CODEX_GIT_COMMAND_ENV_PREFIX })}const { generationId, sessionId, socketPath, token } = controlIdentity;
const noStdinParentPid = Number.parseInt(
  process.env.VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID || "",
  10
);

if (!socketPath || !sessionId || !token || !generationId) {
  fail("vibe64_agent_control_unavailable: Managed Git control identity is unavailable. The requested command was not submitted. Reconnect the assistant.");
}

// The agent's own shell keeps a stdin nobody closes, so a command it starts directly reads none. Otherwise a command
// Vibe64 runs gets a file given as stdin, and a pipe only when it reads one.
const kind = command === "vibe64-github" || noStdinParentPid === process.ppid ? "other" : stdinKind();
const input = (kind === "file" && command !== "git") || (kind !== "other" && takesInput()) ? await readStdin() : undefined;
const response = await requestSocket({
  socketPath,
  body: {
    args,
    command,
    cwd: process.cwd(),
    // Where Git's repository is and who its commits name, as the command's
    // own environment says: the service decides by the repository a command acts on.
    // And any variable naming a program or config, which a command carrying the
    // session's GitHub token refuses.
    env: Object.fromEntries(${JSON.stringify([...CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES, ...CODEX_GIT_COMMAND_PROGRAM_ENV_NAMES])}
      .filter((name) => typeof process.env[name] === "string")
      .map((name) => [name, process.env[name]])),
    generationId,
    inputBase64: input ? input.toString("base64") : "",
    // This wrapper runs a local Git command itself, as the answer says.
    runsLocally: command === "git",
    sessionId,
    token
  }
}).catch((error) => {
  const code = String(error?.code || "UNKNOWN");
  if (error.controlConnected) {
    fail("vibe64_codex_git_command_transport_lost: Managed Git command response was lost (" + code + "). Its outcome is unknown. Check the result before retrying a write.");
  }
  if (["ECONNREFUSED", "ENOENT", "ENOTSOCK", "ETIMEDOUT"].includes(code)) {
    fail("vibe64_agent_control_unavailable: Managed Git control connection failed (" + code + "). The requested command was not submitted. Reconnect the assistant.");
  }
  fail(error?.message || error || "Codex git command request failed.");
});

let payload = {};
try {
  payload = JSON.parse(response.text || "{}");
} catch {
  fail("vibe64_codex_git_command_response_invalid: Managed Git returned an unreadable response. Its outcome is unknown. Check the result before retrying a write.");
}
if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.ok !== "boolean") {
  fail("vibe64_codex_git_command_response_invalid: Managed Git returned an incomplete response. Its outcome is unknown. Check the result before retrying a write.");
}

if (payload.ok === true && payload.local && command === "git") {
  runRealGit(payload.local, input);
} else {
  if (payload.stdout) {
    process.stdout.write(Buffer.from(String(payload.stdout), payload.outputEncoding === "base64" ? "base64" : "utf8"));
  }
  if (payload.stderr) {
    process.stderr.write(Buffer.from(String(payload.stderr), payload.outputEncoding === "base64" ? "base64" : "utf8"));
  }
  const timedOut = payload.timedOut === true;
  const hasPlatformFailure = payload.ok === false && (timedOut || payload.code !== "vibe64_codex_git_command_failed");
  if (timedOut) {
    process.stderr.write(String(payload.code || "vibe64_codex_git_command_timed_out") + ": " + String(payload.error || "Managed Git command timed out.") + "\\n");
  } else if (hasPlatformFailure && !payload.stderr && payload.error) {
    const prefix = payload.code ? String(payload.code) + ": " : "";
    process.stderr.write(prefix + String(payload.error) + "\\n");
  }
  if (hasPlatformFailure) {
    if (payload.diagnostic) {
      process.stderr.write("Managed Git diagnostic: " + JSON.stringify(payload.diagnostic) + "\\n");
    }
    if (payload.diagnostic?.commandSubmitted === false) {
      process.stderr.write("The requested command was not submitted.\\n");
    } else if (timedOut) {
      process.stderr.write("The command's effects are unconfirmed. Check the result before retrying a write.\\n");
    }
    process.stderr.write("Before you report it or repeat a write: vibe64-helper spec managed-git\\n");
  }

  const exitCode = Number.isInteger(payload.exitCode) ? payload.exitCode : (payload.ok === false ? 1 : 0);
  process.exitCode = exitCode;
}
`;
}

/** @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options */
async function writeWrappers(options) {
  const dir = commandHostDir(options);
  await mkdir(dir, {
    recursive: true
  });
  const source = wrapperScriptSource(controlFileHostPath(options));
  await Promise.all(CODEX_GIT_COMMAND_WRAPPER_NAMES.map(async (command) => {
    const filePath = wrapperHostPath(options, command);
    await writeExecutableFileIfChanged(filePath, source);
  }));
}

/**
 * Writes the session's Git control file, which the wrappers read when their environment does not name the control.
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 * @param {{ generationId: string, sessionId: string, socketPath: string, token: string }} server the live control
 */
function writeControlFile(options, { generationId, sessionId, socketPath, token }) {
  return writeAgentControlFile(controlFileHostPath(options), { generationId, sessionId, socketPath, token });
}

/**
 * The environment a session's Git command wrappers find their control socket through.
 * @param {{ env: RuntimeEnv, generationId?: string, sessionId?: string, stateRoot?: string, token?: string }} options
 */
function commandEnvironment({
  env,
  generationId = "",
  sessionId = "",
  stateRoot = "",
  token = ""
}) {
  const hostDir = commandHostDir({
    env,
    sessionId,
    stateRoot
  });
  const commandEnv = {
    [VIBE64_CODEX_GIT_COMMAND_GENERATION_ENV]: normalizeText(generationId),
    [VIBE64_CODEX_GIT_COMMAND_SESSION_ID_ENV]: normalizeText(sessionId),
    [VIBE64_CODEX_GIT_COMMAND_SOCKET_ENV]: commandSocketHostPath({
      env,
      sessionId,
      stateRoot
    }),
    [VIBE64_CODEX_GIT_COMMAND_TOKEN_ENV]: normalizeText(token),
    [VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV]: hostDir
  };
  return commandEnv;
}

export {
  CODEX_GIT_COMMAND_DIR_NAME,
  CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS,
  CODEX_GIT_COMMAND_WRAPPER_NAMES,
  commandEnvironment,
  commandHostDir,
  commandSocketHostPath,
  VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV,
  writeControlFile,
  writeWrappers
};
