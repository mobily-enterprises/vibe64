import path from "node:path";

import { agentControlEnvironmentIdentitySource, agentControlFilePath, writeAgentControlFile } from "@local/vibe64-execution/server";

import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  logOperationalEvent
} from "@local/vibe64-core/server/logging";
import {
  vibe64ErrorResponse
} from "@local/vibe64-core/server/serverResponses";

import { createAgentCommandProjectBinding } from "./agentCommandProjectBinding.js";
import {
  createSessionCommandServers,
  unixCommandSocketPath
} from "./unixJsonCommand.js";
import {
  writeExecutableFileIfChanged
} from "./writeExecutableFileIfChanged.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { commandLineFailure } from "./commandFailure.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").AgentDatabaseCommandService} AgentDatabaseCommandService */

const AGENT_DATABASE_COMMAND_NAME = "vibe64-database";
const AGENT_DATABASE_COMMAND_SOCKET_NAME = "database-command.sock";
const AGENT_DATABASE_COMMAND_CONTRACT_VERSION = "1";
const AGENT_DATABASE_COMMAND_REQUEST_MAX_BYTES = 528 * 1024;
const VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION_ENV = "VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION";
const VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV = "VIBE64_AGENT_DATABASE_COMMAND_GENERATION";
const VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID_ENV = "VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID";
const VIBE64_AGENT_DATABASE_COMMAND_SOCKET_ENV = "VIBE64_AGENT_DATABASE_COMMAND_SOCKET";
const VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV = "VIBE64_AGENT_DATABASE_COMMAND_TOKEN";
function wrapperHostPath(wrapperHostDir = "") {
  return path.join(wrapperHostDir, AGENT_DATABASE_COMMAND_NAME);
}

/** The command's socket, under this server process's temporary directory. */
function commandSocketHostPath(wrapperHostDir = "") {
  return unixCommandSocketPath(path.join(wrapperHostDir, AGENT_DATABASE_COMMAND_SOCKET_NAME), { env: process.env });
}

function usageText() {
  return [
    "Usage:",
    "  vibe64-helper database refresh [--json]",
    "  vibe64-helper database overview [--json]",
    "  vibe64-helper database erd [--json]",
    "  vibe64-helper database erd apply [--json] < moves.json",
    "",
    "Run this once after a migration or any other database schema change.",
    "It refreshes the session Database tool's tables, relationships, indexes, and ERD source.",
    "Overview reads the current schema, data-overview.json grouping, coverage and authoring instructions. It does not run queries or alter data.",
    "ERD reads saved table bounds, pins and routed connection paths. Its response includes the exact revision and move format. Apply accepts that revision and a batch of table moves as JSON on stdin; it changes only the session diagram. A field the batch or a move does not read, or a missing one it needs, is refused and nothing moves.",
    "",
    "Test databases:",
    "The session's database server is Vibe64's (or the person's own) and runs outside agent commands. Never start mariadbd, mysqld or postgres in a command: a command ends after 30 minutes, with every process it started.",
    "Run database tests on the test databases the Stack declares: TEST_DB_NAME for `jskit test --databases` (npm test), BROWSER_TEST_DB_NAME for browser workers. Each test file or worker gets its own copy (<name>_1, <name>_2, ...), made from one schema snapshot and dropped when the run ends; a run that was killed leaves none past the next run's start. Never create databases for tests outside TEST_DB_NAME's and BROWSER_TEST_DB_NAME's own names (<name>_...).",
    "Where the host gives them, TEST_DB_GRANTEE_USER and TEST_DB_GRANTEE_PASSWORD name one extra database user (MariaDB/MySQL), at DB_HOST and DB_PORT like DB_USER, for tests that need a second login, such as proving a grant or a refusal. It has no privileges until a test grants them: GRANT and REVOKE it only on TEST_DB_NAME or a database whose name starts with TEST_DB_NAME followed by _, and never create, drop or rename it. Browser suites get neither."
  ].join("\n") + "\n";
}


function parseArgs(args = []) {
  const values = Array.isArray(args) ? args.map((arg) => String(arg || "")) : [];
  const flags = values.filter((arg) => arg.startsWith("-"));
  const positionals = values.filter((arg) => !arg.startsWith("-"));
  return {
    command: toText(positionals[0]).toLowerCase(),
    help: flags.includes("--help") || flags.includes("-h") || positionals[0] === "help",
    json: flags.includes("--json"),
    positionals,
    unsupportedFlag: flags.find((flag) => !["--help", "-h", "--json"].includes(flag)) || ""
  };
}

function validateCommand(parsed = {}) {
  if (parsed.unsupportedFlag) {
    return commandLineFailure(`Unsupported option: ${parsed.unsupportedFlag}`, "vibe64_agent_database_command_option_unsupported", {
      exitCode: 2,
      params: { option: parsed.unsupportedFlag },
      stderr: `Unsupported option: ${parsed.unsupportedFlag}\n\n${usageText()}`
    });
  }
  if (!parsed.command || parsed.help) {
    return {
      exitCode: 0,
      ok: true,
      stdout: usageText()
    };
  }
  const singleCommand = ["refresh", "overview", "erd"].includes(parsed.command) && parsed.positionals.length === 1;
  const applyMoves = parsed.command === "erd" && parsed.positionals.length === 2 && parsed.positionals[1] === "apply";
  if (!singleCommand && !applyMoves) {
    return commandLineFailure("The database command accepts refresh, overview, erd or erd apply.", "vibe64_agent_database_command_usage", {
      exitCode: 2,
      stderr: `The database command accepts refresh, overview, erd or erd apply.\n\n${usageText()}`
    });
  }
  return null;
}

/** @param {string} controlFilePath the session's database control file (agentControlIdentity.js) */
function commandWrapperSource(controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const commandName = path.basename(process.argv[1] || "");
const expectedVersion = ${JSON.stringify(AGENT_DATABASE_COMMAND_CONTRACT_VERSION)};
${agentControlEnvironmentIdentitySource({ controlFilePath, envPrefix: "VIBE64_AGENT_DATABASE_COMMAND" })}const { generationId, sessionId, socketPath, token } = controlIdentity;
const version = String(controlIdentity.contractVersion || "").trim();

function fail(message, code = 1) {
  process.stderr.write(String(message || "Vibe64 database command failed.") + "\\n");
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
      path: "/agent-database-command/run",
      socketPath
    }, (response) => {
      let responseText = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { responseText += chunk; });
      response.once("end", () => resolve(responseText));
    });
    request.once("error", reject);
    request.end(requestBody);
  });
}

if (commandName !== ${JSON.stringify(AGENT_DATABASE_COMMAND_NAME)}) fail("Unsupported Vibe64 database command wrapper.");
if (!socketPath || !sessionId || !token || !generationId) fail("Vibe64 database command identity is unavailable for this session.");
if (version !== expectedVersion) fail("Vibe64 database command contract does not match this session.");

const args = process.argv.slice(2);
const positionals = args.filter((arg) => !arg.startsWith("-"));
let changes;
if (positionals[0]?.trim().toLowerCase() === "erd" && positionals[1] === "apply" && !args.includes("--help") && !args.includes("-h")) {
  let source = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    source += chunk;
    if (Buffer.byteLength(source) > 512 * 1024) fail("ERD moves exceed 512 KiB.");
  }
  try { changes = JSON.parse(source); } catch { fail("Provide ERD moves as valid JSON on stdin."); }
}
const responseText = await requestSocket({
  args,
  changes,
  generationId,
  sessionId,
  token
}).catch((error) => fail(error?.message || error));
let payload;
try {
  payload = JSON.parse(responseText || "{}");
} catch {
  fail("Vibe64 database command returned invalid JSON.");
}
if (payload.stdout) process.stdout.write(String(payload.stdout).endsWith("\\n") ? String(payload.stdout) : String(payload.stdout) + "\\n");
if (payload.stderr) process.stderr.write(String(payload.stderr).endsWith("\\n") ? String(payload.stderr) : String(payload.stderr) + "\\n");
else if (payload.ok === false && payload.error) process.stderr.write(String(payload.error) + "\\n");
process.exit(Number.isInteger(payload.exitCode) ? payload.exitCode : (payload.ok === false ? 1 : 0));
`;
}

const commandServers = createSessionCommandServers({
  routePrefix: "/agent-database-command",
  routes: {
    "/agent-database-command/run": { handle: ({ commandService, input, projectSlug }) => commandService.run(input, { projectSlug }) }
  },
  label: "database",
  maxBytes: AGENT_DATABASE_COMMAND_REQUEST_MAX_BYTES,
  invalidJsonError: { code: "vibe64_agent_database_command_invalid_json", message: "Vibe64 database command input must be valid JSON." },
  tooLargeError: { code: "vibe64_agent_database_command_input_too_large", message: "Vibe64 database command input is too large." },
  notFound: commandLineFailure("Unknown Vibe64 database command route.", "vibe64_agent_database_command_route_not_found"),
  rejection: {
    statusCode: 409,
    payload: commandLineFailure(
      "Managed database control generation is no longer current. Reconnect the assistant.",
      "vibe64_agent_control_unavailable",
      { messageCode: "vibe64_agent_database_control_stale" }
    )
  },
  requestFailure: {
    fallbackCode: "vibe64_agent_database_command_request_failed",
    fallbackMessage: "Vibe64 database command request failed."
  },
  errorBody: (payload) => ({ ...payload, exitCode: 1, stderr: `${payload.error}\n` })
});

/**
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {() => object | null} dependencies.readDatabaseTools the installed database tools service, or null without one
 */
function createAgentDatabaseCommandService({
  logger,
  project,
  readDatabaseTools
}) {
  const projectBinding = createAgentCommandProjectBinding(project, {
    sessionRequired: ["Vibe64 database command session id is required.", "vibe64_agent_database_command_session_required"],
    projectRequired: [
      "Vibe64 database command could not bind this session to a project.",
      "vibe64_agent_database_command_project_required"
    ],
    unbound: ["This database command is not bound to an active session.", "vibe64_agent_database_command_session_unbound"],
    changed: [
      "Vibe64 database command session project no longer matches its bound project.",
      "vibe64_agent_database_command_project_binding_changed"
    ]
  });
  async function bindSession(sessionId = "") {
    const binding = await projectBinding.bind(sessionId);
    return {
      ok: true,
      projectContextRoot: binding.projectContextRoot,
      projectSlug: binding.projectSlug,
      sessionId: toText(sessionId)
    };
  }

  /**
   * @param {object} [input]
   * @param {{ projectSlug?: string }} [session] the project of the command server the request came through
   */
  async function run(input = {}, { projectSlug = "" } = {}) {
    const startedAt = Date.now();
    const parsed = parseArgs(input.args);
    const sessionId = toText(input.sessionId);
    let result;
    try {
      result = validateCommand(parsed);
      if (!result) {
        const databaseTools = readDatabaseTools();
        if (!databaseTools) throw vibe64Error("The session Database tool is unavailable.", "vibe64_agent_database_command_unavailable");
        if (parsed.command === "erd" || parsed.command === "overview") {
          const payload = await projectBinding.run(sessionId, () => {
            if (parsed.command === "overview") return databaseTools.readOverview({ sessionId });
            if (parsed.positionals[1] === "apply") return databaseTools.moveErdTables({ sessionId, changes: input.changes });
            return databaseTools.readErd({ sessionId });
          }, { projectSlug });
          if (payload?.ok === false) throw vibe64Error(payload.error, payload.code);
          result = { exitCode: 0, ok: true, stdout: `${JSON.stringify(payload, null, 2)}\n` };
        } else {
          const refreshed = await projectBinding.run(sessionId, () => databaseTools.refreshSchema({
            sessionId,
            source: "agent"
          }), { projectSlug });
          if (refreshed?.ok === false) {
            throw vibe64Error(
              refreshed.error || "Database schema refresh failed.",
              refreshed.code || "vibe64_agent_database_command_failed"
            );
          }
          const payload = {
            ok: true,
            refreshedAt: refreshed.schema?.refreshedAt || "",
            tableCount: Number(refreshed.schema?.tables?.length || 0)
          };
          result = {
            exitCode: 0,
            ok: true,
            stdout: parsed.json
              ? `${JSON.stringify(payload, null, 2)}\n`
              : `Database schema refreshed: ${payload.tableCount} tables/views.\n`
          };
        }
      }
    } catch (error) {
      const payload = vibe64ErrorResponse(error, {
        fallbackCode: "vibe64_agent_database_command_failed",
        fallbackMessage: "Vibe64 database command failed."
      });
      result = { ...payload, exitCode: 1, stderr: `${payload.error}\n` };
    }
    logOperationalEvent(logger, result?.ok === false ? "warn" : "info", {
      code: toText(result?.code),
      command: parsed.command,
      component: "vibe64.agent_database_command",
      durationMs: Date.now() - startedAt,
      event: "vibe64.agent_database_command.finished",
      exitCode: Number(result?.exitCode ?? (result?.ok === false ? 1 : 0)),
      ok: result?.ok !== false,
      sessionId
    }, "Vibe64 agent database command finished.");
    return result;
  }

  function closeAllForSession(sessionId = "") {
    return projectBinding.closeSession(sessionId, commandServers);
  }

  return Object.freeze({
    bindSession,
    closeAllForSession,
    logger,
    run
  });
}

/**
 * @param {object} options
 * @param {AgentDatabaseCommandService} options.commandService
 * @param {string} [options.sessionId]
 * @param {string} [options.wrapperHostDir]
 */
async function prepareAgentDatabaseCommand({ commandService, sessionId = "", wrapperHostDir = "" }) {
  const normalizedSessionId = toText(sessionId);
  const normalizedWrapperHostDir = toText(wrapperHostDir);
  if (!normalizedSessionId || !normalizedWrapperHostDir) return { env: {}, ok: false };
  const binding = await commandService.bindSession(normalizedSessionId);
  const controlFilePath = agentControlFilePath(normalizedWrapperHostDir, "database");
  await writeExecutableFileIfChanged(wrapperHostPath(normalizedWrapperHostDir), commandWrapperSource(controlFilePath));
  const server = await commandServers.ensure({
    commandService,
    projectSlug: binding?.projectSlug,
    sessionId: normalizedSessionId,
    socketPath: commandSocketHostPath(normalizedWrapperHostDir)
  });
  await writeAgentControlFile(controlFilePath, {
    contractVersion: AGENT_DATABASE_COMMAND_CONTRACT_VERSION,
    generationId: server.generationId,
    sessionId: normalizedSessionId,
    socketPath: server.socketPath,
    token: server.token
  });
  return {
    env: {
      [VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION_ENV]: AGENT_DATABASE_COMMAND_CONTRACT_VERSION,
      [VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV]: server.generationId,
      [VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID_ENV]: normalizedSessionId,
      [VIBE64_AGENT_DATABASE_COMMAND_SOCKET_ENV]: commandSocketHostPath(normalizedWrapperHostDir),
      [VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV]: server.token
    },
    hostSocketPath: commandSocketHostPath(normalizedWrapperHostDir),
    hostWrapperPath: wrapperHostPath(normalizedWrapperHostDir),
    ok: true
  };
}

const __testables = Object.freeze({
  AGENT_DATABASE_COMMAND_NAME,
  VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV
});

export {
  createAgentDatabaseCommandService,
  prepareAgentDatabaseCommand,
  __testables
};
