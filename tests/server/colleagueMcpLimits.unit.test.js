import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createConnectedAgents } from "../../packages/vibe64-colleague/src/server/mcp/connectedAgents.js";
import { assertColleagueMcpHost } from "../../packages/vibe64-colleague/src/server/mcp/mcpHost.js";
import { createMcpAccessStore } from "../../packages/vibe64-colleague/src/server/mcp/mcpAccessStore.js";
import { registerMcpOAuthRoutes } from "../../packages/vibe64-colleague/src/server/mcp/mcpOAuth.js";

// The limits of Colleague's MCP door that keep its saved access file and its tokens bounded: a person's personal
// access tokens, the OAuth clients anyone can register, and what the door refuses to compose without.

const REDIRECT = "http://127.0.0.1:41000/callback";
const ada = { key: "user:ada", username: "ada", displayName: "Ada" };
const bob = { key: "user:bob", username: "bob", displayName: "Bob" };
const MAX_CLIENTS = 200;
const MAX_TOKENS_PER_PERSON = 20;

async function systemRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-limits-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

/**
 * A store whose saved file already holds `count` registered clients (the first `approved` of them approved by a
 * grant), so a test reaches the client limit without registering them one by one.
 */
async function storeWithClients(t, { count, approved = 0 }) {
  const store = createMcpAccessStore({ systemRoot: await systemRoot(t) });
  const clients = Array.from({ length: count }, (_, index) => ({ clientId: `v64c_old-${index}`, clientName: `Old ${index}`,
    redirectUris: [REDIRECT], createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
  const grants = clients.slice(0, approved).map((client, index) => ({ grantId: `grant-${index}`, clientId: client.clientId,
    clientName: client.clientName, person: ada, resource: "", createdAt: client.createdAt, lastUsedAt: "",
    accessTokens: [], refreshHash: "", refreshExpiresAt: Date.now() + 60_000 }));
  await mkdir(path.dirname(store.file), { recursive: true });
  await writeFile(store.file, JSON.stringify({ version: 1, clients, grants, tokens: [] }));
  t.after(() => store.close());
  return { store, clients };
}

test("a person keeps at most 20 personal access tokens, and ending one makes room", async t => {
  const store = createMcpAccessStore({ systemRoot: await systemRoot(t) });
  t.after(() => store.close());
  const first = await store.createToken(ada, "Token 0");
  for (let index = 1; index < MAX_TOKENS_PER_PERSON; index += 1) await store.createToken(ada, `Token ${index}`);
  await assert.rejects(store.createToken(ada, "One too many"),
    { code: "too_many_tokens", message: "Revoke a token first: a person keeps at most 20." });
  assert.equal((await store.listFor(ada)).tokens.length, MAX_TOKENS_PER_PERSON);
  assert.ok((await store.createToken(bob, "Bob's own")).token, "the limit is each person's own");
  assert.equal(await store.revokeToken(ada, first.tokenId), first.tokenId);
  assert.ok((await store.createToken(ada, "Room again")).token);
});

test("the Connected agents page answers a full token list with a 409 naming the limit", async t => {
  const store = createMcpAccessStore({ systemRoot: await systemRoot(t) });
  t.after(() => store.close());
  const agents = createConnectedAgents({ store, endAccess() {} });
  const context = { requestMeta: { request: { vibe64User: { username: "ada", preferredName: "Ada" } } } };
  for (let index = 0; index < MAX_TOKENS_PER_PERSON; index += 1) assert.equal((await agents.createToken({ name: `Token ${index}` }, { context })).ok, true);
  await assert.rejects(agents.createToken({ name: "One too many" }, { context }),
    { statusCode: 409, code: "vibe64_colleague_agent_tokens_full", message: /Revoke a token first/u });
});

test("registering a client past 200 drops the oldest client nobody approved", async t => {
  const { store, clients } = await storeWithClients(t, { count: MAX_CLIENTS });
  const added = await store.registerClient({ clientName: "Newest", redirectUris: [REDIRECT] });
  assert.equal(await store.readClient(clients[0].clientId), null, "the oldest unapproved client goes");
  assert.ok(await store.readClient(clients[1].clientId));
  assert.ok(await store.readClient(clients.at(-1).clientId));
  assert.equal((await store.readClient(added.clientId)).clientName, "Newest");
});

test("registering a client past 200 keeps every approved client", async t => {
  const { store, clients } = await storeWithClients(t, { count: MAX_CLIENTS, approved: 1 });
  const added = await store.registerClient({ clientName: "Newest", redirectUris: [REDIRECT] });
  assert.ok(await store.readClient(clients[0].clientId), "the oldest client is approved, so it stays");
  assert.equal(await store.readClient(clients[1].clientId), null, "the oldest unapproved client goes instead");
  assert.ok(await store.readClient(added.clientId));
});

test("when all 200 clients are approved, registration is refused with invalid_client_metadata", async t => {
  const { store, clients } = await storeWithClients(t, { count: MAX_CLIENTS, approved: MAX_CLIENTS });
  await assert.rejects(store.registerClient({ clientName: "Newest", redirectUris: [REDIRECT] }), { code: "too_many_clients" });
  const app = Fastify();
  t.after(() => app.close());
  registerMcpOAuthRoutes(app, { store, endAccess() {}, handleMcp: async () => {} });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(`${origin}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Late", redirect_uris: [REDIRECT] }) });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, "invalid_client_metadata");
  // The Security pass (800d6daca) counts clients still signing in as well as connected ones, and says so.
  assert.match(body.error_description, /too many agents signing in or connected to register another/u);
  assert.ok(await store.readClient(clients[0].clientId), "no approved client was dropped");
});

test("the MCP host token must name a projects list action, and none means the editor's own", () => {
  for (const host of [{}, "projects", 7, { projectsListAction: "" }, { projectsListAction: "  " }, { projectsListAction: 4 }]) {
    assert.throws(() => assertColleagueMcpHost(host, () => "shop"), { name: "TypeError", message: /names its projects list action/u }, JSON.stringify(host));
  }
  const standalone = assertColleagueMcpHost(undefined, () => "shop");
  assert.equal(standalone.projectsListAction, "vibe64.project.projects.list");
  assert.equal(standalone.projectsListScope(), "shop");
  assert.equal(assertColleagueMcpHost(null, () => "").projectsListScope(), "");
  const composed = assertColleagueMcpHost({ projectsListAction: "workspace.projects.list" }, () => "shop");
  assert.equal(composed.projectsListAction, "workspace.projects.list");
  assert.equal(composed.projectsListScope(), null);
});
