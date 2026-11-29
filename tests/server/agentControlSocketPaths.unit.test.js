import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareCodexGitCommand } from "../../packages/vibe64-terminals/src/server/codexGitCommand.js";
import { prepareAgentPreviewCommand } from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import { prepareAgentEnvCommand } from "../../packages/vibe64-terminals/src/server/agentEnvCommand.js";
import { prepareAgentDatabaseCommand } from "../../packages/vibe64-terminals/src/server/agentDatabaseCommand.js";
import { prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { agentSessionCommandEnvironmentIsHealthy } from "../../packages/vibe64-terminals/src/server/agentCommandEnvironment.js";
import { createSessionCommandServers, requestUnixJsonCommand, unixCommandSocketPath } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// A session control with no routes of its own: only its health probe answers.
const FIXTURE_CONTROL = Object.freeze({
  routePrefix: "/fixture-command",
  label: "fixture",
  maxBytes: 4096,
  invalidJsonError: { code: "fixture_invalid_json", message: "Fixture input must be valid JSON." },
  tooLargeError: { code: "fixture_input_too_large", message: "Fixture input is too large." },
  notFound: { ok: false, code: "fixture_route_not_found" },
  rejection: { statusCode: 409, payload: { ok: false, code: "vibe64_agent_control_unavailable" } },
  requestFailure: { fallbackCode: "fixture_request_failed", fallbackMessage: "Fixture request failed." },
  directoryMode: 0o700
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
    assert.equal(sockets.size, 12);
  } finally {
    for (const socket of sockets) await rm(socket, { force: true });
    await rm(root, { force: true, recursive: true });
  }
});

test("control socket paths reject oversized temporary roots by bytes with an actionable error", () => {
  const identity = "workspace/session/control";
  const maxBytes = process.platform === "darwin" ? 103 : 107;
  const overhead = Buffer.byteLength(unixCommandSocketPath(identity, { env: { TMPDIR: "/" } }));
  const root = `/${"a".repeat(maxBytes - overhead - 1)}`;
  assert.equal(Buffer.byteLength(unixCommandSocketPath(identity, { env: { TMPDIR: root } })), maxBytes);
  for (const oversized of [`${root}x`, `/${"é".repeat(60)}`]) {
    assert.throws(() => unixCommandSocketPath(identity, { env: { TMPDIR: oversized } }), (error) => {
      assert.equal(error.code, "vibe64_agent_control_path_too_long");
      assert.match(error.message, /shorten TMPDIR, then retry/u);
      return true;
    });
  }
});
