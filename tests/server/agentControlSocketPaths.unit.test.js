import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { existsSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareCodexGitCommand, removeCodexGitCommandSession } from "../../packages/vibe64-terminals/src/server/codexGitCommand.js";
import { prepareAgentPreviewCommand } from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import { prepareAgentEnvCommand } from "../../packages/vibe64-terminals/src/server/agentEnvCommand.js";
import { prepareAgentDatabaseCommand } from "../../packages/vibe64-terminals/src/server/agentDatabaseCommand.js";
import { prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { prepareAgentPagesCommand } from "../../packages/vibe64-terminals/src/server/agentPagesCommand.js";
import { agentSessionCommandEnvironmentIsHealthy } from "../../packages/vibe64-terminals/src/server/agentCommandEnvironment.js";
import { createSessionCommandServers, requestUnixJsonCommand, unixCommandSocketFolder, unixCommandSocketPath } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { DAEMON_USERNAME_PREFIX, MANAGED_ROOT } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { assertSessionTempRootFits } from "../../packages/vibe64-runtime/src/server/sessionTempFolder.js";

// A session control with no routes of its own: only its health probe answers.
const FIXTURE_CONTROL = Object.freeze({
  routePrefix: "/fixture-command",
  label: "fixture",
  maxBytes: 4096,
  invalidJsonError: { code: "fixture_invalid_json", message: "Fixture input must be valid JSON." },
  tooLargeError: { code: "fixture_input_too_large", message: "Fixture input is too large." },
  notFound: { ok: false, code: "fixture_route_not_found" },
  rejection: { statusCode: 409, payload: { ok: false, code: "vibe64_agent_control_unavailable" } },
  requestFailure: { fallbackCode: "fixture_request_failed", fallbackMessage: "Fixture request failed." }
});

test("a timed-out control health probe retains the listener and its credentials for retry", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "v64-health-"));
  const socketPath = path.join(root, "control.sock");
  const sessionId = "fixture-session";
  const commandService = { logger: silentLogger };
  const servers = createSessionCommandServers({ ...FIXTURE_CONTROL, healthTimeoutMs: 250 });
  const control = await servers.ensure({ commandService, sessionId, socketPath });
  // A listener that does not answer takes over the socket path, so the next
  // health probe of the live control times out.
  const requests = [];
  let respond = false;
  const unanswered = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(input);
    if (respond) response.end(JSON.stringify({ ok: true, sessionId: input.sessionId, generationId: input.generationId }));
  });
  t.after(async () => {
    unanswered.closeAllConnections();
    await new Promise(resolve => unanswered.close(resolve));
    await servers.closeForSession(sessionId);
    await rm(root, { recursive: true, force: true });
  });
  await rm(socketPath);
  await new Promise(resolve => unanswered.listen(socketPath, resolve));
  await assert.rejects(servers.ensure({ commandService, sessionId, socketPath }), error => {
    assert.equal(error.code, "vibe64_agent_control_unavailable");
    assert.equal(error.cause.code, "ETIMEDOUT");
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(control.server.listening, true);
  respond = true;
  assert.equal(await servers.ensure({ commandService, sessionId, socketPath }), control);
  assert.deepEqual(requests.at(-1), {
    sessionId, generationId: control.generationId, token: control.token
  });
  unanswered.closeAllConnections();
  await new Promise(resolve => unanswered.close(resolve));
  const replacement = await servers.ensure({ commandService, sessionId, socketPath });
  assert.notEqual(replacement.generationId, control.generationId, "a missing socket still permits recovery");
  assert.equal(control.server.listening, false);
});

test("each control request connects anew and closes its connection with the answer", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "v64-health-"));
  const socketPath = path.join(root, "control.sock");
  const sessionId = "fixture-session";
  const servers = createSessionCommandServers(FIXTURE_CONTROL);
  t.after(async () => {
    await servers.closeForSession(sessionId);
    await rm(root, { recursive: true, force: true });
  });
  const control = await servers.ensure({ commandService: { logger: silentLogger }, sessionId, socketPath });
  const connections = [];
  control.server.on("connection", socket => connections.push(socket));
  const body = { sessionId, generationId: control.generationId, token: control.token };
  for (const request of [1, 2]) {
    const answer = await requestUnixJsonCommand({ socketPath, path: "/fixture-command/health", body });
    assert.equal(answer.payload?.ok, true, answer.text);
    // A request reaches whatever listens on the path now, never an earlier listener's kept connection.
    assert.equal(connections.length, request, "each request has a connection of its own");
    // And leaves none open: a kept connection holds its process up for seconds after the work has ended.
    const socket = connections.at(-1);
    if (!socket.destroyed) await once(socket, "close");
  }
});

test("all assistant controls connect with long workspace paths and stay isolated", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "v64-control-paths-"));
  const sockets = new Set();
  const sessionId = "2026-09-20_11-19-52";
  const commandService = {
    async bindSession() {},
    helperGroups: [],
    logger: silentLogger,
    registerBrowserWorker() {},
    async run(input) { return { ok: true, sessionId: input.sessionId }; }
  };
  try {
    for (const workspace of ["example-ws", "workspace-with-a-much-longer-name"]) {
      const attachmentRoot = path.join(root, "home", `daemon-${workspace}`, ".local/state/vibe64/attachments");
      const git = await prepareCodexGitCommand({
        commandService,
        env: { ...process.env, VIBE64_CODEX_ATTACHMENTS_ROOT: attachmentRoot },
        sessionId,
        stateRoot: path.join(root, workspace, "state")
      });
      const options = { commandService, env: process.env, sessionId, wrapperHostDir: git.hostWrapperDir };
      assert.ok(Buffer.byteLength(path.join(git.hostWrapperDir, "preview-command.sock")) > 107);
      assert.ok(Buffer.byteLength(path.join(git.hostWrapperDir, "session-command.sock")) > 107);
      const preview = await prepareAgentPreviewCommand(options);
      const environment = await prepareAgentEnvCommand(options);
      const database = await prepareAgentDatabaseCommand(options);
      const session = await prepareAgentSessionCommand(options);
      const pages = await prepareAgentPagesCommand(options);
      // Every control of a session, and its Preview's browser worker, listens in that session's own sockets' folder,
      // which its units' views name (sessionExecutionView.js).
      const ownFolder = unixCommandSocketFolder(git.hostWrapperDir, { env: process.env });
      assert.deepEqual([...new Set([git, preview, environment, database, session, pages].map((prepared) => prepared.hostSocketPath)
        .concat(preview.hostBrowserSocketPath).map((socket) => path.dirname(socket)))], [ownFolder], workspace);
      assert.equal(pages.ok, true);
      sockets.add(pages.hostSocketPath);
      for (const [prepared, prefix, route] of [
        [git, "VIBE64_CODEX_GIT_COMMAND", "/codex-git-command/run"],
        [preview, "VIBE64_AGENT_PREVIEW_COMMAND", "/agent-preview-command/run"],
        [environment, "VIBE64_AGENT_ENV_COMMAND", "/agent-env-command/run"],
        [database, "VIBE64_AGENT_DATABASE_COMMAND", "/agent-database-command/run"],
        [session, "VIBE64_AGENT_SESSION_COMMAND", "/agent-session-command/run"]
      ]) {
        assert.equal(prepared.ok, true);
        assert.equal(prepared.env[`${prefix}_SOCKET`], prepared.hostSocketPath);
        assert.equal(sockets.has(prepared.hostSocketPath), false);
        sockets.add(prepared.hostSocketPath);
        assert.equal((await stat(prepared.hostSocketPath)).isSocket(), true);
        assert.ok(Buffer.byteLength(prepared.hostSocketPath) <= 103);
        const body = {
          args: ["status"],
          generationId: prepared.env[`${prefix}_GENERATION`],
          sessionId,
          token: prepared.env[`${prefix}_TOKEN`]
        };
        const response = await requestUnixJsonCommand({ body, path: route, socketPath: prepared.hostSocketPath });
        assert.equal(response.statusCode, 200);
        assert.equal(response.payload.ok, true);
        assert.equal(response.payload.sessionId, sessionId);
        const denied = await requestUnixJsonCommand({
          body: { ...body, sessionId: "another-session" }, path: route, socketPath: prepared.hostSocketPath
        });
        assert.equal(denied.payload.ok, false);
        assert.equal(await agentSessionCommandEnvironmentIsHealthy(prepared.env), true, prefix);
        assert.equal(await agentSessionCommandEnvironmentIsHealthy({
          ...prepared.env, [`${prefix}_GENERATION`]: "stale-generation"
        }), false, `${prefix} refuses a stale generation`);
      }
      assert.equal(sockets.has(preview.hostBrowserSocketPath), false);
      sockets.add(preview.hostBrowserSocketPath);
      const browser = http.createServer((_request, response) => response.end("browser control"));
      try {
        await new Promise((resolve, reject) => {
          browser.once("error", reject);
          browser.listen(preview.hostBrowserSocketPath, resolve);
        });
        const response = await requestUnixJsonCommand({ socketPath: preview.hostBrowserSocketPath });
        assert.equal(response.text, "browser control");
      } finally {
        await new Promise((resolve) => browser.close(resolve));
      }
    }
    assert.equal(sockets.size, 14);
  } finally {
    for (const socket of sockets) {
      await rm(socket, { force: true });
      // Each session's sockets are in a folder of their own below TMPDIR, never TMPDIR itself.
      if (path.dirname(socket) !== path.resolve(tmpdir())) await rmdir(path.dirname(socket)).catch(() => null);
    }
    await rm(root, { force: true, recursive: true });
  }
});

// Every session runs as the daemon, so a unit sees a session's controls only where its view binds them back: each
// session's sockets are in a folder of their own below the editor's TMPDIR (a managed host's workspace temporary
// folder, an empty folder of its own in every viewed unit), which a unit's view names (sessionExecutionView.js).
test("a session's control sockets share a folder of their own below TMPDIR, the server's alone, which its final close removes", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/v64-sockets-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { ...process.env, TMPDIR: root, VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "helpers") };
  const socketOf = (session, name) => unixCommandSocketPath(path.join("/helpers/codex-git-command", session, name), { env });
  const folder = path.dirname(socketOf("a", "git-command.sock"));
  assert.equal(path.dirname(folder), root);
  assert.equal(folder, unixCommandSocketFolder("/helpers/codex-git-command/a", { env }));
  assert.equal(path.dirname(socketOf("a", "session-command.sock")), folder);
  assert.notEqual(socketOf("a", "session-command.sock"), socketOf("a", "git-command.sock"));
  assert.notEqual(path.dirname(socketOf("b", "git-command.sock")), folder);
  const servers = createSessionCommandServers(FIXTURE_CONTROL);
  const commandService = { logger: silentLogger };
  t.after(() => servers.closeForSession("a"));
  for (const name of ["git-command.sock", "session-command.sock"]) {
    await servers.ensure({ commandService, sessionId: "a", socketPath: socketOf("a", name) });
  }
  const info = await lstat(folder);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.mode & 0o777, 0o700, "the daemon's alone");
  // A unit binds the folder, so it stays while its session lives: a control made again there is reached.
  await servers.closeForSession("a");
  assert.equal(existsSync(folder), true, "kept when its controls close");
  // A session's final close removes its helper folder and the folder of its sockets.
  const git = await prepareCodexGitCommand({ commandService: { ...commandService, async run() { return { ok: true }; } }, env, sessionId: "final", stateRoot: root });
  assert.equal(git.ok, true);
  assert.equal(existsSync(path.dirname(git.hostSocketPath)), true);
  await removeCodexGitCommandSession({ env, sessionId: "final", stateRoot: root });
  assert.deepEqual({ helpers: existsSync(git.hostWrapperDir), sockets: existsSync(path.dirname(git.hostSocketPath)) },
    { helpers: false, sockets: false });
});

// A session runs as the daemon and could make a session's socket folder first: as a link to a folder of its choosing,
// as a file, or open to every account of the shared group. The control starts in none of them and follows no link.
test("a control refuses a socket folder that is a link, not a folder, or open to others", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/v64-sockets-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { TMPDIR: root };
  const socketOf = (session) => unixCommandSocketPath(path.join("/helpers/codex-git-command", session, "git-command.sock"), { env });
  const servers = createSessionCommandServers(FIXTURE_CONTROL);
  const commandService = { logger: silentLogger };
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(elsewhere, path.dirname(socketOf("linked")));
  await writeFile(path.dirname(socketOf("file")), "");
  await mkdir(path.dirname(socketOf("open")), { mode: 0o700 });
  await chmod(path.dirname(socketOf("open")), 0o770);
  for (const session of ["linked", "file", "open"]) {
    t.after(() => servers.closeForSession(session));
    await assert.rejects(servers.ensure({ commandService, sessionId: session, socketPath: socketOf(session) }),
      { code: "vibe64_agent_control_folder_unsafe" }, session);
  }
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal((await stat(path.dirname(socketOf("open")))).mode & 0o777, 0o770, "left as it was");
});

// The longest TMPDIR a managed host gives the editor is its workspace's temporary folder, for a workspace whose own
// account's name is as long as Linux's useradd takes (32 characters). Any longer TMPDIR, such as the session temporary
// folder of a Vibe64 developed inside a session, is one whose own sessions' temporary folders the editor already
// refuses before it starts a session's controls (assertSessionTempRootFits): the longest it takes leaves room too.
test("a control socket's path fits below the longest managed TMPDIR and the longest TMPDIR that starts sessions' controls", (t) => {
  const workspace = "w".repeat(32 - DAEMON_USERNAME_PREFIX.length);
  const helpers = path.join(MANAGED_ROOT, "runtime", "session-helpers", workspace, "codex-git-command", "f".repeat(16));
  const previousTmpdir = process.env.TMPDIR;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  let longest = "";
  for (let length = 2; length < 107; length += 1) {
    process.env.TMPDIR = `/${"t".repeat(length - 1)}`;
    try {
      assertSessionTempRootFits();
      longest = process.env.TMPDIR;
    } catch (error) {
      assert.equal(error.code, "vibe64_session_temp_folder_too_long");
    }
  }
  assert.ok(longest.length > 40, `the longest TMPDIR that starts sessions' controls is ${longest.length} bytes`);
  for (const TMPDIR of [path.join(MANAGED_ROOT, workspace, "tmp"), longest]) {
    const socket = unixCommandSocketPath(path.join(helpers, "database-command.sock"), { env: { TMPDIR } });
    assert.equal(path.dirname(path.dirname(socket)), TMPDIR, "in its session's folder below TMPDIR");
    assert.ok(Buffer.byteLength(socket) <= (process.platform === "linux" ? 107 : 103), `${socket} (${Buffer.byteLength(socket)} bytes)`);
  }
});
