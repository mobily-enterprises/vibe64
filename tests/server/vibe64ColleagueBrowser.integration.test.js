import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before, mock } from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createColleagueService } from "../../packages/vibe64-colleague/src/server/service.js";
import { nameColleague } from "../../packages/vibe64-colleague/src/server/colleagueName.js";
import { createColleagueActions } from "../../packages/vibe64-colleague/src/server/colleagueActions.js";
import { createColleagueUsageKnowledge } from "../../packages/vibe64-colleague/src/server/usageKnowledge.js";
import { NO_HOST_PANES } from "../../packages/vibe64-colleague/src/shared/navigationPanes.js";
import { io } from "socket.io-client";
import { createServer } from "../../server.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// Node exercises the installed API owner without loading unrelated Vue SFCs
// from the browser entry. Package resolution still selects its actual archive.
const { createAssistantApi } = await import(new URL("./lib/assistantApi.js",
  import.meta.resolve("@jskit-ai/assistant-core/client")));

const subscribeEvent = "assistant.conversation.subscribe";
const unsubscribeEvent = "assistant.conversation.unsubscribe";
const conversationEvent = "assistant.conversation.event";

// Each step waits for its answer, its event or its connection, and the test's
// own limit bounds them all. Each Colleague read checks the AI accounts'
// sign-in, which runs the AI CLIs' status commands: this file's own stand-ins
// (before), never the CLIs installed on the host or the machine account's
// sign-in, which once made a read take 0.4 s to more than 5 s.
const command = (socket, event, input) => socket.emitWithAck(event, input);

async function connect(socket) {
  await new Promise((resolve, reject) => {
    const connected = () => finish();
    function finish(error) {
      socket.off("connect", connected);
      socket.off("connect_error", finish);
      if (error) reject(error);
      else resolve();
    }
    socket.once("connect", connected);
    socket.once("connect_error", finish);
    socket.connect();
  });
}

// Complements the original real-binding client and direct service assertions.
// Actual installed package discovery must supply the sole AssistantFeature;
// no provider registration, action, conversation or transport is substituted.
// The server starts with the file, so the test's 30 s limit covers only the test's own work: on a busy machine,
// loading the server's modules from a cold disk cache could use it up alone.
const previousEnv = Object.fromEntries(["HOME", "PATH", "VIBE64_CLAUDE_COMMAND", "VIBE64_RUNTIME_NAMESPACE"]
  .map(name => [name, process.env[name]]));
const httpFetch = globalThis.fetch.bind(globalThis);
const sockets = [];
let temporaryRoot;
let systemRoot;
let cliRuns;
let inference;
let app;
let origin;

before(async () => {
  temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-colleague-browser-"));
  systemRoot = path.join(temporaryRoot, "state");
  process.env.VIBE64_RUNTIME_NAMESPACE = `colleague-browser-${process.pid}`;
  // The AI CLIs a sign-in check runs are this file's stand-ins, first on PATH, which log the home they ran in and
  // answer "not signed in"; that home is this file's own, not the run's shared one.
  const cliRoot = path.join(temporaryRoot, "ai-clis");
  cliRuns = path.join(temporaryRoot, "ai-cli-runs.log");
  await mkdir(cliRoot);
  await mkdir(path.join(temporaryRoot, "home"));
  process.env.HOME = path.join(temporaryRoot, "home");
  for (const tool of ["claude", "codex", "opencode"]) {
    await writeFile(path.join(cliRoot, tool),
      `#!/bin/sh\nprintf '%s\\t%s\\n' ${tool} "$HOME" >> '${cliRuns}'\necho "Not logged in" >&2\nexit 1\n`, { mode: 0o755 });
  }
  process.env.PATH = [cliRoot, previousEnv.PATH].filter(Boolean).join(path.delimiter);
  delete process.env.VIBE64_CLAUDE_COMMAND;
  inference = mock.method(globalThis, "fetch", () => {
    throw new Error("Reading and stopping an unconfigured Colleague must not invoke account or model requests.");
  });
  app = await createServer({
    managedSourceRoot: path.join(temporaryRoot, "managed"),
    projectsRoot: path.join(temporaryRoot, "projects"),
    systemRoot
  });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  for (const socket of sockets) socket.disconnect();
  try {
    try { await app?.vibe64CapabilityRuntime?.shutdown(); }
    finally { await app?.close(); }
  } finally {
    inference?.mock.restore();
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    assert.equal(inference?.mock.callCount() ?? 0, 0);
  }
});

test("the installed Public Colleague shares its canonical HTTP and private realtime boundary before AI setup", { timeout: 30000 }, async t => {
  async function request(url, options = {}) {
    const response = await httpFetch(`${origin}${url}`, {
      method: options.method || "GET", signal: options.signal || t.signal,
      headers: { ...options.headers, Origin: origin,
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.message || value.error || `HTTP ${response.status}`), {
      statusCode: response.status, code: value.code
    });
    return value;
  }
  const api = createAssistantApi({ request,
    resolveBasePath: () => "/api/assistant/app", resolveSurfaceId: () => "app" });
  function socketFor(header = origin) {
    const socket = io(origin, { autoConnect: false, forceNew: true, reconnection: false,
      transports: ["websocket"], extraHeaders: { Origin: header } });
    sockets.push(socket);
    return socket;
  }

  const product = await request("/api/vibe64/colleague?clientId=browser-integration");
  assert.equal(product.ok, true);
  assert.match(product.conversationId, /^colleague_[\w-]+$/u);
  assert.equal(product.assistantSelection, null);
  const id = product.conversationId;
  const initial = await api.readConversation(id);
  assert.equal(initial.id, id);
  assert.equal(initial.status, "ready");
  assert.deepEqual(initial.conversationLog, []);
  assert.equal(initial.configuration, undefined);
  assert.equal(initial.capabilities.goals, false);
  await assert.rejects(api.readConversation("colleague_another_private_scope"), { statusCode: 403 });

  const socket = socketFor();
  await connect(socket);
  const subscription = { subscriptionId: "colleague-view", conversationId: id,
    targetSurfaceId: "app", hostSurfaceId: "app" };
  const first = await command(socket, subscribeEvent, subscription);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.state.id, id);
  assert.deepEqual(first.state.conversationLog, []);
  const unknown = await command(socket, subscribeEvent, { ...subscription,
    subscriptionId: "unknown-view", conversationId: "colleague_another_private_scope" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 403);

  const foreign = socketFor("https://foreign.example");
  await connect(foreign);
  const foreignEvents = [];
  foreign.on(conversationEvent, event => foreignEvents.push(event));
  const denied = await command(foreign, subscribeEvent, { ...subscription,
    actor: { id: "1" }, request: { headers: { origin } }, requestPolicy: "authenticated",
    actionId: "assistant.conversation.subscribe", room: "clients" });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403, JSON.stringify(denied));

  const changed = once(socket, conversationEvent, { signal: t.signal });
  const stopped = await api.cancelConversation(id);
  assert.equal(stopped.ok, true);
  const [event] = await changed;
  assert.equal(event.conversationId, id);
  assert.equal(event.entityId, id);
  assert.equal(event.subscriptionId, subscription.subscriptionId);
  assert.equal(event.streamEpoch, first.streamEpoch);
  assert.equal(event.source, "assistant");
  assert.equal(event.entity, "conversation");
  assert.deepEqual(event.event, { type: "application", interimReply: null });
  assert.equal(Object.hasOwn(event, "actorId"), false, "Local history must not acquire a fabricated signed-in actor");
  assert.equal(Object.hasOwn(event, "scope"), false);
  assert.equal(Object.hasOwn(event, "navigation"), false, "Product navigation is read by its initiating browser");
  assert.equal((await request("/api/vibe64/colleague?clientId=browser-integration")).status, "interrupted");

  assert.deepEqual(await command(socket, unsubscribeEvent, { subscriptionId: subscription.subscriptionId }), { ok: true });
  socket.disconnect();
  await connect(socket);
  const reconnected = await command(socket, subscribeEvent, subscription);
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
  assert.equal(reconnected.state.id, id);
  assert.notEqual(reconnected.streamEpoch, first.streamEpoch);
  assert.deepEqual(reconnected.state.conversationLog, []);
  const nextChange = once(socket, conversationEvent, { signal: t.signal });
  await api.cancelConversation(id);
  const [nextEvent] = await nextChange;
  assert.equal(nextEvent.streamEpoch, reconnected.streamEpoch);
  assert.equal(nextEvent.event.type, "application");
  assert.equal(foreignEvents.length, 0, "A rejected foreign subscriber must not receive the local conversation's events");

  const localKey = Buffer.from("local").toString("base64url");
  // The transcript is in the editor's private state, which no session, agent or Preview reads.
  assert.deepEqual(await readdir(path.join(systemRoot, "editor-private", "colleague")), [localKey]);
  const saved = JSON.parse(await readFile(path.join(systemRoot, "editor-private", "colleague", localKey, "conversation.json"), "utf8"));
  assert.equal(saved.scopeId, id);
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.runtimeId, localKey);
  assert.deepEqual(saved.previousConversations, []);
  assert.equal(saved.assistantSelection, null);
  assert.equal(saved.conversationMetadata?.runtime, undefined, "Browser opening must not initialize an AI runtime");
  assert.deepEqual(saved.conversationLog, []);
  assert.deepEqual((await api.readConversation(id)).conversationLog, []);

  // Every sign-in check ran a stand-in CLI in this test's own home, never the machine account's.
  const runs = (await readFile(cliRuns, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => line.split("\t"));
  assert.ok(runs.length > 0, "a Colleague read checks the AI sign-ins with the stand-in CLIs");
  for (const [tool, home] of runs) {
    assert.ok(home.startsWith(`${temporaryRoot}${path.sep}`), `${tool} checked its sign-in in ${home}, outside the test's own folder`);
  }
});

// Keep the installed standalone integration above intact. This cookie-authorized
// facade case uses an actual Fastify request without invoking any AI account.
test("Colleague browser facade retains Fastify cookie headers and revalidates logout", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "colleague-cookie-browser-"));
  const app = Fastify();
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const user = { username: "cookie-owner", uid: 42, role: "owner" };
  const cookie = "fixture-session=owner-session";
  let signedIn = true;
  let browser;
  let id;
  registerVibe64ActionContext(actions, {
    resolveUser: async ({ request }) => signedIn && request?.headers?.cookie === cookie ? user : null,
    authorizeProject() { assert.fail("Colleague reading must not authorize a project."); }
  });
  const service = createColleagueService({ actions, accounts: { async initializeModelRouting() {} }, terminals: {}, resolveName: nameColleague, systemRoot: root,
    logger: silentLogger });
  t.after(async () => {
    try { await app.close(); }
    finally { try { await service.close(); } finally { await rm(root, { recursive: true, force: true }); } }
  });
  actions.register({ contributorId: "cookie-colleague", domain: "colleague",
    actions: createColleagueActions({ colleague: service, usage: createColleagueUsageKnowledge(), navigationPanes: NO_HOST_PANES }).map(definition => ({ channels: ["api", "internal"], surfaces: ["app"], ...definition })) });
  app.get("/conversation", async request => {
    assert.equal(Object.hasOwn(request, "headers"), false, "Exercise Fastify's inherited header getter");
    request.vibe64User = user;
    const context = { channel: "api", surface: "app", requestMeta: { request } };
    const product = await actions.execute({ actionId: "vibe64.colleague.state.read", input: {}, context });
    id = product.conversationId;
    browser = await service.browserConversations.open({ id, context });
    return browser.read();
  });
  const response = await app.inject({ method: "GET", url: "/conversation", headers: { cookie } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().id, id);
  assert.equal(response.json().status, "ready");
  assert.deepEqual(response.json().conversationLog, []);
  assert.equal((await browser.read()).id, id);
  signedIn = false;
  await assert.rejects(browser.read(), { statusCode: 401 });
  await assert.rejects(browser.cancel(), { statusCode: 401 });
  const denied = await app.inject({ method: "GET", url: "/conversation", headers: { cookie } });
  assert.equal(denied.statusCode, 401, denied.body);
});
