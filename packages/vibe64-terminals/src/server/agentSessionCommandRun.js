// The shell side of an agent session command: its environment contract, the wrapper, runner and
// rename scripts it installs, and reading a run's bounded output and result.

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { openFileBeneath, readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { createFileWake } from "@local/vibe64-execution/server/fileWake";
import { prepareSessionTempFolder } from "@local/vibe64-runtime/server/sessionTempFolder";
import { agentControlIdentitySource, vibe64ManagedExecutionProvider } from "@local/vibe64-execution/server";
import { sessionPathFromUnit } from "@local/vibe64-core/server/sessionSourcePath";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { commandLineFailure } from "./commandFailure.js";
import { unixCommandSocketPath } from "./unixJsonCommand.js";

const AGENT_SESSION_COMMAND_NAME = "vibe64-session-command";
const AGENT_SESSION_COMMAND_RUNNER_NAME = "vibe64-session-command-runner";
const AGENT_SESSION_COMMAND_SOCKET_NAME = "session-command.sock";
const AGENT_SESSION_COMMAND_RUNS_DIR_NAME = "session-command-runs";

// The fields each session command reads, as its route hands them over: any other, and a missing one it needs, is
// refused before the command acts (refuseUnreadFields). The session client below sends each command only its own.
const SESSION_COMMAND_FIELDS = Object.freeze({
  listProject: { operation: "session list-project", fields: ["projectSlug"], required: ["projectSlug"] },
  messageProject: {
    operation: "session message-project",
    fields: ["projectSlug", "message", "messageId", "destinationSessionId"],
    required: ["projectSlug", "message"]
  },
  projectPreview: { operation: "session project-preview", fields: ["projectSlug", "destinationSessionId"], required: ["projectSlug"] },
  renameSession: { operation: "session rename", fields: ["name"], required: ["name"] },
  retrySetup: { operation: "session setup retry", fields: [] },
  sessionStatus: { operation: "session status", fields: [] },
  updateSession: { operation: "session update", fields: ["fromBranch", "reviewedConflictId"] },
  saveSession: { operation: "session save", fields: [] },
  saveMessage: { operation: "session save-message", fields: ["message"] }
});

const AGENT_SESSION_COMMAND_CONTRACT_VERSION = "1";

const AGENT_SESSION_COMMAND_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;
const AGENT_SESSION_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
// A wait for a command's result wakes when the runner renames result.txt into place; this timer is only the safety
// check for a notification the folder watch missed (or could not be set up), never the normal path: createFileWake's
// pause.
const AGENT_SESSION_COMMAND_RESULT_FALLBACK_MS = 1000;
const VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV = "VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION";
const VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV = "VIBE64_AGENT_SESSION_COMMAND_GENERATION";
const VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV = "VIBE64_AGENT_SESSION_COMMAND_SESSION_ID";
const VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV = "VIBE64_AGENT_SESSION_COMMAND_SOCKET";
const VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV = "VIBE64_AGENT_SESSION_COMMAND_TOKEN";
const VIBE64_WRAPPER_ENV = "VIBE64_WRAPPER";
// The helper agent a wrapped command comes from, set only by the PreToolUse hook (agentSessionCommandHook.js) from its
// engine's own id: the run's agentId, which only the repeated-command count reads (agentCommandRepeats.js). It never
// decides access, a token or a read, and an id of another shape is the Main agent's.
const AGENT_ID_ENV = "VIBE64_AGENT_ID";
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const VIBE64_AGENT_SESSION_RUN_COMMAND_ENV = "VIBE64_AGENT_SESSION_RUN_COMMAND_BASE64";
const VIBE64_AGENT_SESSION_RUN_OUTPUT_ENV = "VIBE64_AGENT_SESSION_RUN_OUTPUT_PATH";
const VIBE64_AGENT_SESSION_RUN_RESULT_ENV = "VIBE64_AGENT_SESSION_RUN_RESULT_PATH";
const AGENT_SESSION_COMMAND_TIMEOUT_MINUTES = AGENT_SESSION_COMMAND_TIMEOUT_MS / 60_000;
// Where each long-lived thing an AI might keep alive through a command runs instead, for the timeout's answer and the
// notice of a database server inside a command.
const LONG_LIVED_PROCESS_HOMES = "Never keep a database server, dev server, watcher, queue or other long-lived process " +
  "alive through a command. Database tests use the session's own database server, which runs outside commands: the " +
  "test databases the Stack declares (TEST_DB_NAME for `jskit test --databases`, BROWSER_TEST_DB_NAME for browser " +
  "workers), where each test file or worker gets its own copy, made from one schema snapshot and dropped when the run " +
  "ends; `vibe64-helper database --help` says more. The app, its dev server and watchers run in Preview " +
  "(`vibe64-helper preview ensure --wait`), browser-test servers as declared test targets " +
  "(`vibe64-helper playwright --target <id>`), and a worker or queue as an App Service declared for Preview.";
// This capability permits session status, rename, project messages and role-checked plan commands. It
// does not expose the shell-execution token stripped from managed child commands.
const SESSION_RENAME_CONTROL_ENV = "VIBE64_SESSION_RENAME_CONTROL";

const AGENT_SESSION_CONTROL_ENV_NAMES = new Set([
  VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV,
  VIBE64_WRAPPER_ENV,
  AGENT_ID_ENV,
  "VIBE64_EXECUTION_ID"
]);
const AGENT_SESSION_DESKTOP_BUS_ENV_NAMES = new Set([
  "DBUS_SESSION_BUS_ADDRESS",
  "DBUS_STARTER_ADDRESS",
  "DBUS_STARTER_BUS_TYPE"
]);
// The engine's own sign-in, which its environment carries and the commands it asks for (the project's own code) must
// not: Claude's provider key and endpoint (ANTHROPIC_*) and plan token, Codex's home, key and custom home, an OpenAI
// key. A project that needs a provider key of its own has it in its Env, which its commands get as the project's.
const ENGINE_CREDENTIAL_ENV_PREFIXES = Object.freeze(["ANTHROPIC_", "OPENAI_"]);
const ENGINE_CREDENTIAL_ENV_NAMES = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_HOME",
  "VIBE64_CODEX_API_KEY",
  "VIBE64_CODEX_CUSTOM_HOME"
]);

/** Where the session command's wrapper, runner, socket and runs live in its host wrapper folder. */
function wrapperHostPath(wrapperHostDir = "") {
  return path.join(wrapperHostDir, AGENT_SESSION_COMMAND_NAME);
}

function runnerHostPath(wrapperHostDir = "") {
  return path.join(wrapperHostDir, AGENT_SESSION_COMMAND_RUNNER_NAME);
}

/** The command's socket, under this server process's temporary directory. */
function commandSocketHostPath(wrapperHostDir = "") {
  return unixCommandSocketPath(path.join(wrapperHostDir, AGENT_SESSION_COMMAND_SOCKET_NAME), { env: process.env });
}

function commandRunsHostPath(wrapperHostDir = "") {
  return path.join(wrapperHostDir, AGENT_SESSION_COMMAND_RUNS_DIR_NAME);
}

/**
 * Makes a command's own run folder under the session's runs, private to this server, where the runner writes what the
 * command prints (output.log) and its exit code (result.txt); `env` names them to the runner, with the command itself.
 * @param {string} wrapperHostDir
 * @param {string} commandId
 * @param {string} command
 */
async function createCommandRun(wrapperHostDir, commandId, command) {
  const root = path.join(commandRunsHostPath(wrapperHostDir), commandId);
  const outputPath = path.join(root, "output.log");
  const resultPath = path.join(root, "result.txt");
  await mkdir(root, { mode: 0o700, recursive: true });
  return {
    root,
    outputPath,
    resultPath,
    env: {
      [VIBE64_AGENT_SESSION_RUN_COMMAND_ENV]: Buffer.from(command, "utf8").toString("base64"),
      [VIBE64_AGENT_SESSION_RUN_OUTPUT_ENV]: outputPath,
      [VIBE64_AGENT_SESSION_RUN_RESULT_ENV]: resultPath
    }
  };
}

function commandWrapperSource() {
  return `#!/usr/bin/env -S node --
import http from "node:http";
import path from "node:path";
import process from "node:process";

const expectedName = ${JSON.stringify(AGENT_SESSION_COMMAND_NAME)};
const expectedVersion = ${JSON.stringify(AGENT_SESSION_COMMAND_CONTRACT_VERSION)};
const socketPath = String(process.env.${VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV} || "").trim();
const sessionId = String(process.env.${VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV} || "").trim();
const token = String(process.env.${VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV} || "").trim();
const generationId = String(process.env.${VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV} || "").trim();
const version = String(process.env.${VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV} || "").trim();
const command = String(process.argv[2] || "");
const agentId = String(process.env.${AGENT_ID_ENV} || "");

function fail(message, code = 1) {
  process.stderr.write(String(message || "Vibe64 session command failed.") + "\\n");
  process.exit(code);
}

function requestSocket(body) {
  const requestBody = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: "/agent-session-command/run",
      socketPath,
      timeout: ${AGENT_SESSION_COMMAND_TIMEOUT_MS + 30_000}
    }, (response) => {
      let responseText = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { responseText += chunk; });
      response.once("end", () => resolve(responseText));
    });
    request.once("error", reject);
    request.once("timeout", () => {
      const error = new Error("Vibe64 session command timed out.");
      error.code = "ETIMEDOUT";
      request.destroy(error);
    });
    request.end(requestBody);
  });
}

if (path.basename(process.argv[1] || "") !== expectedName) fail("Unsupported Vibe64 session command wrapper.");
if (!socketPath || !sessionId || !token || !generationId) fail("vibe64_agent_control_unavailable: Session command control is unavailable. Reconnect the assistant.");
if (version !== expectedVersion) fail("vibe64_agent_control_unavailable: Session command control is outdated. Reconnect the assistant.");
if (!command || process.argv.length !== 3) fail("Vibe64 session command input is invalid.", 2);

const responseText = await requestSocket({
  ...(${AGENT_ID_PATTERN}.test(agentId) ? { agentId } : {}),
  commandBase64: Buffer.from(command, "utf8").toString("base64url"),
  cwd: process.cwd(),
  env: process.env,
  generationId,
  sessionId,
  token
}).catch((error) => fail(error?.message || error));

let payload;
try {
  payload = JSON.parse(responseText || "{}");
} catch {
  fail("Vibe64 session command returned invalid JSON.");
}
if (payload.stdout) process.stdout.write(String(payload.stdout));
if (payload.stderr) process.stderr.write(String(payload.stderr));
else if (payload.ok === false && payload.error) process.stderr.write(String(payload.error) + "\\n");
process.exit(Number.isInteger(payload.exitCode) ? payload.exitCode : (payload.ok === false ? 1 : 0));
`;
}

/** @param {string} controlFilePath the session control file (agentControlIdentity.js), never the shell-execution token's */
function sessionRenameCommandSource(controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = [
  'Usage: vibe64-helper session status [--json] | setup retry | rename "Name" | list-project <project> [--json]',
  "  | update [--from <branch>] [--resolved <review-id>] [--json] | save [--json] | save-message [--show]",
  "  | message-project <project> [--session <session-id-or-name>] <message> [message-id: letters, digits, _ or -]",
  "  | project-preview <project> [--session <session-id-or-name>]",
  "update runs this session's Update (rebase onto its saved version), as its Update button does; it never saves.",
  "update --from <branch> brings another branch of the repository (such as main) into this session as a merge commit,",
  "as Bring in a branch does: Save the session's work and update it first; the next Save takes the merge to its branch.",
  "save runs this session's Save, as its Save button does, only in the main chat with Automatically save changes on;",
  "elsewhere it refuses and says why. Save a finished, checked piece of work, never mid-edit.",
  "save-message records, from stdin, the commit message the next Save uses (the Save button's, save's and automatic",
  "save's), in this session's repository and each connected one: a subject of at most 72 characters saying what",
  "changed, then a blank line and a body covering all the work since the last Save. For a fix the body has Symptom:",
  "(the exact error text, word for word), Cause:, Class: (what else could fail the same way, and what was checked)",
  "and Guard: when a check now catches it. It is used only for the work as it was when recorded, so record it after",
  "your last edit: a Save of files changed since then names the commit itself. Each one replaces the last; --show",
  "prints the one recorded. Without one, Save's Helper names the commit from the changed files alone.",
  "Without --session, the project's selected session is addressed; in your own project that is often your own session.",
  "To reach another session (by name, or \\"the other session\\"), first run list-project <project>, then pass its ID or name to --session.",
  "If exactly one other active session is listed, use it; ask the person only when several could be meant."
].join("\\n");
if (!args.length || args[0] === "--help" || args[0] === "-h") {
  console.log(usage);
  process.exit(0);
}
const status = args[0] === "status" && (args.length === 1 || args.length === 2 && args[1] === "--json");
const setupRetry = args[0] === "setup" && args[1] === "retry" && args.length === 2;
const listProject = args[0] === "list-project" && args[1]?.trim() &&
  (args.length === 2 || args.length === 3 && args[2] === "--json");
const explicitSession = ["message-project", "project-preview"].includes(args[0]) && args[2] === "--session";
const messageIndex = explicitSession ? 4 : 2;
const messageProject = args[0] === "message-project" &&
  [messageIndex + 1, messageIndex + 2].includes(args.length) &&
  args[1]?.trim() && args[messageIndex]?.trim() && (!explicitSession || args[3]?.trim());
const projectPreview = args[0] === "project-preview" && args.length === (explicitSession ? 4 : 2) &&
  args[1]?.trim() && (!explicitSession || args[3]?.trim());
const updateArgs = args[0] === "update" ? args.slice(1) : [];
const updateJson = updateArgs.includes("--json");
const resolvedAt = updateArgs.indexOf("--resolved");
const reviewedConflictId = resolvedAt >= 0 ? String(updateArgs[resolvedAt + 1] || "").trim() : "";
const fromAt = updateArgs.indexOf("--from");
const fromBranch = fromAt >= 0 ? String(updateArgs[fromAt + 1] || "").trim() : "";
const update = args[0] === "update" &&
  updateArgs.length === (updateJson ? 1 : 0) + (resolvedAt >= 0 ? 2 : 0) + (fromAt >= 0 ? 2 : 0) &&
  (resolvedAt < 0 || Boolean(reviewedConflictId) && !reviewedConflictId.startsWith("-")) &&
  (fromAt < 0 || Boolean(fromBranch) && !fromBranch.startsWith("-"));
const save = args[0] === "save" && (args.length === 1 || args.length === 2 && args[1] === "--json");
const saveJson = save && args[1] === "--json";
const saveMessage = args[0] === "save-message" && (args.length === 1 || args.length === 2 && args[1] === "--show");
if (!status && !setupRetry && !listProject && !messageProject && !projectPreview && !update && !save && !saveMessage && (args[0] !== "rename" || args.length !== 2 || !args[1].trim())) {
  console.error(usage);
  process.exit(2);
}
const route = listProject ? "list-project" : messageProject ? "message-project" : projectPreview ? "project-preview" : status ? "status" : setupRetry ? "setup-retry" : update ? "update" : save ? "save" : saveMessage ? "save-message" : "rename";
try {
  const control = sessionControlIdentity(JSON.parse(process.env.${SESSION_RENAME_CONTROL_ENV} || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  // Each route reads only its own fields and refuses any other, so each is sent only those.
  const body = JSON.stringify({
    ...(route === "rename" ? { name: args[1] } : {}),
    ...(listProject || messageProject || projectPreview ? { projectSlug: args[1] } : {}),
    ...(messageProject ? { message: args[messageIndex], messageId: args[messageIndex + 1] } : {}),
    ...(explicitSession ? { destinationSessionId: args[3] } : {}),
    ...(reviewedConflictId ? { reviewedConflictId } : {}),
    ...(fromBranch ? { fromBranch } : {}),
    ...(saveMessage && args[1] !== "--show" ? { message: readFileSync(0, "utf8") } : {}),
    token: control.token, sessionId: control.sessionId, generationId: control.generationId
  });
  // Update and Save fetch, rebase or push every repository of the session, so they wait as long as a session command runs.
  const long = update || save;
  const result = await new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: control.socketPath, method: "POST", path: "/agent-session-command/" + route,
      timeout: long ? ${AGENT_SESSION_COMMAND_TIMEOUT_MS} : 15000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error(update
      ? "Update is still running. Read vibe64-helper session status --json until repository.updateFirst.reason is no longer running."
      : save ? "Save is still running and carries on. In a few minutes run vibe64-helper session save again: it refuses while that Save runs, and says nothing is left to save once it has saved."
        : "Session control timed out.")));
    request.end(body);
  });
  if (long && result.status) {
    // A refusal is a failure: its words go to stderr unless the caller asked for JSON.
    (update ? updateJson : saveJson) ? console.log(JSON.stringify(result))
      : (result.ok === true ? console.log : console.error)(
        [result.message, result.next ? "Next: " + result.next : ""].filter(Boolean).join("\\n"));
    process.exitCode = result.ok === true ? 0 : 1;
  } else if (result.ok !== true) {
    throw new Error(result.error || "The session command failed.");
  } else if (listProject && args[2] !== "--json") {
    for (const session of result.sessions) {
      const marks = [session.own ? "your session" : "", session.selected ? "selected" : ""].filter(Boolean).join(", ");
      console.log([session.sessionId, session.sessionName === session.sessionId ? "" : session.sessionName, marks ? "(" + marks + ")" : ""]
        .filter(Boolean).join("  "));
    }
    if (!result.sessions.some((session) => !session.own)) {
      console.log("No other active session of " + result.projectSlug + " can receive a message.");
    }
  } else if (saveMessage) {
    console.log(args[1] === "--show"
      ? result.message || "No commit message is recorded since the last Save: Save's Helper would name the commit."
      : "Recorded for the work as it is now. A Save of exactly this work uses it; after another edit, run save-message again.");
  } else {
    console.log(projectPreview ? result.url : JSON.stringify(status || setupRetry || messageProject || listProject ? result : { sessionName: result.sessionName }));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`;
}

function commandRunnerSource() {
  return `#!/usr/bin/env bash
set +e

command_base64="\${${VIBE64_AGENT_SESSION_RUN_COMMAND_ENV}:-}"
output_path="\${${VIBE64_AGENT_SESSION_RUN_OUTPUT_ENV}:-}"
result_path="\${${VIBE64_AGENT_SESSION_RUN_RESULT_ENV}:-}"

if [ -z "$command_base64" ] || [ -z "$output_path" ] || [ -z "$result_path" ]; then
  exit 125
fi

unset ${VIBE64_AGENT_SESSION_RUN_COMMAND_ENV}
unset ${VIBE64_AGENT_SESSION_RUN_OUTPUT_ENV}
unset ${VIBE64_AGENT_SESSION_RUN_RESULT_ENV}

exec >>"$output_path" 2>&1

finish() {
  status=$?
  printf '%s\\n' "$status" >"$result_path.tmp"
  mv -f "$result_path.tmp" "$result_path"
}
trap finish EXIT

command_text="$(printf '%s' "$command_base64" | base64 --decode)" || exit 125
# A subshell, so a command that replaces its shell (exec) ends only the subshell and the trap still writes its status.
( eval "$command_text" )
`;
}

function sanitizedCommandEnvironment(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([name]) => (
      name &&
      !AGENT_SESSION_CONTROL_ENV_NAMES.has(name) &&
      !AGENT_SESSION_DESKTOP_BUS_ENV_NAMES.has(name) &&
      !ENGINE_CREDENTIAL_ENV_NAMES.has(name) &&
      !ENGINE_CREDENTIAL_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
      !name.startsWith("VIBE64_CODEX_APP_SERVER_") &&
      name !== "VIBE64_OPENCODE_SESSION_ENV_REGISTRY" &&
      ![
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_DB",
        "OPENCODE_SERVER_PASSWORD",
        "OPENCODE_SERVER_USERNAME"
      ].includes(name)
    ))
    .map(([name, item]) => [name, String(item ?? "")]));
}

/** The run's agent, when it has an id's shape (AGENT_ID_PATTERN), else "": the Main agent. @param {unknown} value */
const commandAgentId = (value) => typeof value === "string" && AGENT_ID_PATTERN.test(value) ? value : "";

function decodedCommand(value = "") {
  const normalized = toText(value);
  if (!normalized || !/^[A-Za-z0-9_-]+$/u.test(normalized)) {
    return "";
  }
  try {
    return Buffer.from(normalized, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Where an agent command runs: in the session's source or in its own
 * temporary folder, which this makes when missing and which is the command's
 * TMPDIR, so its throwaway files and repositories stay apart from every other
 * session's. On a managed host the session's units see that folder at /tmp, so
 * a folder there is the temporary folder's.
 * @param {string} cwd @param {string} sourceRoot
 */
async function sessionCommandCwd(cwd = "", sourceRoot = "") {
  // Only a folder the session's process names is read as its unit sees it: the session's own source never is.
  const givenCwd = toText(cwd);
  const resolvedCwd = path.resolve(!givenCwd ? sourceRoot
    : vibe64ManagedExecutionProvider() ? sessionPathFromUnit(givenCwd, sourceRoot) : givenCwd);
  let tempDirectory = "";
  try {
    tempDirectory = sourceRoot ? await prepareSessionTempFolder(sourceRoot) : "";
  } catch (error) {
    // A folder too long for sockets, or something else in its place: the command
    // fails with what to do, and none runs without its own TMPDIR.
    if (!String(error?.code || "").startsWith("vibe64_session_temp_folder_")) throw error;
    return commandLineFailure(error.message, error.code, { cwd: resolvedCwd, sourceRoot });
  }
  if (!sourceRoot || !(pathInsideOrEqual(sourceRoot, resolvedCwd) || (tempDirectory && pathInsideOrEqual(tempDirectory, resolvedCwd)))) {
    return commandLineFailure(
      "Agent commands must run inside the active session source or its temporary folder.",
      "vibe64_agent_session_command_cwd_invalid",
      {
        cwd: resolvedCwd,
        sourceRoot
      }
    );
  }
  return {
    allowedRoots: [sourceRoot, tempDirectory].filter(Boolean),
    cwd: resolvedCwd,
    ok: true,
    tempDirectory
  };
}

/**
 * How the editor reads what a command left in its run folder: the command can write there, so each file is read as
 * itself, never through a link the command put in its place (filesBeneath, links: "none").
 */
const COMMAND_RUN_FILES = Object.freeze({ links: "none", area: "the command's run folder" });

/**
 * A file the command left in its run folder, at most `maxBytes` of it: the whole file, or one longer than that as its
 * start and its end (where a run's failures and last error are) with a line between saying how many bytes were left
 * out, so a cut answer never passes for the whole output.
 * @param {string} filePath
 * @param {number} [maxBytes]
 */
async function readBoundedFile(filePath = "", maxBytes = AGENT_SESSION_COMMAND_OUTPUT_MAX_BYTES) {
  const { handle } = await openFileBeneath(path.dirname(filePath), path.basename(filePath), COMMAND_RUN_FILES);
  const readAt = async (position, size) => {
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, position);
    return buffer.subarray(0, bytesRead).toString("utf8");
  };
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return "";
    const fileSize = Math.max(0, Number(stats.size || 0));
    if (fileSize === 0) {
      return "";
    }
    if (fileSize <= maxBytes) {
      return await readAt(0, fileSize);
    }
    const headSize = Math.floor(maxBytes / 2);
    const tailSize = maxBytes - headSize;
    const omitted = fileSize - headSize - tailSize;
    return `${await readAt(0, headSize)}\n[${omitted} bytes of output left out here]\n${await readAt(fileSize - tailSize, tailSize)}`;
  } finally {
    await handle.close();
  }
}

// The runner writes one exit code there.
const COMMAND_RESULT_MAX_BYTES = 64;

function readCommandResult(resultPath = "") {
  return readFileBeneath(path.dirname(resultPath), path.basename(resultPath), {
    ...COMMAND_RUN_FILES,
    encoding: "utf8",
    maxBytes: COMMAND_RESULT_MAX_BYTES
  }).then(toText);
}

/**
 * Waits for the exit code the runner writes to `resultPath`, reading it when the run folder says `result.txt`
 * changed, and every `fallbackMs` in case a notification was missed.
 * @param {string} resultPath
 * @param {{ signal?: AbortSignal, timeoutMs?: number, fallbackMs?: number, readResult?: () => Promise<string> }} [options]
 *   readResult is the test's reader, to count reads; the result file's own read otherwise
 */
async function waitForCommandResult(resultPath = "", options = {}) {
  const {
    signal = null,
    timeoutMs = AGENT_SESSION_COMMAND_TIMEOUT_MS,
    fallbackMs = AGENT_SESSION_COMMAND_RESULT_FALLBACK_MS,
    readResult = () => readCommandResult(resultPath)
  } = options;
  const deadline = Date.now() + timeoutMs;
  // The watch opens before the first read, so a rename between that read and the watch is not missed. Without it
  // (inotify limit, no folder) the fallback check alone finds the result; the signal's abort wakes the wait too.
  const result = createFileWake(path.dirname(resultPath), path.basename(resultPath), { signal });
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const error = new Error("Vibe64 session command was cancelled.");
        error.code = "vibe64_agent_session_command_cancelled";
        throw error;
      }
      result.reset();
      try {
        return await readResult();
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
      await result.pause(Math.min(fallbackMs, deadline - Date.now()));
    }
  } finally {
    result.close();
  }
  const error = new Error("Vibe64 session command timed out.");
  error.code = "vibe64_agent_session_command_timeout";
  throw error;
}

/**
 * The answer to a command its time limit ended: what it wrote, then why it ended and where long-lived work runs.
 * @param {string} output
 */
function sessionCommandTimeoutFailure(output = "") {
  const message = `This command reached the ${AGENT_SESSION_COMMAND_TIMEOUT_MINUTES}-minute limit of an agent command ` +
    "and was stopped, with every process it started. Split long work into shorter commands. " + LONG_LIVED_PROCESS_HOMES;
  const written = String(output || "");
  return commandLineFailure(message, "vibe64_agent_session_command_timeout", {
    exitCode: 124,
    stderr: `${written}${written && !written.endsWith("\n") ? "\n" : ""}${message}\n`
  });
}

/**
 * The notice for a database server among a running command's processes.
 * @param {{ executable: string, pid: number }} server
 */
function databaseServerInCommandNotice({ executable, pid }) {
  return `Vibe64: an agent command of this session started a database server (${executable}, process ${pid}). It runs ` +
    "inside that command, so it ends when the command ends, at the latest at the command's " +
    `${AGENT_SESSION_COMMAND_TIMEOUT_MINUTES}-minute limit, and every test using it fails then. Stop it and move ` +
    "its tests to the session's own database server. " + LONG_LIVED_PROCESS_HOMES;
}

/**
 * Waits for a started session command's result, at most the command's time limit; meanwhile a planned restart's
 * record names it among what is running.
 * @param {string} resultPath
 * @param {{ sessionId: string, command: string, signal?: AbortSignal, timeoutMs?: number }} input timeoutMs is the
 *   command's limit, AGENT_SESSION_COMMAND_TIMEOUT_MS unless a test gives a shorter one
 */
async function waitForSessionCommand(resultPath, { sessionId, command, signal, timeoutMs = AGENT_SESSION_COMMAND_TIMEOUT_MS }) {
  const tracked = plannedRestart().trackCommand(toText(sessionId), command);
  try {
    return await waitForCommandResult(resultPath, { signal, timeoutMs });
  } finally {
    tracked.end();
  }
}

export {
  AGENT_SESSION_COMMAND_CONTRACT_VERSION,
  COMMAND_RUN_FILES,
  AGENT_SESSION_COMMAND_NAME,
  AGENT_SESSION_COMMAND_TIMEOUT_MS,
  commandRunnerSource,
  commandRunsHostPath,
  commandSocketHostPath,
  createCommandRun,
  databaseServerInCommandNotice,
  commandAgentId,
  commandWrapperSource,
  decodedCommand,
  readBoundedFile,
  runnerHostPath,
  sanitizedCommandEnvironment,
  SESSION_RENAME_CONTROL_ENV,
  sessionCommandCwd,
  sessionRenameCommandSource,
  sessionCommandTimeoutFailure,
  SESSION_COMMAND_FIELDS,
  VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV,
  VIBE64_AGENT_SESSION_RUN_COMMAND_ENV,
  VIBE64_AGENT_SESSION_RUN_OUTPUT_ENV,
  VIBE64_AGENT_SESSION_RUN_RESULT_ENV,
  VIBE64_WRAPPER_ENV,
  waitForCommandResult,
  waitForSessionCommand,
  wrapperHostPath
};
