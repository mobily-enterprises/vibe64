// The git and gh wrappers an agent session gets: their folder, script and environment.

import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentControlEnvironmentIdentitySource,
  agentControlFilePath,
  normalizeText,
  writeAgentControlFile
} from "@local/vibe64-execution/server";
import { execFileCommand } from "@local/vibe64-execution/server/commandSpawner";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { codexAttachmentHostRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";
import { CODEX_GIT_COMMAND_CLIENT_MARGIN_MS, CODEX_GIT_COMMAND_TIMEOUT_MS } from "./codexGitCommandOperations.js";
import { CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES, CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES } from "./codexGitCommandPlaces.js";
import { CODEX_GIT_COMMAND_PROGRAM_ENV_NAMES } from "./codexGitCommandToken.js";
import { writeExecutableFileIfChanged } from "./writeExecutableFileIfChanged.js";
import { shortCommandHash, unixCommandSocketPath } from "./unixJsonCommand.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const CODEX_GIT_COMMAND_DIR_NAME = "codex-git-command";
const CODEX_GIT_COMMAND_WRAPPER_NAMES = Object.freeze(["git", "gh", "vibe64-github"]);

const CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS = 2000;
// How long both clients wait for the answer once connected: the command's budget and its margin. Past it they report
// the answer lost, as when the connection closes; tests build clients with a smaller one.
const CODEX_GIT_COMMAND_RESPONSE_DEADLINE_MS = CODEX_GIT_COMMAND_TIMEOUT_MS + CODEX_GIT_COMMAND_CLIENT_MARGIN_MS;

// The refusals both clients write before the editor is asked.
const UNSUPPORTED_COMMAND_MESSAGE = "Codex git command wrapper was invoked with an unsupported command.";
const IDENTITY_UNAVAILABLE_MESSAGE = "vibe64_agent_control_unavailable: Managed Git control identity is unavailable. "
  + "The requested command was not submitted. Reconnect the assistant.";
// What the wrapper sends of the command's own environment.
const REQUEST_ENV_NAMES = Object.freeze([...CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES, ...CODEX_GIT_COMMAND_PROGRAM_ENV_NAMES,
  ...CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES]);

// The native git client's source, and the C compiler's limit on building it.
const NATIVE_CLIENT_SOURCE_PATH = fileURLToPath(new URL("./codexGitCommandClient.c", import.meta.url));
const NATIVE_CLIENT_HEADER_NAME = "codexGitCommandClient.h";
const NATIVE_CLIENT_BUILD_TIMEOUT_MS = 30_000;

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

/**
 * @param {string} controlFilePath
 * @param {{ connectTimeoutMs?: number, responseDeadlineMs?: number }} [options] how long the script waits to connect to
 *   the editor's control, and for the answer once connected (tests write scripts with shorter ones)
 */
function wrapperScriptSource(controlFilePath, {
  connectTimeoutMs = CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS,
  responseDeadlineMs = CODEX_GIT_COMMAND_RESPONSE_DEADLINE_MS
} = {}) {
  // CommonJS, with child_process loaded only when Git runs as a child: every AI git call starts this script, and an
  // ES module start cost it more. Node reads --env-file and --env-file-if-exists anywhere on its command line before a
  // "--", the script's own arguments too (gh secret set --env-file): the "--" before the script keeps every argument
  // gh's or Git's, and env -S (GNU coreutils 8.30+, macOS) splits the line Linux passes as one word.
  return `#!/usr/bin/env -S node --
"use strict";
const { fstatSync, readFileSync } = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const tty = require("node:tty");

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

// The editor's answer to one request, from all the bytes of its HTTP response: null while they are incomplete (a
// Content-Length body or chunked body not yet whole). The editor's server answers HTTP/1.1, and closes after it.
function parseResponse(bytes) {
  const split = bytes.indexOf("\\r\\n\\r\\n");
  if (split < 0) return null;
  const head = bytes.subarray(0, split).toString("latin1").split("\\r\\n");
  const status = /^HTTP\\/1\\.[01] (\\d{3})/u.exec(head[0] || "");
  if (!status) return null;
  const headers = new Map(head.slice(1).map((line) => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
  }));
  let body = bytes.subarray(split + 4);
  if (/\\bchunked\\b/iu.test(headers.get("transfer-encoding") || "")) {
    const parts = [];
    for (;;) {
      const lineEnd = body.indexOf("\\r\\n");
      if (lineEnd < 0) return null;
      const size = Number.parseInt(body.subarray(0, lineEnd).toString("latin1"), 16);
      if (!Number.isInteger(size) || body.length < lineEnd + 2 + size + 2) return null;
      if (size === 0) break;
      parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
      body = body.subarray(lineEnd + 2 + size + 2);
    }
    body = Buffer.concat(parts);
  } else if (headers.has("content-length")) {
    const length = Number(headers.get("content-length"));
    if (body.length < length) return null;
    body = body.subarray(0, length);
  }
  return { statusCode: Number(status[1]), text: body.toString("utf8") };
}

// The bytes a response needs before it can be whole: its head and Content-Length body, -1 for a chunked body (whole
// once its last chunk comes), or 0 while its head is still coming.
function responseLength(bytes) {
  const split = bytes.indexOf("\\r\\n\\r\\n");
  if (split < 0) return 0;
  const head = bytes.subarray(0, split).toString("latin1");
  if (/^transfer-encoding:.*\\bchunked\\b/imu.test(head)) return -1;
  const length = /^content-length:\\s*(\\d+)/imu.exec(head);
  return length ? split + 4 + Number(length[1]) : 0;
}

// One request on a plain socket: Node's HTTP client alone took 50-60 ms of every call to load (7 Dec 2026).
function requestSocket({ body, socketPath }) {
  const requestBody = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let connected = false;
    let settled = false;
    const chunks = [];
    const socket = net.createConnection(socketPath);
    // Connecting has its own short deadline. Once connected, the editor owns the command's budget and finishes its
    // cleanup before it answers; the answer's deadline, past that budget, only ends a wait on a stuck editor.
    let answerTimer;
    const connectionTimer = setTimeout(() => {
      const error = new Error("Managed Git control connection timed out.");
      error.code = "ETIMEDOUT";
      socket.destroy(error);
    }, ${connectTimeoutMs});
    function rejectTransport(error) {
      if (settled) return;
      settled = true;
      clearTimeout(connectionTimer);
      clearTimeout(answerTimer);
      error.controlConnected = connected;
      reject(error);
    }
    socket.once("error", rejectTransport);
    socket.once("connect", () => {
      connected = true;
      clearTimeout(connectionTimer);
      answerTimer = setTimeout(() => {
        const error = new Error("Managed Git command answer timed out.");
        error.code = "ETIMEDOUT";
        socket.destroy(error);
      }, ${responseDeadlineMs});
      // Written, never ended: the editor's server closes a connection whose client half-closed before it answered.
      socket.write(Buffer.concat([Buffer.from("POST /codex-git-command/run HTTP/1.1\\r\\nHost: localhost\\r\\n"
        + "Content-Type: application/json\\r\\nContent-Length: " + requestBody.length + "\\r\\nConnection: close\\r\\n\\r\\n", "latin1"), requestBody]));
    });
    // The answer once it is whole; the socket is then closed here.
    let received = 0;
    let needed = 0;
    socket.on("data", (chunk) => {
      chunks.push(chunk);
      received += chunk.length;
      // Read again only once it may be whole: its whole Content-Length, or a chunked body's last chunk, has come.
      const lastChunk = () => Buffer.concat(chunks.slice(-2)).subarray(-5).toString("latin1") === "0\\r\\n\\r\\n";
      if (settled || received < needed || (needed === -1 && !lastChunk())) return;
      const bytes = Buffer.concat(chunks);
      const answer = parseResponse(bytes);
      if (!answer) {
        needed = responseLength(bytes);
        return;
      }
      settled = true;
      clearTimeout(answerTimer);
      socket.destroy();
      resolve(answer);
    });
    // Closed before the answer was whole: a lost one, as Node's own client says it (ECONNRESET).
    socket.once("close", () => {
      if (settled) return;
      const error = new Error("Managed Git control connection closed before its answer.");
      error.code = "ECONNRESET";
      rejectTransport(error);
    });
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
    try {
      process.execve(gitPath, ["git", ...args], env);
    } catch (error) {
      fail("vibe64_codex_git_command_git_missing: Git could not start (" + String(error?.code || error) + ").");
    }
  }
  const child = require("node:child_process").spawn(gitPath, args, { argv0: "git", env, stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"] });
  if (input !== undefined) {
    // Git can end before it reads its input (a refusal comes first): writing to it then fails with EPIPE, and Git's
    // own exit is the result. Any other write failure ends the command.
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") fail("vibe64_codex_git_command_input_failed: Git's input could not be written (" + String(error.code || error) + ").");
    });
    child.stdin.end(input);
  }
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
  fail(${JSON.stringify(UNSUPPORTED_COMMAND_MESSAGE)});
}

${agentControlEnvironmentIdentitySource({ controlFilePath, envPrefix: VIBE64_CODEX_GIT_COMMAND_ENV_PREFIX })}const { generationId, sessionId, socketPath, token } = controlIdentity;
const noStdinParentPid = Number.parseInt(
  process.env.VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID || "",
  10
);

if (!socketPath || !sessionId || !token || !generationId) {
  fail(${JSON.stringify(IDENTITY_UNAVAILABLE_MESSAGE)});
}

// The agent's own shell keeps a stdin nobody closes, so a command it starts directly reads none. Otherwise a command
// Vibe64 runs gets a file given as stdin, and a pipe only when it reads one.
(async () => {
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
    // session's GitHub token refuses, and the HOME and XDG_CONFIG_HOME whose
    // global config Git reads.
    env: Object.fromEntries(${JSON.stringify(REQUEST_ENV_NAMES)}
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
})();
`;
}

/** @param {string} text a C string literal of printable ASCII text */
function cStringLiteral(text) {
  if (!/^[\x20-\x7e]*$/u.test(text)) throw new Error(`The native git client's constants are printable ASCII: ${JSON.stringify(text)}.`);
  return JSON.stringify(text);
}

/**
 * The native client's constants, from the Node wrapper's own: its codexGitCommandClient.h.
 * @param {{ responseDeadlineMs?: number }} [options] how long the client waits for the answer once connected
 */
function nativeClientHeader({ responseDeadlineMs = CODEX_GIT_COMMAND_RESPONSE_DEADLINE_MS } = {}) {
  return [
    "/* Generated by buildCodexGitCommandClient (codexGitCommandWrappers.js) from the Node wrapper's constants. */",
    `#define VIBE64_ENV_PREFIX ${cStringLiteral(VIBE64_CODEX_GIT_COMMAND_ENV_PREFIX)}`,
    `#define VIBE64_CONNECT_TIMEOUT_MS ${CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS}`,
    `#define VIBE64_RESPONSE_DEADLINE_MS ${Math.trunc(responseDeadlineMs)}`,
    `#define VIBE64_CONTROL_FILE ${cStringLiteral(path.relative("/", agentControlFilePath("/", "git")))}`,
    `#define VIBE64_UNSUPPORTED_COMMAND ${cStringLiteral(UNSUPPORTED_COMMAND_MESSAGE)}`,
    `#define VIBE64_IDENTITY_UNAVAILABLE ${cStringLiteral(IDENTITY_UNAVAILABLE_MESSAGE)}`,
    `#define VIBE64_REQUEST_ENV_NAMES ${REQUEST_ENV_NAMES.map(cStringLiteral).join(", ")}`,
    ""
  ].join("\n");
}

/**
 * Builds the native git client into `outputDir` with the C compiler on the environment's PATH: its source and
 * generated header beside it, the program renamed into place as `outputDir/git` once whole. Throws, saying what is
 * missing or what the compiler said, when it cannot.
 * @param {{ outputDir: string, env: RuntimeEnv, key?: string, responseDeadlineMs?: number }} options `key` is what
 * --vibe64-client-version prints; `responseDeadlineMs`, how long the client waits for the answer once connected
 * @returns {Promise<string>} the program's path
 */
async function buildCodexGitCommandClient({ outputDir, env, key = "", responseDeadlineMs }) {
  await mkdir(outputDir, { recursive: true });
  const sourcePath = path.join(outputDir, "client.c");
  const building = path.join(outputDir, `.git-${randomUUID()}`);
  const programPath = path.join(outputDir, "git");
  await writeFile(path.join(outputDir, NATIVE_CLIENT_HEADER_NAME), nativeClientHeader({ responseDeadlineMs }));
  await copyFile(NATIVE_CLIENT_SOURCE_PATH, sourcePath);
  const keyDefine = key ? [`-DVIBE64_CLIENT_KEY=${cStringLiteral(key)}`] : [];
  try {
    await execFileCommand("cc", ["-std=c99", "-O2", "-Wall", "-Werror", ...keyDefine, "-o", building, sourcePath], {
      cwd: outputDir,
      env,
      timeout: NATIVE_CLIENT_BUILD_TIMEOUT_MS
    });
    await chmod(building, 0o755);
    await rename(building, programPath);
  } catch (error) {
    await rm(building, { force: true });
    if (error?.code === "ENOENT") {
      throw new Error("no cc is on PATH.", { cause: error });
    }
    const said = String(error?.stderr || error?.message || error).trim();
    throw new Error(`The native git client did not build: ${said}`, { cause: error });
  }
  return programPath;
}

// The native client this editor process built, by key and PATH, so it builds each at most once; and whether it has said
// that git uses the Node client.
// readable-check: allow no-process-state - per-process: the native client this editor built, by key and PATH
const nativeClients = new Map();
let nodeClientReported = false;

/**
 * The native git client for this editor's source and generated header, whose SHA-256 is its key: built once per key
 * and PATH in this process, in a folder made for that build alone and removed after it, and held in memory. The editor
 * never runs or takes a program it finds where sessions may write (the attachments root): one a session left there
 * would run outside any session and reach every session as its git. Throws, saying why, when there is none.
 * @param {{ env: RuntimeEnv, responseDeadlineMs?: number }} options
 * @returns {Promise<{ key: string, program: Buffer }>}
 */
async function nativeGitClient({ env, responseDeadlineMs }) {
  const key = createHash("sha256").update(await readFile(NATIVE_CLIENT_SOURCE_PATH)).update("\0")
    .update(nativeClientHeader({ responseDeadlineMs })).digest("hex");
  // Remembered by the PATH it was built with too: a build with no compiler on one PATH says nothing of another.
  const built = `${key}\0${env.PATH ?? ""}`;
  if (!nativeClients.has(built)) {
    nativeClients.set(built, (async () => {
      const outputDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-native-git-"));
      try {
        return { key, program: await readFile(await buildCodexGitCommandClient({ outputDir, env, key, responseDeadlineMs })) };
      } finally {
        // removeTree, as every tree removal (23 Dec 2026: a plain recursive rm here failed
        // tests/server/removeTree.unit.test.js in Verify on b677d2c).
        await removeTree(outputDir);
      }
    })());
  }
  return nativeClients.get(built);
}

// The session folders being removed (removeWrappers), each with how many removals hold it, and the git writes under
// way in each folder (writeWrappers): a write never starts in a folder being removed, and a removal waits for one that
// started (the Review's checkpoint, 23 Dec 2026: a removal failed with ENOTEMPTY on the file a late write made).
// readable-check: allow no-process-state - per-process: this editor's own writes and removals of its session folders
const removingFolders = new Map();
// readable-check: allow no-process-state - per-process: the git writes this editor has under way in its session folders
const gitWrites = new Map();

/**
 * Removes a session's wrapper folder: from the call on, no git write of writeWrappers starts there, and one under way
 * is waited for. `beforeRemoval` runs first, inside that hold (the control's close, whose socket is in the folder).
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 * @param {() => Promise<unknown>} [beforeRemoval]
 */
async function removeWrappers(options, beforeRemoval = async () => {}) {
  const dir = commandHostDir(options);
  removingFolders.set(dir, (removingFolders.get(dir) || 0) + 1);
  try {
    await beforeRemoval();
    await Promise.allSettled([...gitWrites.get(dir) || []]);
    await removeTree(dir);
  } finally {
    const holds = removingFolders.get(dir) - 1;
    if (holds > 0) removingFolders.set(dir, holds);
    else removingFolders.delete(dir);
  }
}

/**
 * Writes the session's wrappers: git is the native client, copied into the session's folder, or the Node script when
 * the editor has none or is still building it; gh and vibe64-github are the Node script. Returns at once; `gitClient`
 * settles ("native" or "node") once the session's git is the one it stays.
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string, logger?: { info: Function, warn: Function } }} options
 */
async function writeWrappers(options) {
  const dir = commandHostDir(options);
  await mkdir(dir, {
    recursive: true
  });
  const source = wrapperScriptSource(controlFileHostPath(options));
  const gitPath = wrapperHostPath(options, "git");
  // A session never waits for the native client's build (seconds, the first time on a machine): until it is ready,
  // a new session's git is the Node script; once it is, or once the editor knows it has none, git is what it can be.
  const git = await readFile(gitPath).catch(() => null);
  await Promise.all(CODEX_GIT_COMMAND_WRAPPER_NAMES.map(async (command) => {
    if (command !== "git") await writeExecutableFileIfChanged(wrapperHostPath(options, command), source);
    else if (!git) await writeExecutableFileIfChanged(gitPath, source);
  }));
  const gitClient = nativeGitClient({ env: options.env }).then(({ program }) => ({ client: "native", content: program }), (error) => {
    if (!nodeClientReported) {
      nodeClientReported = true;
      options.logger?.info(`Managed git uses the Node client: ${error?.message || error}`);
    }
    return { client: "node", content: source };
  }).then(({ client, content }) => {
    // A session being removed, or removed meanwhile, gets no git back; a removal waits for a write that began before it.
    if (removingFolders.has(dir)) return client;
    const write = (async () => {
      if (await stat(dir).then(() => true, () => false)) await writeExecutableFileIfChanged(gitPath, content);
    })();
    if (!gitWrites.has(dir)) gitWrites.set(dir, new Set());
    gitWrites.get(dir).add(write);
    return write.finally(() => {
      gitWrites.get(dir)?.delete(write);
      if (!gitWrites.get(dir)?.size) gitWrites.delete(dir);
    }).then(() => client);
  }).catch((error) => {
    // Nothing awaits this but tests: a failed write keeps the git the session has.
    options.logger?.warn(`Managed git could not write the session's git: ${error?.message || error}`);
    return "unchanged";
  });
  return { gitClient };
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
  buildCodexGitCommandClient,
  CODEX_GIT_COMMAND_DIR_NAME,
  CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS,
  CODEX_GIT_COMMAND_WRAPPER_NAMES,
  commandEnvironment,
  commandHostDir,
  commandSocketHostPath,
  nativeGitClient,
  removeWrappers,
  VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV,
  wrapperScriptSource,
  writeControlFile,
  writeWrappers
};
