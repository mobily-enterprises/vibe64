import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
  registerTerminalWebSocketRoute
} from "@local/vibe64-core/server/terminalWebSocketRoutes";
import {
  currentProjectScopeKey
} from "@local/vibe64-core/server/projectRequestContext";
import {
  createStudioProjectContext
} from "@local/vibe64-core/server/studioProjectContext";
import { registerRoutes } from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { createServiceSessionTerminals } from "../../packages/vibe64-terminals/src/server/serviceSessionTerminals.js";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { createClaudeConversationEnvironment } from "../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js";
import { recordSessionGitCommandActor } from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";
import { eventually } from "./eventually.js";

async function withProjectRequestContext(callback) {
  const projectsRoot = await mkdtemp(path.join(tmpdir(), "vibe64-ws-projects-"));
  const slug = "alpha_1";
  const projectContext = createStudioProjectContext({
    explicitProjectsRoot: projectsRoot,
    env: {},
    home: projectsRoot
  });
  await projectContext.createWorkspaceProjectRecord({ slug });
  try {
    return await callback({
      projectContext,
      slug
    });
  } finally {
    await rm(projectsRoot, {
      force: true,
      recursive: true
    });
  }
}

function testSocket() {
  const handlers = {};
  const sent = [];
  return {
    closed: null,
    handlers,
    readyState: 1,
    sent,
    close(code, reason) {
      this.closed = {
        code,
        reason
      };
    },
    on(event, handler) {
      handlers[event] = handler;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    }
  };
}

async function waitForSocketMessages(socket, count) {
  await eventually(() => socket.sent.length >= count, `${count} socket message(s)`);
}

test("terminal websocket routes register through JSKIT app ownership", async () => {
  const calls = [];
  let subscriptionFailure = null;
  const service = {};
  const fastify = {
    registered: null,
    get(path, options, handler) {
      this.registered = {
        handler,
        options,
        path
      };
    }
  };
  await withProjectRequestContext(async ({ projectContext, slug }) => {
    registerTerminalWebSocketRoute(fastify, {
      localhostCheckBypassed: true,
      projectContext,
      routePath: "/api/app/:slug/unit/sessions/:sessionId/terminal/:terminalSessionId/ws",
      service,
      serviceUnavailableMessage: "Unit terminal service is unavailable.",
      subscribe(resolvedService, { request, sessionId, subscriber, terminalSessionId }) {
        assert.equal(resolvedService, service);
        calls.push(["subscribe", sessionId, terminalSessionId, request.vibe64User?.email || "", currentProjectScopeKey()]);
        if (subscriptionFailure) {
          return subscriptionFailure;
        }
        subscriber({
          line: "ready",
          type: "terminal.output"
        });
        return {
          terminalSessionId,
          unsubscribe() {
            calls.push(["unsubscribe"]);
          }
        };
      },
      resize(resolvedService, { cols, request, rows, sessionId, terminalSessionId }) {
        assert.equal(resolvedService, service);
        calls.push(["resize", sessionId, terminalSessionId, cols, rows, request.vibe64User?.email || "", currentProjectScopeKey()]);
        return {
          ok: true
        };
      },
      write(resolvedService, { data, request, sessionId, terminalSessionId }) {
        assert.equal(resolvedService, service);
        calls.push(["write", sessionId, terminalSessionId, data, request.vibe64User?.email || "", currentProjectScopeKey()]);
        return {
          ok: true
        };
      }
    });

    assert.equal(fastify.registered.path, "/api/app/:slug/unit/sessions/:sessionId/terminal/:terminalSessionId/ws");
    assert.deepEqual(fastify.registered.options, {
      websocket: true
    });

    const socket = testSocket();
    fastify.registered.handler(socket, {
      headers: { host: "example.com", origin: "http://example.com" },
      ip: "10.0.0.8",
      params: {
        sessionId: "session-1",
        slug,
        terminalSessionId: "terminal-1"
      },
      vibe64User: {
        email: "owner@example.com"
      }
    });
    await waitForSocketMessages(socket, 2);

    assert.deepEqual(socket.sent, [
      {
        line: "ready",
        type: "terminal.output"
      },
      {
        session: {
          terminalSessionId: "terminal-1"
        },
        type: "snapshot"
      }
    ]);

    await socket.handlers.message(Buffer.from(JSON.stringify({
      data: "hello",
      type: "input"
    })));
    await socket.handlers.message(Buffer.from(JSON.stringify({
      cols: 120,
      rows: 40,
      type: "resize"
    })));
    socket.handlers.close();

    assert.deepEqual(calls, [
      ["subscribe", "session-1", "terminal-1", "owner@example.com", `project:${slug}`],
      ["write", "session-1", "terminal-1", "hello", "owner@example.com", `project:${slug}`],
      ["resize", "session-1", "terminal-1", 120, 40, "owner@example.com", `project:${slug}`],
      ["unsubscribe"]
    ]);

    subscriptionFailure = {
      code: "terminal_session_not_found",
      error: "Terminal session not found.",
      ok: false
    };
    const missing = testSocket();
    fastify.registered.handler(missing, {
      headers: { host: "example.com", origin: "http://example.com" },
      ip: "10.0.0.8",
      params: {
        sessionId: "session-1",
        slug,
        terminalSessionId: "terminal-missing"
      },
      vibe64User: {
        email: "owner@example.com"
      }
    });
    await waitForSocketMessages(missing, 1);
    assert.deepEqual(missing.sent, [
      {
        code: "terminal_session_not_found",
        error: "Terminal session not found.",
        type: "error"
      }
    ]);
    assert.equal(missing.closed.code, 1008);
  });
});

test("terminal websocket guard requires authenticated same-origin requests for signed-in terminals", async () => {
  const fastify = {
    registered: null,
    get(path, options, handler) {
      this.registered = {
        handler,
        options,
        path
      };
    }
  };
  const service = {};

  await withProjectRequestContext(async ({ projectContext, slug }) => {
    registerTerminalWebSocketRoute(fastify, {
      localhostCheckBypassed: false,
      projectContext,
      routePath: "/api/app/:slug/unit/sessions/:sessionId/terminal/:terminalSessionId/ws",
      service,
      serviceUnavailableMessage: "Unit terminal service is unavailable.",
      subscribe(_service, { terminalSessionId }) {
        return {
          terminalSessionId,
          unsubscribe() {}
        };
      },
      write() {
        return {
          ok: true
        };
      }
    });

    const rejected = testSocket();
    fastify.registered.handler(rejected, {
      headers: {
        host: "example.com",
        origin: "https://example.com"
      },
      ip: "10.0.0.8",
      params: {
        sessionId: "session-1",
        slug,
        terminalSessionId: "terminal-1"
      }
    });
    assert.equal(rejected.closed.code, 1008);

    const accepted = testSocket();
    fastify.registered.handler(accepted, {
      protocol: "https",
      headers: {
        host: "example.com",
        origin: "https://example.com"
      },
      ip: "10.0.0.8",
      params: {
        sessionId: "session-1",
        slug,
        terminalSessionId: "terminal-1"
      },
      vibe64User: {
        email: "owner@example.com"
      }
    });
    await waitForSocketMessages(accepted, 1);

    assert.equal(accepted.closed, null);
    assert.deepEqual(accepted.sent, [
      {
        session: {
          terminalSessionId: "terminal-1"
        },
        type: "snapshot"
      }
    ]);
    for (const origin of [undefined, "null", "https://attacker.example", "https://example.com:444"]) {
      const foreign = testSocket();
      fastify.registered.handler(foreign, {
        protocol: "https",
        headers: { host: "example.com", ...(origin === undefined ? {} : { origin }) },
        ip: "10.0.0.8", vibe64User: { email: "owner@example.com" }
      });
      assert.equal(foreign.closed.code, 1008, String(origin));
      assert.equal(foreign.handlers.message, undefined, "rejected sockets cannot write terminal input");
      assert.equal(foreign.sent.length, 1);
    }
  });
});

test("terminal websocket preserves rapid input order across delayed writes and a failed write", async () => {
  let handler;
  let releaseFirst;
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const blocked = new Promise(resolve => { releaseFirst = resolve; });
  const received = [];
  const written = [];
  const service = {};
  registerTerminalWebSocketRoute({
    get(_path, _options, routeHandler) { handler = routeHandler; }
  }, {
    localhostCheckBypassed: false,
    projectScoped: false,
    routePath: "/terminal/ws",
    service,
    subscribe() { return { unsubscribe() {} }; },
    async write(resolvedService, { data, sessionId, terminalSessionId, request }) {
      assert.equal(resolvedService, service);
      assert.equal(sessionId, "session-1");
      assert.equal(terminalSessionId, "terminal-1");
      assert.equal(request.vibe64User.email, "owner@example.com");
      received.push(data);
      if (data === "K") {
        firstStarted();
        await blocked;
      }
      if (data === "!") throw new Error("Input rejected.");
      written.push(data);
      return { ok: true };
    }
  });
  const socket = testSocket();
  handler(socket, {
    protocol: "https",
    headers: { host: "example.com", origin: "https://example.com" },
    ip: "10.0.0.8",
    params: { sessionId: "session-1", terminalSessionId: "terminal-1" },
    vibe64User: { email: "owner@example.com" }
  });
  await waitForSocketMessages(socket, 1);
  const input = data => socket.handlers.message(Buffer.from(JSON.stringify({ type: "input", data })));
  const first = input("K");
  await started;
  const rest = [input("O"), input("."), input("\r")];
  try {
    await delay(0);
    assert.deepEqual(received, ["K"], "later keystrokes must wait for the first write");
  } finally {
    releaseFirst();
    await Promise.all([first, ...rest]);
  }
  assert.equal(written.join(""), "KO.\r", "Enter must not overtake pending input");
  await Promise.all([input("!"), input("next")]);
  assert.deepEqual(written, ["K", "O", ".", "\r", "next"]);
  assert.deepEqual(socket.sent.at(-1), { error: "Input rejected.", type: "error" });
  socket.handlers.close();
});

test("terminal websocket close during original project authority read never attaches an observer", async () => {
  await withProjectRequestContext(async ({ projectContext, slug }) => {
    let enter;
    let release;
    const entered = new Promise(resolve => { enter = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let releasedRead;
    const delayedProject = Object.create(projectContext);
    Object.defineProperty(delayedProject, "readWorkspaceProject", { value: async (...args) => {
      enter(); await blocked;
      releasedRead = projectContext.readWorkspaceProject(...args);
      return releasedRead;
    } });
    let handler;
    let subscriptions = 0;
    let writes = 0;
    registerTerminalWebSocketRoute({ get(_path, _options, callback) { handler = callback; } }, {
      localhostCheckBypassed: false, projectContext: delayedProject, routePath: "/terminal/ws", service: {},
      subscribe() { subscriptions += 1; return { unsubscribe() {} }; }, write() { writes += 1; }
    });
    const socket = testSocket();
    handler(socket, { protocol: "https", headers: { host: "example.com", origin: "https://example.com" },
      ip: "10.0.0.8", params: { slug, sessionId: "session-1", terminalSessionId: "terminal-1" },
      vibe64User: { email: "owner@example.com" } });
    await entered;
    const queued = socket.handlers.message?.(Buffer.from(JSON.stringify({ type: "input", data: "early" })));
    socket.handlers.close(); release();
    await blocked;
    await releasedRead;
    await queued;
    // The route goes from the read's answer to attaching its observer in promise turns only; one turn of the event loop
    // drains them, so a route that ignored the close would have attached by now.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(subscriptions, 0);
    assert.equal(writes, 0, "input queued before a close is never written");
    assert.deepEqual(socket.sent, []);
  });
});

// The browser sends its first size and any queued input as soon as the socket opens, while the route may still be
// reading the project's record. A socket emits each frame once, to the listeners it has then, so the route listens from
// its first turn and holds the frames until it knows the project, in the order they came.
test("terminal websocket keeps resize and input sent while the project authority is still being read", async () => {
  await withProjectRequestContext(async ({ projectContext, slug }) => {
    let enter;
    let release;
    const entered = new Promise(resolve => { enter = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    const delayedProject = Object.create(projectContext);
    Object.defineProperty(delayedProject, "readWorkspaceProject", { value: async (...args) => {
      enter(); await blocked;
      return projectContext.readWorkspaceProject(...args);
    } });
    let handler;
    const calls = [];
    registerTerminalWebSocketRoute({ get(_path, _options, callback) { handler = callback; } }, {
      localhostCheckBypassed: false, projectContext: delayedProject, routePath: "/terminal/ws", service: {},
      subscribe() { return { unsubscribe() {} }; },
      async resize(_service, { cols, rows }) {
        calls.push(["resize", cols, rows, currentProjectScopeKey()]);
        return { ok: true };
      },
      async write(_service, { data }) {
        calls.push(["input", data, currentProjectScopeKey()]);
        return { ok: true };
      }
    });
    const socket = testSocket();
    handler(socket, { protocol: "https", headers: { host: "example.com", origin: "https://example.com" },
      ip: "10.0.0.8", params: { slug, sessionId: "session-1", terminalSessionId: "terminal-1" },
      vibe64User: { email: "owner@example.com" } });
    await entered;
    // As a socket does, a frame with no listener is dropped.
    const frame = message => socket.handlers.message?.(Buffer.from(JSON.stringify(message)));
    const queued = [frame({ type: "resize", cols: 120, rows: 40 }), frame({ type: "input", data: "ls\r" })];
    assert.deepEqual(calls, [], "nothing runs before the project is known");
    release();
    await Promise.all(queued);
    assert.equal(calls.length, 2, "both early frames reach the terminal");
    assert.deepEqual(calls, [["resize", 120, 40, `project:${slug}`], ["input", "ls\r", `project:${slug}`]],
      "in the order they came, each inside the project's request context");
    socket.handlers.close();
  });
});

test("terminal websocket releases a late observer exactly once without snapshot or queued input", async () => {
  let handler;
  let enter;
  let release;
  let subscriber;
  let isClosed;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let releases = 0;
  let writes = 0;
  registerTerminalWebSocketRoute({ get(_path, _options, callback) { handler = callback; } }, {
    localhostCheckBypassed: false, projectScoped: false, routePath: "/terminal/ws", service: {},
    async subscribe(_service, context) {
      subscriber = context.subscriber; isClosed = context.isClosed; enter(); await blocked;
      return { terminalSessionId: "terminal-1", unsubscribe() { releases += 1; } };
    }, write() { writes += 1; }
  });
  const socket = testSocket();
  handler(socket, { protocol: "https", headers: { host: "example.com", origin: "https://example.com" },
    ip: "10.0.0.8", params: { sessionId: "session-1", terminalSessionId: "terminal-1" },
    vibe64User: { email: "owner@example.com" } });
  await entered;
  assert.equal(isClosed(), false);
  socket.handlers.close(); socket.handlers.error();
  assert.equal(isClosed(), true);
  await socket.handlers.message(Buffer.from(JSON.stringify({ type: "input", data: "late" })));
  subscriber({ type: "terminal.output", line: "late" }); release();
  await eventually(() => releases > 0, "the late observer is released");
  assert.equal(releases, 1);
  assert.equal(writes, 0);
  assert.deepEqual(socket.sent, []);
});

test("global Codex terminal stream and resize refuse a member without Codex access", async () => {
  const owner = { email: "owner@example.com", role: "owner" };
  const member = { email: "member@example.com", role: "member" };
  const codexCalls = [];
  const terminals = createServiceSessionTerminals({
    codex: { terminals: {
      subscribeGlobalTerminal(terminalSessionId) {
        codexCalls.push(["subscribe", terminalSessionId]);
        return { terminalSessionId, unsubscribe() {} };
      },
      resizeGlobalTerminal(terminalSessionId, size) {
        codexCalls.push(["resize", terminalSessionId, size.cols, size.rows]);
        return { ok: true };
      }
    } },
    sessionAgent: {
      async requireAssistantAccessForEngine(engineId, options) {
        assert.equal(engineId, "codex");
        if (options.vibe64User?.role !== "owner") {
          throw Object.assign(new Error("Only the workspace owner can use this personal AI connection."), {
            code: "vibe64_assistant_owner_required"
          });
        }
      }
    }
  });
  const app = testRouteApp();
  await withProjectRequestContext(async ({ projectContext, slug }) => {
    registerRoutes(app.http, { fastify: app.fastify, localhostCheckBypassed: false, projectContext, terminals });
    const route = app.registeredRoutes.find(({ path: routePath }) => routePath.endsWith("/codex-terminal/:terminalSessionId/ws"));
    const request = (vibe64User) => ({
      protocol: "https",
      headers: { host: "example.com", origin: "https://example.com" },
      ip: "10.0.0.8",
      params: { slug, terminalSessionId: "terminal-1" },
      vibe64User
    });

    const refused = testSocket();
    route.handler(refused, request(member));
    await waitForSocketMessages(refused, 1);
    assert.equal(refused.closed?.code, 1008);
    assert.equal(refused.sent[0].code, "vibe64_assistant_owner_required");
    assert.deepEqual(codexCalls, [], "a member never sees the terminal's snapshot or output");

    const watched = testSocket();
    route.handler(watched, request(owner));
    await waitForSocketMessages(watched, 1);
    assert.equal(watched.closed, null);
    assert.deepEqual(watched.sent, [{ session: { terminalSessionId: "terminal-1" }, type: "snapshot" }]);
    await watched.handlers.message(Buffer.from(JSON.stringify({ cols: 120, rows: 40, type: "resize" })));
    watched.handlers.close();
    assert.deepEqual(codexCalls, [["subscribe", "terminal-1"], ["resize", "terminal-1", 120, 40]]);
  });

  await assert.rejects(
    terminals.resizeGlobalCodexTerminal("terminal-1", { cols: 80, rows: 24 }, { vibe64User: member }),
    { code: "vibe64_assistant_owner_required" }
  );
  assert.equal(codexCalls.length, 2, "a member cannot resize the owner's terminal");
});

// Reading the global Codex terminal gives its whole output, as watching does, and closing it ends it: both need the
// Codex access that opening, watching, writing and resizing it need.
test("reading and closing the global Codex terminal refuse a member without Codex access", async () => {
  const owner = { email: "owner@example.com", role: "owner" };
  const member = { email: "member@example.com", role: "member" };
  const codexCalls = [];
  const terminals = createServiceSessionTerminals({
    codex: { terminals: {
      readGlobalTerminal(terminalSessionId) {
        codexCalls.push(["read", terminalSessionId]);
        return { ok: true, output: "owner's output" };
      },
      closeGlobalTerminal(terminalSessionId) {
        codexCalls.push(["close", terminalSessionId]);
        return { ok: true };
      }
    } },
    sessionAgent: {
      async requireAssistantAccessForEngine(engineId, options) {
        assert.equal(engineId, "codex");
        if (options.vibe64User?.role !== "owner") {
          throw Object.assign(new Error("Only the workspace owner can use this personal AI connection."), {
            code: "vibe64_assistant_owner_required"
          });
        }
      }
    }
  });
  for (const operation of ["readGlobalCodexTerminal", "closeGlobalCodexTerminal"]) {
    await assert.rejects(async () => terminals[operation]("terminal-1", { vibe64User: member }), { code: "vibe64_assistant_owner_required" },
      operation);
    await assert.rejects(async () => terminals[operation]("terminal-1"), { code: "vibe64_assistant_owner_required" }, operation);
  }
  assert.deepEqual(codexCalls, [], "a member never reads or closes the owner's terminal");
  assert.deepEqual(await terminals.readGlobalCodexTerminal("terminal-1", { vibe64User: owner }), { ok: true, output: "owner's output" });
  assert.deepEqual(await terminals.closeGlobalCodexTerminal("terminal-1", { vibe64User: owner }), { ok: true });
  assert.deepEqual(codexCalls, [["read", "terminal-1"], ["close", "terminal-1"]]);
});

// Any project member could type into another person's AI terminal over its WebSocket, and raw keystrokes there never
// moved the session's Git actor, so a member's typed `git push` ran with whoever last spoke to the session.
test("AI terminal WebSocket input: only the opener or the owner types, and Enter makes the typist the session's Git actor", async () => {
  const owner = { email: "owner@example.com", role: "owner", username: "owner" };
  const member = { email: "member@example.com", role: "member", username: "member" };
  const other = { email: "other@example.com", role: "member", username: "other" };
  const source = "/work/sessions/active/session-1/source";
  const session = { sessionId: "session-1", metadata: {
    source_remote_url: "https://github.com/example/project.git",
    session_git_command_actor_scope: "user",
    session_git_command_actor_session_id: "session-1",
    session_git_command_actor_source_root: source,
    session_git_command_actor_user_key: "kim"
  } };
  const runtime = { store: {
    async mutateSession(_sessionId, operation) { return operation(); },
    async readMetadataValue(_sessionId, name) { return session.metadata[name] ?? ""; },
    async writeMetadataValue(_sessionId, name, value) { session.metadata[name] = value; }
  } };
  // The same write records the typist as the speaker whose commit identity the session's commits name.
  const speaker = () => JSON.parse(session.metadata.session_git_commit_identity || "null")?.personKey;
  // Claude's own terminal input, which records the Git actor when its input asks to (claudeConversationEnvironment.js).
  const claudeTerminal = createClaudeConversationEnvironment({ env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" } })
    .createTerminalAccess({
      acquire: async (context) => ({ id: "claude-conversation", context: { ...context, runtime, session, workdir: source } })
    }, recordSessionGitCommandActor);
  const typed = [];
  const sessionAgent = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "claude",
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "team-key" }),
    providers: [{ id: "claude", transportId: "claude_test",
      async startTerminal(context) { return { ok: true, id: `terminal-${context.vibe64User.username}` }; },
      subscribeTerminal() { return { ok: true, unsubscribe() {} }; },
      async writeTerminal(context, input) {
        await claudeTerminal.writeTerminal(context, input);
        typed.push([context.vibe64User.username, input.data]);
        return { ok: true };
      }
    }]
  });
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "claude", agentId: "claude",
    modelProviderId: "deepseek", modelId: "model-1", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  await sessionAgent.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: owner });
  await sessionAgent.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: member });
  const terminals = createServiceSessionTerminals({ sessionAgent });
  const app = testRouteApp();
  await withProjectRequestContext(async ({ projectContext, slug }) => {
    registerRoutes(app.http, { fastify: app.fastify, localhostCheckBypassed: false, projectContext, terminals });
    const route = app.registeredRoutes.find(({ path: routePath }) =>
      routePath.endsWith("/sessions/:sessionId/agent-terminal/:terminalSessionId/ws"));
    const open = (terminalSessionId, vibe64User) => {
      const socket = testSocket();
      route.handler(socket, {
        protocol: "https",
        headers: { host: "example.com", origin: "https://example.com" },
        ip: "10.0.0.8",
        params: { slug, sessionId: "session-1", terminalSessionId },
        vibe64User
      });
      return {
        socket,
        type: (data) => socket.handlers.message(Buffer.from(JSON.stringify({ type: "input", data })))
      };
    };
    const refusals = (socket) => socket.sent.filter(({ type, error }) => type === "error" && /opened this AI terminal/u.test(error));

    // A member watches the owner's terminal, but cannot type into it; nor can a third person into the member's.
    const watching = open("terminal-owner", member);
    await watching.type("git push\r");
    const intruding = open("terminal-member", other);
    await intruding.type("x");
    assert.equal(refusals(watching.socket).length, 1);
    assert.equal(refusals(intruding.socket).length, 1);
    assert.equal(watching.socket.closed, null, "watching stays open");
    assert.deepEqual(typed, []);
    assert.equal(session.metadata.session_git_command_actor_user_key, "kim");

    // The opener types: a keystroke that is not Enter instructs nothing yet; Enter makes them the Git actor.
    const opener = open("terminal-member", member);
    await opener.type("git pu");
    assert.equal(session.metadata.session_git_command_actor_user_key, "kim");
    await opener.type("sh\r");
    assert.equal(session.metadata.session_git_command_actor_user_key, "member");
    assert.equal(session.metadata.session_git_command_actor_reason, "claude-terminal-input");
    assert.equal(speaker(), "member");

    // The workspace owner may type into the member's terminal, and becomes the actor in turn.
    const ownerTyping = open("terminal-member", owner);
    await ownerTyping.type("\r");
    assert.equal(session.metadata.session_git_command_actor_user_key, "owner");
    assert.equal(speaker(), "owner");
    assert.deepEqual(typed, [["member", "git pu"], ["member", "sh\r"], ["owner", "\r"]]);
    assert.deepEqual([...opener.socket.sent, ...ownerTyping.socket.sent].filter(({ type }) => type === "error"), []);
    for (const socket of [watching.socket, intruding.socket, opener.socket, ownerTyping.socket]) socket.handlers.close();
  });
});
