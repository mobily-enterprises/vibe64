// On 24 Nov 2026, about 55 minutes after a hosted workspace's server restarted, a message sent in a session that
// was preparing its workspace again ("Keep connected JSKIT AI in effect (npm)") showed "Request failed with status
// 504." with Retry and Cancel: the send waited inside its HTTP request for the whole preparation
// (sessionMessages.js, setupRunner.wait), the edge in front of the workspace ends a request after a minute, and the
// message was delivered about 90 s after it was sent, once the preparation ended. A send now answers at once with
// the message held while it waits, its delivery runs on, a second send of the same message joins that delivery, and
// the message's delivery check says what it waits for and, once it ends, how it ended.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy, personTyped, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { registerRoutes } from "../../packages/vibe64-sessions/src/server/registerRoutes.js";
import { mainConversationId } from "../../packages/vibe64-sessions/src/shared/conversationIdentity.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";
import { findRegisteredRoute, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV, withUploadedAgentAttachment } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";

const owner = { username: "owner", role: "owner" };
const SESSION_ID = "session-1";
// Far below the edge's minute, and long enough for any answer that comes at once.
const ANSWER_WAIT_MS = 5_000;

function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function eventually(check, message) {
  const deadline = Date.now() + ANSWER_WAIT_MS;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * The sessions service over an in-memory session, with the terminals stubbed: the workspace preparation runs until
 * the test ends it (`preparation`), and the assistant's delivery answers at once (`deliver`).
 */
function messageWorld({ preparing = true, deliver = async (input) => ({ ok: true, delivered: true, messageId: input.messageId }),
  metadata = new Map() } = {}) {
  const session = { agentRuns: [], metadata: {}, sessionId: SESSION_ID, status: "active" };
  // The session's records, which outlive the editor's process (`metadata`, shared by a restarted world).
  let queue = Promise.resolve();
  const runtime = {
    async getSession() { return session; },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    store: {
      mutateSession(_sessionId, operation) {
        const run = queue.then(() => operation());
        queue = run.catch(() => {});
        return run;
      },
      async readMetadataValue(_sessionId, name) { return metadata.get(name) || ""; },
      async writeMetadataValue(_sessionId, name, value) { metadata.set(name, value); }
    }
  };
  const preparation = Promise.withResolvers();
  // Each delivery waits for the preparation once, before it reaches the assistant.
  const state = { preparing, preparationWaits: 0 };
  const delivered = [];
  const publications = [];
  // The service's conversations read their access through the same catalogue the routes execute.
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const service = createSessionsService({
    actions,
    project: { async createRuntimeWithoutSource() { return runtime; } },
    async publishSessionChanged(_sessionId, event) { publications.push(event.reason); },
    terminals: {
      async openBrowserConversation() {
        return { async inspectDelivery({ messageId }) { return { status: "unknown", messageId }; } };
      },
      async sendAgentMessage(sessionId, input, options) {
        delivered.push({ sessionId, input, options });
        return deliver(input, options);
      },
      waitForWorkspaceSetup: () => {
        state.preparationWaits += 1;
        return state.preparing ? preparation.promise : null;
      },
      workspaceSetupIsRunning: () => state.preparing
    }
  });
  function finishPreparation() {
    state.preparing = false;
    preparation.resolve({ status: "succeeded" });
  }
  return { actions, delivered, finishPreparation, publications, service, get preparationWaits() { return state.preparationWaits; } };
}

/** The sessions routes on a real Fastify server, over a real socket, as the browser reaches them. */
async function listen({ actions, service }, { apiBase, apiRouteBase, projectContext, slug }) {
  actions.register({ contributorId: "session-messages", domain: "vibe64", actions: createSessionActions({ sessions: service })
    .map((action) => ({ ...action, channels: ["api", "automation", "internal"], surfaces: ["app"] })) });
  registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => owner, authorizeProject: async () => {} });
  const app = testRouteApp();
  registerRoutes(app.http, { localhostCheckBypassed: true, projectContext });
  const server = Fastify();
  server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
    return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
  });
  const route = findRegisteredRoute(app, { method: "POST", path: `${apiRouteBase}/vibe64/sessions/:sessionId/agent-message` });
  server.post(route.path, route.handler);
  // The Main conversation's delivery check, as the assistant route's inspect reaches it.
  const conversationId = mainConversationId({ projectSlug: slug, sessionId: SESSION_ID });
  server.post("/inspect/:messageId", async (request) => {
    const conversation = await service.browserConversations.open({
      id: conversationId,
      context: { channel: "api", surface: "app", requestMeta: { request } }
    });
    return conversation.inspectDelivery({ messageId: request.params.messageId });
  });
  // The Main conversation's send, as the assistant route's send reaches it from the tab's composer (a picked option, a
  // typed reply, or a steer while the AI works), in the person's own request: channel api, as its route runs it.
  server.post("/converse", async (request) => {
    const conversation = await service.browserConversations.open({
      id: conversationId,
      // Colleague's in-app tools mark their context; such a send is never the person's own.
      context: { channel: "api", surface: "app", requestMeta: { request }, ...(request.query.colleague ? { colleague: { autonomous: false } } : {}) }
    });
    return conversation.send(request.body);
  });
  await server.listen({ host: "127.0.0.1", port: 0 });
  const { port } = server.server.address();

  function post(path, body) {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = http.request({
        headers: { "content-length": Buffer.byteLength(payload), "content-type": "application/json" },
        host: "127.0.0.1",
        method: "POST",
        path,
        port
      }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => resolve({ body: JSON.parse(text), status: response.statusCode }));
      });
      request.on("error", reject);
      request.end(payload);
    });
  }
  return {
    close: () => server.close(),
    inspect: (messageId) => post(`/inspect/${messageId}`, {}),
    converse: (body, query = "") => post(`/converse${query}`, body),
    send: (body) => post(`${apiBase}/vibe64/sessions/${SESSION_ID}/agent-message`, body)
  };
}

test("a message sent while the workspace is prepared answers at once, held, and is delivered once when it ends", async (t) => {
  await withRouteProject(async (project) => {
    const world = messageWorld();
    const server = await listen(world, project);
    const message = { message: "Fix the login page", messageId: "message_tab_held_1" };
    try {
      const sentAt = Date.now();
      const first = await within(server.send(message), ANSWER_WAIT_MS,
        "the send did not answer while the workspace was being prepared");
      const answeredMs = Date.now() - sentAt;
      t.diagnostic(`the send arrived while preparing and answered ${first.status} after ${answeredMs} ms`);
      assert.ok(first.status < 300, JSON.stringify(first.body));
      assert.ok(answeredMs < ANSWER_WAIT_MS);
      assert.equal(first.body.ok, true);
      assert.equal(first.body.status, "queued");
      assert.equal(first.body.waitingFor, "workspace-preparation");
      assert.equal(first.body.messageId, message.messageId);
      assert.equal(world.delivered.length, 0, "the message waits for the preparation before it reaches the assistant");
      assert.equal(world.preparationWaits, 1);

      const check = await within(server.inspect(message.messageId), ANSWER_WAIT_MS, "the delivery check did not answer");
      assert.deepEqual(check.body, { status: "pending", messageId: message.messageId, waitingFor: "workspace-preparation" });

      // Retry, or a reload's Retry, while the first send still waits: it joins that send.
      const again = await within(server.send(message), ANSWER_WAIT_MS, "the second send did not answer");
      assert.equal(again.body.status, "queued");
      assert.equal(again.body.waitingFor, "workspace-preparation");
      assert.equal(world.delivered.length, 0);
      // A delivery of its own would be waiting for the preparation too, as its answer says the send waits for.
      assert.equal(world.preparationWaits, 1, "the second send joins the first send's delivery and starts none");

      const preparedAt = Date.now();
      world.finishPreparation();
      await eventually(() => world.delivered.length === 1, "the held message was not delivered after the preparation");
      t.diagnostic(`the held message reached the assistant ${Date.now() - preparedAt} ms after the preparation ended`);
      assert.equal(world.delivered[0].input.messageId, message.messageId);
      assert.equal(world.delivered[0].input.message, message.message);
      assert.equal(world.delivered[0].options.browserAuthority.sessionId, SESSION_ID);
      await eventually(() => world.publications.includes("session-agent-message-accepted"), "the delivery was not announced");
      const settled = await server.inspect(message.messageId);
      assert.deepEqual(settled.body, { status: "accepted", messageId: message.messageId });
      assert.equal(world.delivered.length, 1, "two sends of one message reach the assistant once");
      assert.equal(world.preparationWaits, 1, "and only one delivery ever started");
    } finally {
      world.finishPreparation();
      await server.close();
    }
  });
});

test("a held message the assistant refuses reports that refusal to its delivery check", async () => {
  await withRouteProject(async (project) => {
    const world = messageWorld({
      deliver: async () => {
        throw Object.assign(new Error("Resolve or cancel the pending request before sending another."), {
          code: "vibe64_assistant_routing_request_unresolved", delivery: "not-sent", statusCode: 409
        });
      }
    });
    const server = await listen(world, project);
    try {
      const held = await within(server.send({ message: "Add a footer", messageId: "message_tab_held_2" }), ANSWER_WAIT_MS,
        "the send did not answer while the workspace was being prepared");
      assert.equal(held.body.status, "queued");
      world.finishPreparation();
      await eventually(() => world.delivered.length === 1, "the held message was not delivered after the preparation");
      const check = await eventually(async () => {
        const { body } = await server.inspect("message_tab_held_2");
        return body.status === "pending" ? null : body;
      }, "the held message's delivery did not end");
      assert.deepEqual(check, {
        status: "not-sent",
        messageId: "message_tab_held_2",
        error: "Resolve or cancel the pending request before sending another.",
        code: "vibe64_assistant_routing_request_unresolved"
      });
    } finally {
      world.finishPreparation();
      await server.close();
    }
  });
});

test("a message sent to a prepared workspace answers with its delivery, as before", async () => {
  await withRouteProject(async (project) => {
    const world = messageWorld({ preparing: false });
    const server = await listen(world, project);
    try {
      const sent = await within(server.send({ message: "Hello", messageId: "message_tab_prepared_1" }), ANSWER_WAIT_MS,
        "the send did not answer");
      assert.equal(sent.body.ok, true);
      assert.equal(sent.body.delivered, true);
      assert.notEqual(sent.body.status, "queued");
      assert.equal(world.delivered.length, 1);
    } finally {
      await server.close();
    }
  });
});

// held_agent_messages is an additive session metadata key with no numbered upgrade (docs/state-upgrades.md, Held Main
// chat messages): a session saved before it, or one whose value cannot be read, must load and send as before.
test("a session without held_agent_messages, or with an unreadable one, loads and sends as before and gains none", async () => {
  await withRouteProject(async (project) => {
    for (const [name, metadata] of [
      ["without the key", new Map()],
      ["with an unreadable value", new Map([["held_agent_messages", "{not json"]])]
    ]) {
      const before = new Map(metadata);
      const world = messageWorld({ metadata, preparing: false });
      const server = await listen(world, project);
      try {
        const sent = await within(server.send({ message: "Hello", messageId: "message_tab_old_1" }), ANSWER_WAIT_MS,
          `${name}: the send did not answer`);
        assert.equal(sent.body.ok, true, name);
        assert.equal(sent.body.delivered, true, name);
        assert.equal(world.delivered.length, 1, name);
        // A message the editor never held answers from the assistant's own records, never as refused unsent.
        assert.equal((await server.inspect("message_tab_never_held")).body.status, "unknown", name);
        assert.deepEqual(metadata, before, `${name}: a quick send changed the session's records`);
      } finally {
        await server.close();
      }
    }
  });
});

test("an editor stopping while a held message waits refuses it, unsent, and its delivery check says so", async () => {
  await withRouteProject(async (project) => {
    const world = messageWorld();
    const server = await listen(world, project);
    try {
      const held = await within(server.send({ message: "Add a footer", messageId: "message_tab_held_3" }), ANSWER_WAIT_MS,
        "the send did not answer while the workspace was being prepared");
      assert.equal(held.body.status, "queued");
      await within(world.service.closeHeldMessages(), ANSWER_WAIT_MS, "the stopping editor waited for the preparation");
      const { body } = await server.inspect("message_tab_held_3");
      assert.equal(body.status, "not-sent");
      assert.equal(body.code, "vibe64_agent_message_server_restarting");
      assert.equal(world.delivered.length, 0, "a message the editor stopped holding never reaches the assistant");
    } finally {
      world.finishPreparation();
      await server.close();
    }
  });
});

// A restart during the preparation is the case the 24 Nov 2026 send came close to: the editor's memory of the held
// message is gone, the assistant never saw it, and its delivery check must still say it was not sent, so Retry sends
// it, instead of leaving it unconfirmed for good.
test("after a restart, by a shutdown or a crash, a message the editor held is not sent by its delivery check", async () => {
  await withRouteProject(async (project) => {
    for (const stop of ["shutdown", "crash"]) {
      const metadata = new Map();
      const messageId = `message_tab_restart_${stop}`;
      const before = messageWorld({ metadata });
      const first = await listen(before, project);
      try {
        const held = await within(first.send({ message: "Add a footer", messageId }), ANSWER_WAIT_MS,
          "the send did not answer while the workspace was being prepared");
        assert.equal(held.body.status, "queued");
        if (stop === "shutdown") await before.service.closeHeldMessages();
      } finally {
        await first.close();
      }
      // The editor starts again over the same session records.
      const after = messageWorld({ metadata, preparing: false });
      const restarted = await listen(after, project);
      try {
        const { body } = await restarted.inspect(messageId);
        assert.equal(body.status, "not-sent", `${stop}: ${JSON.stringify(body)}`);
        assert.equal(body.code, "vibe64_agent_message_server_restarting");
        assert.equal(body.messageId, messageId);
        assert.match(body.error, /Send it again/u);
        assert.equal(before.delivered.length + after.delivered.length, 0);
      } finally {
        await restarted.close();
        // The crashed world's process is still this test's: stop its held wait without delivering it.
        await before.service.closeHeldMessages();
        before.finishPreparation();
      }
    }
  });
});

test("a held message that was delivered, or that the assistant knows, keeps no record that outlives it", async () => {
  await withRouteProject(async (project) => {
    const metadata = new Map();
    const world = messageWorld({ metadata });
    const server = await listen(world, project);
    try {
      const held = await within(server.send({ message: "Fix the login page", messageId: "message_tab_record_1" }),
        ANSWER_WAIT_MS, "the send did not answer while the workspace was being prepared");
      assert.equal(held.body.status, "queued");
      world.finishPreparation();
      await eventually(async () => (await server.inspect("message_tab_record_1")).body.status === "accepted",
        "the held message was not delivered");
      const records = JSON.parse(metadata.get("held_agent_messages") || "{\"entries\":[]}").entries;
      assert.deepEqual(records, []);
    } finally {
      world.finishPreparation();
      await server.close();
    }
  });
});

test("held messages deliver each message once and answer a quick delivery with its result", async () => {
  const { createHeldMessages } = await import("../../packages/vibe64-sessions/src/server/heldMessages.js");
  const logged = [];
  const logger = { debug() {}, error() {}, info: (fields) => logged.push(fields), warn: (fields) => logged.push(fields),
    child() { return logger; } };
  const written = [];
  const records = {
    async hold(sessionId, messageId) { written.push(["hold", sessionId, messageId]); },
    async settle(sessionId, messageId, receipt) { written.push(["settle", sessionId, messageId, receipt.status]); },
    async read() { return null; }
  };
  // The outcome outlives any stall between the polls below; forgetting it is the next test's.
  const held = createHeldMessages({ logger, records, answerMs: 20, outcomeMs: 60_000 });
  const release = Promise.withResolvers();
  let starts = 0;
  const slow = async ({ stage }) => { starts += 1; stage("workspace-preparation"); await release.promise; return { ok: true, delivered: true }; };
  try {
    assert.deepEqual(await held.send("s1", "m1", slow), {
      ok: true, delivered: false, status: "queued", messageId: "m1", sessionId: "s1", waitingFor: "workspace-preparation"
    });
    assert.equal((await held.send("s1", "m1", slow)).status, "queued");
    assert.equal(starts, 1, "a second send of a held message joins its delivery");
    // Another session's message of the same id is its own.
    assert.equal((await held.send("s2", "m1", slow)).status, "queued");
    assert.equal(starts, 2);
    release.resolve();
    await eventually(() => held.inspect("s1", "m1")?.status === "accepted", "the held delivery did not settle");
    const timing = logged.find(({ event, sessionId }) => event === "vibe64.agent_message.send_timing" && sessionId === "s1");
    assert.equal(timing.held, true);
    assert.ok(Number.isFinite(timing.stages["workspace-preparation"]) && Number.isFinite(timing.stages.finished));
    assert.ok(timing.receivedAt);

    assert.deepEqual(await held.send("s1", "quick", async () => ({ ok: true, delivered: true })), { ok: true, delivered: true });
    const refusal = Object.assign(new Error("Refused"), { code: "refused", delivery: "not-sent" });
    await assert.rejects(held.send("s1", "refused", async () => { throw refusal; }), refusal);
    // A Retry after a refusal delivers again.
    assert.deepEqual(await held.send("s1", "refused", async () => ({ ok: true, delivered: true })), { ok: true, delivered: true });

    await eventually(() => written.some(([kind, sessionId, messageId]) => kind === "settle" && sessionId === "s1" && messageId === "m1"),
      "the held message's record was not settled");
    // Only a message held past its answer is recorded, once, and its record settles when its delivery ends.
    assert.deepEqual(written.filter(([, sessionId, messageId]) => sessionId === "s1" && messageId === "m1"),
      [["hold", "s1", "m1"], ["settle", "s1", "m1", "accepted"]]);
    assert.equal(written.some(([, , messageId]) => messageId === "quick" || messageId === "refused"), false);
  } finally {
    release.resolve();
    await held.close();
  }
});

test("held messages forget an old outcome", async () => {
  const { createHeldMessages } = await import("../../packages/vibe64-sessions/src/server/heldMessages.js");
  const records = { async hold() {}, async settle() {}, async read() { return null; } };
  const held = createHeldMessages({ records, answerMs: 20, outcomeMs: 30 });
  const release = Promise.withResolvers();
  try {
    const sent = await held.send("s1", "m1", async ({ stage }) => { stage("workspace-preparation"); await release.promise; return { ok: true, delivered: true }; });
    assert.equal(sent.status, "queued");
    assert.notEqual(held.inspect("s1", "m1"), null, "a held message is known while it is delivered");
    release.resolve();
    await eventually(() => held.inspect("s1", "m1") === null, "an old outcome was kept");
  } finally {
    release.resolve();
    await held.close();
  }
});

// 16 Dec 2026: a held message whose four screenshots were gone was refused while its input was prepared, before
// anything reached the AI, yet its delivery check said "unknown" instead of offering Retry.
test("a held message whose attachment is gone reports it not sent, saying to attach it again", async (t) => {
  const { createHeldMessages } = await import("../../packages/vibe64-sessions/src/server/heldMessages.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-held-missing-attachment-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(root, "attachments") };
  const records = { async hold() {}, async settle() {}, async read() { return null; } };
  const held = createHeldMessages({ records, answerMs: 20, outcomeMs: 60_000 });
  const release = Promise.withResolvers();
  try {
    const queued = await held.send("s1", "m1", async ({ stage }) => {
      stage("workspace-preparation");
      await release.promise;
      return runWithProjectRequestContext({ slug: "fixture" }, () => withUploadedAgentAttachment(root, "s1",
        "11111111-1111-4111-8111-111111111111", async () => assert.fail("the attachment is gone"), { env }));
    });
    assert.equal(queued.status, "queued");
    release.resolve();
    const receipt = await eventually(() => {
      const value = held.inspect("s1", "m1");
      return value?.status === "pending" ? null : value;
    }, "the held delivery did not settle");
    assert.equal(receipt.status, "not-sent");
    assert.equal(receipt.code, "vibe64_agent_attachment_missing");
    // Any file can be the one gone, not only a screenshot.
    assert.equal(receipt.error, "This attachment is no longer available. Remove it and attach it again, then Retry.");
  } finally {
    release.resolve();
    await held.close();
  }
});

// 23 Dec 2026, production: the owner's yes to a deep run's accept question, typed in the tab three times (the option
// picked mid-turn, the option sent held at a turn's start while the plan waited for them, their own words), accepted
// nothing and said nothing: the tab's send reached the acts only the person does without the person's context, so none
// of them ever ran for a message typed in the tab.
test("a message typed in the tab carries the person's own context to their acts: a reply, a held send and a steer", async () => {
  await withRouteProject(async (project) => {
    const world = messageWorld();
    const server = await listen(world, project);
    try {
      // Held: sent at a turn's start while the workspace is prepared, delivered once it ends.
      const held = await within(server.converse({ messageId: "message_tab_accept_held", text: "[1] Yes, accept V1/ as it is" }),
        ANSWER_WAIT_MS, "the held send did not answer");
      assert.equal(held.body.ok, true, JSON.stringify(held.body));
      world.finishPreparation();
      await eventually(() => world.delivered.length === 1, "the held message was not delivered");
      await server.converse({ messageId: "message_tab_accept_reply", text: "accept “Part 122: V1/” as it is, kept for reference" });
      await server.converse({ messageId: "message_tab_accept_steer", text: "[1] Yes, accept V1/ as it is\n\nOnly kept for reference.",
        steer: true });
      await eventually(() => world.delivered.length === 3, "the reply and the steer were not delivered");
      assert.deepEqual(world.delivered.map(({ input }) => [input.messageId, input.submissionKind || "send"]), [
        ["message_tab_accept_held", "send"], ["message_tab_accept_reply", "send"], ["message_tab_accept_steer", "steer"]]);
      for (const { input, options } of world.delivered) {
        assert.equal(personTyped(options.personContext), true, `${input.messageId}: the person's own typed message`);
      }
      // The same send in a context of Colleague's carries none.
      await server.converse({ messageId: "message_colleague_accept", text: "[1] Yes, accept V1/ as it is" }, "?colleague=1");
      await eventually(() => world.delivered.length === 4, "Colleague's message was not delivered");
      assert.equal(world.delivered[3].options.personContext, undefined, "not the person's own: no person's context");
    } finally {
      world.finishPreparation();
      await server.close();
    }
  });
});
