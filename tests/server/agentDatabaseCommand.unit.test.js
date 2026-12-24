import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  __testables,
  createAgentDatabaseCommandService,
  prepareAgentDatabaseCommand
} from "../../packages/vibe64-terminals/src/server/agentDatabaseCommand.js";
import { agentSessionCommandEnvironmentIsHealthy } from "../../packages/vibe64-terminals/src/server/agentCommandEnvironment.js";
import { requestUnixJsonCommand } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import {
  currentProjectRequestContext,
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { endChildInput } from "./childInputTestHelpers.js";

const {
  AGENT_DATABASE_COMMAND_NAME,
  VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV
} = __testables;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function project() {
  const state = {
    contexts: [],
    currentProject: {
      projectRoot: "/srv/projects/catalogue",
      slug: "catalogue"
    }
  };
  return {
    state,
    async readCurrentProject() {
      return state.currentProject;
    },
    async runInProjectContext(slug, operation) {
      state.contexts.push(slug);
      return operation();
    }
  };
}

function run(command, args, env, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    let stdout = "";
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr, stdout }));
    endChildInput(child, input);
  });
}

test("agent database command refreshes only its bound session schema", async () => {
  const projectRecord = project();
  const refreshes = [];
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: projectRecord, readDatabaseTools: () => databaseTools });
  databaseTools = ({
    async refreshSchema(input) {
      refreshes.push(input);
      return {
        ok: true,
        schema: {
          refreshedAt: "2026-08-25T00:00:00.000Z",
          tables: [{}, {}, {}]
        }
      };
    }
  });
  await command.bindSession("database-session");

  const result = await command.run({
    args: ["refresh", "--json"],
    sessionId: "database-session"
  });

  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    refreshedAt: "2026-08-25T00:00:00.000Z",
    tableCount: 3
  });
  assert.deepEqual(refreshes, [{ sessionId: "database-session", source: "agent" }]);
  assert.deepEqual(projectRecord.state.contexts, ["catalogue"]);

  const otherSession = await command.run({
    args: ["refresh"],
    sessionId: "other-session"
  });
  assert.equal(otherSession.ok, false);
  assert.equal(otherSession.code, "vibe64_agent_database_command_session_unbound");
});

test("the database command's help names the session's test databases and why a command never runs a database server", async () => {
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: project(), readDatabaseTools: () => null });
  await command.bindSession("database-session");
  const help = await command.run({ args: ["--help"], sessionId: "database-session" });
  assert.equal(help.ok, true);
  assert.match(help.stdout, /Never start mariadbd, mysqld or postgres in a command: a command ends after 30 minutes, with every process it started\./u);
  assert.match(help.stdout, /TEST_DB_NAME for `jskit test --databases` \(npm test\), BROWSER_TEST_DB_NAME for browser workers\. Each test file or worker gets its own copy/u);
  assert.match(help.stdout, /made from one schema snapshot and dropped when the run ends/u);
});

test("agent database overview exposes schema and authoring guidance only for its bound session", async () => {
  const projectRecord = project();
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: projectRecord, readDatabaseTools: () => databaseTools });
  const reads = [];
  databaseTools = ({
    refreshSchema() { assert.fail("Overview should use the existing snapshot"); },
    async readOverview(input) { reads.push(input); return { ok: true, schema: { tables: [] }, coverage: { total: 0 }, instructions: "Group main actors" }; }
  });
  await command.bindSession("overview-session");
  const result = await command.run({ args: ["overview", "--json"], sessionId: "overview-session" });
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(result.stdout).instructions, "Group main actors");
  assert.deepEqual(reads, [{ sessionId: "overview-session" }]);
  const denied = await command.run({ args: ["overview", "--json"], sessionId: "not-bound" });
  assert.equal(denied.code, "vibe64_agent_database_command_session_unbound");
  assert.equal(reads.length, 1);
});

test("agent database command refuses a stale project binding", async () => {
  const projectRecord = project();
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: projectRecord, readDatabaseTools: () => databaseTools });
  databaseTools = ({
    async refreshSchema() {
      assert.fail("a stale project must not reach the database provider");
    }
  });
  await command.bindSession("stale-database-session");
  projectRecord.state.currentProject = {
    projectRoot: "/srv/projects/recreated-catalogue",
    slug: "catalogue"
  };

  const result = await command.run({
    args: ["refresh"],
    sessionId: "stale-database-session"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_agent_database_command_project_binding_changed");
});

test("agent ERD wrapper reads geometry and submits stdin moves only to its bound session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-erd-command-"));
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: project(), readDatabaseTools: () => databaseTools });
  const calls = [];
  databaseTools = ({
    refreshSchema() { assert.fail("ERD commands do not refresh the schema"); },
    async readErd(input) { calls.push(input); return { ok: true, revision: 7, nodes: [], connections: [] }; },
    async moveErdTables(input) { calls.push(input); return { ok: true, revision: 8, previousMoves: [] }; }
  });
  try {
    const prepared = await prepareAgentDatabaseCommand({ commandService: command, sessionId: "erd-session", wrapperHostDir: root });
    const env = { ...process.env, ...prepared.env };
    const read = await run(prepared.hostWrapperPath, ["erd", "--json"], env);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).revision, 7);
    assert.deepEqual(calls, [{ sessionId: "erd-session" }]);
    const changes = { revision: 7, moves: [{ table: "public.items", x: 200, y: 300 }] };
    const applyArguments = [
      ["erd", "apply", "--json"],
      ["--json", "erd", "apply"],
      ["erd", "--json", "apply"]
    ];
    for (const args of applyArguments) {
      const moved = await run(prepared.hostWrapperPath, args, env, JSON.stringify(changes));
      assert.equal(moved.code, 0, moved.stderr);
      assert.equal(JSON.parse(moved.stdout).revision, 8);
      assert.deepEqual(calls.at(-1), { sessionId: "erd-session", changes }, args.join(" "));
    }
    assert.equal(calls.length, 4);
    const invalid = await run(prepared.hostWrapperPath, ["erd", "apply"], env, "not JSON");
    assert.equal(invalid.code, 1);
    assert.equal(calls.length, 4);
    const denied = await command.run({ args: ["erd", "apply"], sessionId: "other-session", changes });
    assert.equal(denied.code, "vibe64_agent_database_command_session_unbound");
    assert.equal(calls.length, 4);
  } finally {
    await command.closeAllForSession("erd-session");
    await rm(root, { force: true, recursive: true });
  }
});

test("agent database wrapper authenticates to its session socket", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-database-command-"));
  const projectRecord = project();
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: projectRecord, readDatabaseTools: () => databaseTools });
  const sessionId = "database-wrapper-session";
  databaseTools = ({
    async refreshSchema() {
      return { ok: true, schema: { refreshedAt: "now", tables: [{}, {}] } };
    }
  });
  try {
    const prepared = await prepareAgentDatabaseCommand({
      commandService: command,
      sessionId,
      wrapperHostDir: root
    });

    assert.equal(prepared.ok, true);
    assert.equal((await stat(path.join(root, AGENT_DATABASE_COMMAND_NAME))).isFile(), true);
    assert.equal(prepared.env[VIBE64_AGENT_DATABASE_COMMAND_SESSION_ID_ENV], sessionId);
    assert.equal(prepared.env[VIBE64_AGENT_DATABASE_COMMAND_CONTRACT_VERSION_ENV], "1");
    assert.equal(prepared.env[VIBE64_AGENT_DATABASE_COMMAND_SOCKET_ENV], prepared.hostSocketPath);
    assert.match(prepared.env[VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV], UUID);
    assert.match(prepared.env[VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV], UUID);

    const executed = await run(prepared.hostWrapperPath, ["refresh"], {
      ...process.env,
      ...prepared.env
    });
    assert.equal(executed.code, 0);
    assert.equal(executed.stderr, "");
    assert.match(executed.stdout, /2 tables\/views/u);
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("agent database control has random credentials, a generation and a health check", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-database-control-"));
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: project(), readDatabaseTools: () => databaseTools });
  const sessionId = "database-control-session";
  databaseTools = ({ async refreshSchema() { return { ok: true, schema: { tables: [] } }; } });
  try {
    const first = await prepareAgentDatabaseCommand({ commandService: command, sessionId, wrapperHostDir: root });
    assert.equal(await agentSessionCommandEnvironmentIsHealthy(first.env), true);
    const body = {
      args: ["refresh"], sessionId,
      generationId: first.env[VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV],
      token: first.env[VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV]
    };
    const socketPath = first.hostSocketPath;
    const stale = await requestUnixJsonCommand({ body: { ...body, generationId: "" }, path: "/agent-database-command/run", socketPath });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.payload.code, "vibe64_agent_control_unavailable");

    await command.closeAllForSession(sessionId);
    assert.equal(await agentSessionCommandEnvironmentIsHealthy(first.env), false);
    const second = await prepareAgentDatabaseCommand({ commandService: command, sessionId, wrapperHostDir: root });
    assert.notEqual(second.env[VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV], first.env[VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV],
      "the token cannot be recomputed from the session and its paths");
    const replayed = await requestUnixJsonCommand({ body, path: "/agent-database-command/run", socketPath });
    assert.equal(replayed.statusCode, 409);
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("two projects' sessions of one id each refresh only their own project's schema through their own control, and closing one leaves the other's working", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-database-projects-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const refreshedIn = [];
  const command = createAgentDatabaseCommandService({
    logger: silentLogger,
    // The project service answers for the project its request runs in.
    project: {
      async readCurrentProject() {
        const slug = currentProjectRequestContext()?.slug;
        return { projectRoot: `/srv/projects/${slug}`, slug };
      },
      runInProjectContext: inProject
    },
    readDatabaseTools: () => ({
      async refreshSchema() {
        refreshedIn.push(currentProjectRequestContext()?.slug);
        return { ok: true, schema: { tables: [] } };
      }
    })
  });
  // Two projects' sessions started in the same second share an id.
  const sessionId = "same-second-session";
  t.after(async () => {
    await inProject("shop", () => command.closeAllForSession(sessionId));
    await inProject("blog", () => command.closeAllForSession(sessionId));
    await rm(root, { force: true, recursive: true });
  });
  const prepare = (slug) => inProject(slug, async () => {
    const wrapperHostDir = path.join(root, slug);
    await mkdir(wrapperHostDir);
    return prepareAgentDatabaseCommand({ commandService: command, sessionId, wrapperHostDir });
  });
  const refresh = (prepared) => requestUnixJsonCommand({
    body: {
      args: ["refresh"],
      generationId: prepared.env[VIBE64_AGENT_DATABASE_COMMAND_GENERATION_ENV],
      sessionId,
      token: prepared.env[VIBE64_AGENT_DATABASE_COMMAND_TOKEN_ENV]
    },
    path: "/agent-database-command/run",
    socketPath: prepared.hostSocketPath
  });
  const shop = await prepare("shop");
  const blog = await prepare("blog");

  assert.equal((await refresh(shop)).payload.exitCode, 0);
  assert.equal((await refresh(blog)).payload.exitCode, 0);
  await inProject("shop", () => command.closeAllForSession(sessionId));
  assert.equal(await agentSessionCommandEnvironmentIsHealthy(shop.env), false);
  assert.equal(await agentSessionCommandEnvironmentIsHealthy(blog.env), true);
  assert.equal((await refresh(blog)).payload.exitCode, 0);
  assert.deepEqual(refreshedIn, ["shop", "blog", "blog"]);
});

test("agent database control never removes a socket owned by another live listener", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-database-owner-"));
  let databaseTools = null;
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: project(), readDatabaseTools: () => databaseTools });
  const sessionId = "database-owner-session";
  const probe = await prepareAgentDatabaseCommand({ commandService: command, sessionId, wrapperHostDir: root });
  await command.closeAllForSession(sessionId);
  const other = http.createServer((_request, response) => response.end("{}"));
  await new Promise((resolve) => other.listen(probe.hostSocketPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => other.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  await assert.rejects(
    prepareAgentDatabaseCommand({ commandService: command, sessionId, wrapperHostDir: root }),
    { code: "vibe64_agent_control_owner_unverified" }
  );
  assert.equal((await stat(probe.hostSocketPath)).isSocket(), true);
});
