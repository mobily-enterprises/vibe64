import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { Vibe64ActionPolicyProvider } from "@local/vibe64-core/server/Vibe64ActionPolicyProvider";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { RealtimeProvider } from "@jskit-ai/realtime/server/RealtimeProvider";
import { io as connect } from "socket.io-client";
import { registerVibe64ActionContext } from "../../packages/vibe64-core/src/server/actionContext.js";
import { createSessionChangedPublisher } from "../../packages/vibe64-core/src/server/sessionRealtimeEvents.js";
import { eventually } from "./eventually.js";

const FULL = "vibe64.session.changed";
const SUMMARY = "vibe64.session.summary.changed";

function recordingEvents() {
  const published = [];
  return { published, events: { async publish(event) { published.push(event); return event; } } };
}

const turnIdle = {
  reason: "claude-stream-turn-idle",
  payload: {
    agentRun: { active: false, runId: "run-1", startedAt: "2026-10-29T00:00:00.000Z" },
    agentSession: { thread: { id: "thread-1" }, turn: { active: false, id: "turn-1", items: ["x".repeat(4000)] } },
    conversationStream: null
  },
  session: { sessionId: "s1", projectSlug: "alpha", revision: 7, status: "active" }
};

// Only the pages that show a session receive its changes in full; a page that
// lists its project's sessions needs no turn details or streamed text.
test("a session change reaches its viewers in full and its project's pages as a small summary", async () => {
  const { events, published } = recordingEvents();
  await createSessionChangedPublisher({ events })("s1", turnIdle);
  assert.deepEqual(published.map(({ type, realtime }) => [type, realtime.event, realtime.audience]), [
    ["entity.changed", FULL, { room: "vibe64:project:alpha:session:s1" }],
    ["entity.summary", SUMMARY, { room: "vibe64:project:alpha:sessions" }]
  ]);
  assert.deepEqual(published[0].realtime.payload.agentSession, turnIdle.payload.agentSession);
  assert.deepEqual(published[1].realtime.payload, {
    sessionId: "s1",
    revision: 7,
    status: "active",
    projectSlug: "alpha",
    clientRefresh: { includeList: false },
    reason: "claude-stream-turn-idle",
    agentSession: { turn: { active: false } },
    agentRun: { active: false }
  }, "the summary names the session, its state, the reads it invalidates and its turn activity only");
});

test("streamed work reaches only the session's viewers", async () => {
  const { events, published } = recordingEvents();
  const publish = createSessionChangedPublisher({ events });
  for (const reason of ["claude-stream-message", "codex-app-server-live-progress", "output-target-ready"]) {
    await publish("s1", { reason, session: { sessionId: "s1", projectSlug: "alpha" } });
  }
  assert.deepEqual(published.map(({ realtime }) => [realtime.event, realtime.audience.room]),
    Array(3).fill([FULL, "vibe64:project:alpha:session:s1"]));
});

// Viewers receive a conversation's live text and transcript through its
// conversation subscription, so a session change does not carry them again.
// 12 Dec 2026: each start, stop or end of a Codex command made every page read the session's detail, list and access
// again. Its new list of background items is in the change itself, as the turn's state that carries it is.
test("a change of Codex's background items reaches only the session's viewers and makes no page read again", async () => {
  const { events, published } = recordingEvents();
  await createSessionChangedPublisher({ events })("s1", {
    reason: "codex-background-items",
    payload: { agentSession: { turn: { active: true, backgroundTasks: 1, backgroundItems: [{ id: "c1" }] } } },
    session: { sessionId: "s1", projectSlug: "alpha", revision: 8 }
  });
  assert.deepEqual(published.map(({ realtime }) => [realtime.audience.room, realtime.payload.clientRefresh]), [
    ["vibe64:project:alpha:session:s1", { includeAccess: false, includeDetail: false, includeList: false }]
  ]);
});

test("a session change never carries the conversation's stream or transcript", async () => {
  const { events, published } = recordingEvents();
  await createSessionChangedPublisher({ events })("s1", {
    reason: "claude-stream-message",
    payload: {
      conversationLogPatch: { type: "upsert-turn", turn: { turnId: "t1", text: "x".repeat(4000) } },
      conversationStream: { revision: 3, messages: [{ text: "y".repeat(4000) }] }
    },
    session: { sessionId: "s1", projectSlug: "alpha", revision: 4 }
  });
  assert.deepEqual(published.map(({ realtime }) => realtime.payload), [{
    sessionId: "s1", revision: 4, projectSlug: "alpha",
    clientRefresh: { includeAccess: false, includeDetail: false, includeList: false }, conversationTurnChanged: "t1",
    reason: "claude-stream-message"
  }]);
});

// 11 Dec 2026: a row saved outside the engine's own output (a steered message's reply, a message to another project, a
// notice) reached no open chat until a reload. The change names the turn it wrote, never its text, so the chat reads it.
test("a session change that saved a chat row names that turn, and nothing else of it", async () => {
  const { events, published } = recordingEvents();
  const publish = createSessionChangedPublisher({ events });
  await publish("s1", { reason: "steer-reply-recorded", payload: {
    conversationId: "c1", conversationLogPatch: { type: "upsert-turn", turn: { turnId: "001632", text: "The name was taken." } }
  }, session: { sessionId: "s1", projectSlug: "alpha", revision: 5 } });
  await publish("s1", { reason: "project-message-changed", payload: { conversationLogPatch: { type: "other" } },
    session: { sessionId: "s1", projectSlug: "alpha", revision: 6 } });
  const [reply, other] = published.map(({ realtime }) => realtime.payload);
  assert.equal(reply.conversationTurnChanged, "001632");
  assert.equal(reply.conversationId, "c1");
  assert.equal(JSON.stringify(reply).includes("The name was taken."), false);
  assert.equal(Object.hasOwn(other, "conversationTurnChanged"), false);
});

test("a streamed delta is not a session change", async () => {
  const { events, published } = recordingEvents();
  const publish = createSessionChangedPublisher({ events });
  assert.equal(await publish("s1", { reason: "assistant-stream", payload: { conversationStream: { text: "Hel" } },
    session: { sessionId: "s1", projectSlug: "alpha" } }), null);
  assert.deepEqual(published, [], "its subscribers receive the delta natively; no page reads it as a change");
});

// Work that outlives its request, such as Preview cleanup or a browser test
// after a restart, publishes outside any project context. It names its
// session's project itself, so the session's viewers still receive it.
const viewersOf = (published) => published.filter(({ type }) => type === "entity.changed").map(({ realtime }) => realtime.audience);

test("a Preview change made outside any request reaches the session's viewers", async (t) => {
  const { events, published } = recordingEvents();
  const { createOutputTargetTerminalController } = await import("../../packages/vibe64-terminals/src/server/outputTargetTerminal.js");
  const sessionId = `preview-${crypto.randomUUID()}`;
  const store = { async mutateSession(_id, update) { return update(); }, async readMetadataValue() { return ""; }, async writeMetadataValue() {} };
  const controller = createOutputTargetTerminalController({ env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared: async () => ({ ok: true }),
    // Outside a request, the project service still knows the project it holds.
    project: { currentProjectSlug: () => "alpha", async createRuntime() { return { store }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    publishSessionChanged: createSessionChangedPublisher({ events }),
    stopPreviewBrowsers: () => ({ ok: true })
  });
  t.after(() => controller.close());
  assert.equal((await controller.stopTerminal(sessionId, "")).ok, true);
  // The stop publishes its change without waiting for it, so the test waits for the change to arrive.
  await eventually(() => viewersOf(published).length > 0, "the Preview stop was not published", { timeoutMs: 5_000 });
  assert.deepEqual(viewersOf(published), [{ room: `vibe64:project:alpha:session:${sessionId}` }]);
});

test("a browser test's change made outside any request reaches the session's viewers", async () => {
  const { events, published } = recordingEvents();
  const { createAgentPreviewCommandService } = await import("../../packages/vibe64-terminals/src/server/agentPreviewCommand.js");
  const service = createAgentPreviewCommandService({
    launchTarget: { previewTestRunAdmission: () => null },
    logger: silentLogger,
    project: {},
    publishSessionChanged: createSessionChangedPublisher({ events })
  });
  // The assistant's start registers its browser inside the session's project.
  service.registerBrowserWorker("s1", { socketPath: "/tmp/v64-browser.sock", token: "t1", project: { slug: "alpha" } });
  const result = await service.playwrightRun("s1", { browserSocketPath: "/tmp/v64-browser.sock" });
  assert.equal(result.code, "vibe64_managed_browser_runtime_invalid");
  assert.deepEqual(viewersOf(published), [{ room: "vibe64:project:alpha:session:s1" }]);
});

test("pages receive only the changes of the projects and sessions they watch", { timeout: 30_000 }, async (t) => {
  // Imported here so that the publisher tests above stand on their own.
  const [{ PROJECT_WATCH, PROJECT_WATCH_RELEASE }, { Vibe64RepositoryUpdatesFeature }] = await Promise.all([
    import("../../packages/vibe64-sessions/src/shared/projectWatch.js"),
    import("../../packages/vibe64-sessions/src/server/Vibe64SessionsFeature.js")
  ]);
  const probes = [];
  const httpServer = createServer((_request, response) => { response.statusCode = 404; response.end(); });
  let events;
  const runtime = createCapabilityRuntime({
    inputs: {
      // JSKIT's realtime provider reads where the app runs from runtime.env's APP_ENV and refuses to start without it
      // (appEnvironment, since realtime 0.2.122): the test process's own APP_ENV never reaches it.
      "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": { server: httpServer },
      "runtime.logger": { debug() {}, warn() {}, info() {}, error() {} },
      "vibe64.sessions": { async probeRepositoryUpdates(slug) { probes.push(slug); return { failed: false, inUse: false }; } }
    },
    providers: [EventProvider, ActionProvider, Vibe64ActionPolicyProvider, RealtimeProvider, Vibe64RepositoryUpdatesFeature, defineProvider({
      id: "test.action-context", requires: { actions: "runtime.actions", events: "runtime.events" },
      setup(values) {
        events = values.events;
        registerVibe64ActionContext(values.actions, {
          projectContext: { currentPracticeProjectScope: () => null, projectsRoot: "/fixture", readWorkspaceProject: async ({ slug }) => ({ project: { path: `/fixture/${slug}` } }) },
          resolveUser: async () => ({ uid: 1, role: "owner" }),
          authorizeProject() {}
        });
        return {};
      }
    })]
  });
  await runtime.start();
  t.after(() => runtime.shutdown());
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  // One person's three tabs: one shows session s1 of alpha, one alpha's other
  // work, and one a page outside alpha.
  const tabs = {};
  const received = {};
  for (const name of ["viewer", "list", "elsewhere"]) {
    const socket = connect(url, { transports: ["websocket"], reconnection: false });
    tabs[name] = socket;
    received[name] = [];
    t.after(() => socket.disconnect());
    socket.on(FULL, (payload) => received[name].push([FULL, payload]));
    socket.on(SUMMARY, (payload) => received[name].push([SUMMARY, payload]));
    await once(socket, "connect");
  }
  const watch = (name, input) => new Promise((resolve) => tabs[name].emit(PROJECT_WATCH, input, resolve));
  // A watch without an identity, which the server refuses at once: its answer reaches the tab after everything the
  // server sent that tab before, and after the server handled what the tab sent before it.
  const settled = (name) => new Promise((resolve) => tabs[name].emit(PROJECT_WATCH, {}, resolve));
  const allSettled = () => Promise.all(Object.keys(tabs).map(settled));
  assert.deepEqual(await watch("viewer", { watchId: "project", projectSlug: "alpha" }), { ok: true });
  assert.deepEqual(await watch("viewer", { watchId: "session", projectSlug: "alpha", sessionId: "s1" }), { ok: true });
  assert.deepEqual(await watch("list", { watchId: "project", projectSlug: "alpha" }), { ok: true });
  assert.deepEqual(await watch("elsewhere", { watchId: "project", projectSlug: "beta" }), { ok: true });
  await eventually(() => probes.length >= 2, "the project watches started no probes");
  assert.deepEqual(probes.sort(), ["alpha", "beta"], "a session watch starts no probe");

  const publish = createSessionChangedPublisher({ events });
  const reasons = () => Object.fromEntries(Object.entries(received).map(([name, list]) =>
    [name, list.map(([event, payload]) => `${event === FULL ? "full" : "summary"}:${payload.reason}`)]));
  await publish("s1", { reason: "codex-app-server-live-progress", session: { sessionId: "s1", projectSlug: "alpha" } });
  await publish("s1", turnIdle);
  await publish("s2", { reason: "session-renamed", session: { sessionId: "s2", projectSlug: "alpha", revision: 3 } });
  await eventually(() => received.viewer.length >= 4 && received.list.length >= 2, "the watching tabs missed changes");
  await allSettled();
  assert.deepEqual(reasons(), {
    viewer: ["full:codex-app-server-live-progress", "full:claude-stream-turn-idle", "summary:claude-stream-turn-idle", "summary:session-renamed"],
    list: ["summary:claude-stream-turn-idle", "summary:session-renamed"],
    elsewhere: []
  });

  tabs.viewer.emit(PROJECT_WATCH_RELEASE, { watchId: "session" });
  await settled("viewer");
  for (const list of Object.values(received)) list.length = 0;
  await publish("s1", { reason: "codex-app-server-live-progress", session: { sessionId: "s1", projectSlug: "alpha" } });
  await publish("s1", { reason: "session-renamed", session: { sessionId: "s1", projectSlug: "alpha", revision: 8 } });
  await eventually(() => received.viewer.length >= 1 && received.list.length >= 1, "the watching tabs missed the rename");
  await allSettled();
  assert.deepEqual(reasons(), {
    viewer: ["summary:session-renamed"],
    list: ["summary:session-renamed"],
    elsewhere: []
  }, "a released session watch receives only its project's summaries");
});
