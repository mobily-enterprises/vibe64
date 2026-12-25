import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createColleagueMcp } from "../../packages/vibe64-colleague/src/server/mcp/colleagueMcp.js";
import { createMcpTools } from "../../packages/vibe64-colleague/src/server/mcp/mcpTools.js";

// What an outside agent is told when Colleague's MCP door cannot do what it asked: the person's access check failing
// for a reason that is not a refusal, a wait outside its declared bounds, and a session whose state could not be read.

const ada = { key: "user:ada", username: "ada", displayName: "Ada" };
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const call = { access: { person: ada, clientName: "Test agent" }, session: {}, signal: undefined };

function toolsOver({ watches = {}, watchReading = {}, execute = async () => ({ ok: true }) } = {}) {
  return createMcpTools({
    actions: { execute: input => execute(input) },
    watchReading,
    watches,
    personContext: async () => ({}),
    personActor: async () => ada,
    projectsListAction: "test.projects.list",
    projectsListScope: () => null,
    secureRequests: {},
    logger
  });
}

async function answerFor(t, personActionContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-refusals-"));
  const mcp = createColleagueMcp({
    actions: {}, watchReading: {}, watchSources: { list: () => [] }, events: { register() {} }, personActionContext,
    resolvePerson: async () => null, systemRoot: root, projectsListAction: "x", projectsListScope: () => null, secureRequests: {}, logger
  });
  t.after(async () => { await mcp.close(); await rm(root, { recursive: true, force: true }); });
  const { token } = await mcp.store.createToken(ada, "Test token");
  const sent = {};
  const reply = {
    code(status) { sent.status = status; return reply; },
    header() { return reply; },
    send(body) { sent.body = body; return reply; }
  };
  await mcp.handleMcp({ headers: { authorization: `Bearer ${token}`, host: "localhost" }, protocol: "http", host: "localhost", method: "POST", body: {} }, reply);
  return sent;
}

test("a failure that is not a refusal while checking the person is a 503 that says to try again", async t => {
  const sent = await answerFor(t, async () => { throw new Error("ECONNRESET reading /var/lib/vibe64/hosts.json"); });
  assert.equal(sent.status, 503);
  assert.equal(sent.body.error.message, "Vibe64 could not check this agent's access. Try again.");
});

test("a refusal while checking the person keeps its status and words", async t => {
  const gone = await answerFor(t, async () => { throw new AppError(403, "The user who requested this no longer has workspace access."); });
  assert.equal(gone.status, 403);
  assert.equal(gone.body.error.message, "The user who requested this no longer has workspace access.");
  const signedOut = await answerFor(t, async () => { throw new AppError(401, "Log in to Vibe64."); });
  assert.equal(signedOut.status, 401);
});

test("wait_for_events keeps its wait inside the 1 to 600 seconds it declares", async () => {
  const waited = [];
  const tools = toolsOver({ watches: { next: async (_session, { timeoutMs }) => { waited.push(timeoutMs); return []; } } });
  for (const timeoutSeconds of [0, -5, 100000, 30]) await tools.callTool("wait_for_events", { timeoutSeconds }, call);
  await tools.callTool("wait_for_events", {}, call);
  assert.deepEqual(waited, [1000, 1000, 600000, 30000, 300000]);
});

test("list_sessions says why a session's state could not be read", async () => {
  const tools = toolsOver({
    watchReading: { readWatch: async () => { throw new AppError(403, "You may not read this chat."); } },
    execute: async ({ actionId }) => {
      if (actionId === "vibe64.sessions.list") return { ok: true, sessions: [{ sessionId: "s1", sessionName: "Checkout" }] };
      throw new Error("Git inspection failed in /srv/work/s1");
    }
  });
  const result = await tools.callTool("list_sessions", { projectSlug: "shop" }, call);
  const [session] = result.structuredContent.sessions;
  assert.equal(session.state, "unknown");
  assert.equal(session.saved, null);
  assert.equal(session.readError, "You may not read this chat");
});

test("list_sessions names no read error for a session that was read", async () => {
  const tools = toolsOver({
    watchReading: { readWatch: async () => ({ status: "idle", settled: true, answer: "" }) },
    execute: async ({ actionId }) => (actionId === "vibe64.sessions.list" ? { ok: true, sessions: [{ sessionId: "s1" }] } : { ok: true, unsaved: false })
  });
  const [session] = (await tools.callTool("list_sessions", { projectSlug: "shop" }, call)).structuredContent.sessions;
  assert.equal(session.state, "finished");
  assert.equal("readError" in session, false);
});
