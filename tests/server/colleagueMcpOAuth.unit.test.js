import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createEventRuntime } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createWatchSources } from "../../packages/vibe64-colleague/src/server/watchSources.js";
import { createWatchReading } from "../../packages/vibe64-colleague/src/server/watchReading.js";
import { createColleagueMcp } from "../../packages/vibe64-colleague/src/server/mcp/colleagueMcp.js";
import { createMcpAccessStore } from "../../packages/vibe64-colleague/src/server/mcp/mcpAccessStore.js";
import { registerMcpOAuthRoutes } from "../../packages/vibe64-colleague/src/server/mcp/mcpOAuth.js";

// The OAuth authorization server of Colleague's MCP door, request by request as a client sends them: metadata,
// registration, PKCE, the code exchange, refresh, revocation and expiry, and their refusals.

const REDIRECT = "http://127.0.0.1:41000/callback";
const ada = { key: "user:ada", username: "ada", displayName: "Ada" };
let root;
let app;
let origin;
let mcp;

const verifier = () => randomBytes(32).toString("base64url");
const challenge = value => createHash("sha256").update(value).digest("base64url");
const form = values => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values).toString() });
const json = values => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(values) });

async function register(redirects = [REDIRECT]) {
  return fetch(`${origin}/oauth/register`, json({ client_name: "Tester", redirect_uris: redirects, token_endpoint_auth_method: "none" }));
}

/** Registration, authorization and the person's approval: a code and its verifier. */
async function code(clientId, codeVerifier = verifier()) {
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s-1",
    code_challenge: challenge(codeVerifier), code_challenge_method: "S256", resource: `${origin}/mcp` });
  const response = await fetch(`${origin}/oauth/authorize?${query}`, { redirect: "manual" });
  assert.equal(response.status, 302);
  const requestId = new URL(response.headers.get("location"), origin).searchParams.get("request");
  const { code: issued } = mcp.store.answerRequest(requestId, ada);
  return { code: issued, codeVerifier };
}

async function tokens(clientId, issued) {
  return fetch(`${origin}/oauth/token`, form({ grant_type: "authorization_code", client_id: clientId, code: issued.code,
    redirect_uri: REDIRECT, code_verifier: issued.codeVerifier }));
}

const mcpStatus = async accessToken => (await fetch(`${origin}/mcp`, { method: "POST",
  headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) })).status;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-oauth-"));
  const actions = createActionCatalogue();
  const watchSources = createWatchSources();
  mcp = createColleagueMcp({
    actions,
    watchReading: createWatchReading({ actions, watchSources }),
    watchSources: { list: () => [] },
    events: createEventRuntime(),
    personActionContext: async () => ({ surface: "app", channel: "internal" }),
    resolvePerson: async () => null,
    systemRoot: root,
    projectsListAction: "vibe64.project.projects.list",
    projectsListScope: () => "",
    // Sign-in alone: no tool that asks the person runs here.
    secureRequests: Object.freeze({}),
    logger: silentLogger
  });
  app = Fastify();
  registerMcpOAuthRoutes(app, { store: mcp.store, endAccess: mcp.endAccess, handleMcp: mcp.handleMcp });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  try {
    await mcp?.close();
    await app?.close();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test("metadata names this editor as the MCP endpoint's authorization server", async () => {
  const resource = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(resource, { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Vibe64" });
  const server = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
  assert.equal(server.issuer, origin);
  assert.equal(server.token_endpoint, `${origin}/oauth/token`);
  assert.equal(server.registration_endpoint, `${origin}/oauth/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
});

test("registration takes https or loopback redirects only", async () => {
  for (const redirect of ["http://example.com/cb", "javascript:alert(1)", "https://example.com/cb#x"]) {
    const refused = await register([redirect]);
    assert.equal(refused.status, 400, redirect);
    assert.equal((await refused.json()).error, "invalid_redirect_uri");
  }
  const registered = await register([REDIRECT, "https://agent.example/cb"]);
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.match(client.client_id, /^v64c_/u);
  assert.equal(client.token_endpoint_auth_method, "none");
});

test("authorize refuses an unknown client or redirect, and a request without PKCE S256", async () => {
  const { client_id: clientId } = await (await register()).json();
  const unknown = await fetch(`${origin}/oauth/authorize?client_id=nobody&redirect_uri=${encodeURIComponent(REDIRECT)}`, { redirect: "manual" });
  assert.equal(unknown.status, 400);
  const elsewhere = await fetch(`${origin}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent("http://127.0.0.1:1/x")}`, { redirect: "manual" });
  assert.equal(elsewhere.status, 400);
  const plain = await fetch(`${origin}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT,
    state: "s", code_challenge: "abc", code_challenge_method: "plain" })}`, { redirect: "manual" });
  assert.equal(plain.status, 302);
  const back = new URL(plain.headers.get("location"));
  assert.equal(back.searchParams.get("error"), "invalid_request");
  assert.equal(back.searchParams.get("state"), "s");
});

test("the code exchange checks the PKCE verifier and spends the code; refresh tokens work once", async () => {
  const { client_id: clientId } = await (await register()).json();
  const wrong = await code(clientId);
  const refused = await tokens(clientId, { ...wrong, codeVerifier: verifier() });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error, "invalid_grant");
  assert.equal((await tokens(clientId, wrong)).status, 400, "a code is spent by its first exchange, even a refused one");

  const issued = await (await tokens(clientId, await code(clientId))).json();
  assert.equal(issued.token_type, "Bearer");
  assert.match(issued.access_token, /^v64at_/u);
  assert.equal(await mcpStatus(issued.access_token), 200);

  const refreshed = await (await fetch(`${origin}/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId,
    refresh_token: issued.refresh_token }))).json();
  assert.match(refreshed.access_token, /^v64at_/u);
  assert.notEqual(refreshed.refresh_token, issued.refresh_token);
  const reused = await fetch(`${origin}/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: issued.refresh_token }));
  assert.equal((await reused.json()).error, "invalid_grant");

  const otherClient = (await (await register()).json()).client_id;
  const stolen = await fetch(`${origin}/oauth/token`, form({ grant_type: "refresh_token", client_id: otherClient, refresh_token: refreshed.refresh_token }));
  assert.equal(stolen.status, 400, "another client cannot use this client's refresh token");

  // Revocation ends the grant: its access and refresh tokens stop at once.
  assert.equal((await fetch(`${origin}/oauth/revoke`, form({ token: refreshed.refresh_token, client_id: clientId }))).status, 200);
  assert.equal(await mcpStatus(refreshed.access_token), 401);
  const afterRevoke = await fetch(`${origin}/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshed.refresh_token }));
  assert.equal((await afterRevoke.json()).error, "invalid_grant");
});

// 23 Dec 2026: authorize takes a client's one registered redirect when the request names none, but the code exchange
// then required a redirect_uri, so a client that left it out of both had the person's approval end in invalid_grant.
// OAuth 2.1 asks the token request for redirect_uri only when the authorization request had one.
test("a code issued without a redirect_uri is exchanged without one, and refused for another redirect", async () => {
  const { client_id: clientId } = await (await register()).json();
  const approved = async () => {
    const codeVerifier = verifier();
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, state: "s-2",
      code_challenge: challenge(codeVerifier), code_challenge_method: "S256" });
    const response = await fetch(`${origin}/oauth/authorize?${query}`, { redirect: "manual" });
    assert.equal(response.status, 302);
    const requestId = new URL(response.headers.get("location"), origin).searchParams.get("request");
    const { code: issued } = mcp.store.answerRequest(requestId, ada);
    return { code: issued, codeVerifier };
  };
  const exchange = (issued, redirect) => fetch(`${origin}/oauth/token`, form({ grant_type: "authorization_code", client_id: clientId,
    code: issued.code, code_verifier: issued.codeVerifier, ...(redirect === undefined ? {} : { redirect_uri: redirect }) }));

  const issued = await exchange(await approved());
  assert.equal(issued.status, 200, "a request that named no redirect needs none to exchange its code");
  assert.match((await issued.json()).access_token, /^v64at_/u);
  assert.equal((await exchange(await approved(), REDIRECT)).status, 200, "naming the redirect the code went to is accepted too");
  const elsewhere = await exchange(await approved(), "http://127.0.0.1:1/x");
  assert.equal((await elsewhere.json()).error, "invalid_grant", "another redirect is refused");

  const named = await code(clientId);
  assert.equal((await (await exchange(named)).json()).error, "invalid_grant",
    "a code whose authorization request named its redirect needs the same redirect_uri");
});

test("access tokens and codes expire", async () => {
  let clock = Date.parse("2026-12-05T10:00:00Z");
  const store = createMcpAccessStore({ systemRoot: path.join(root, "expiry"), now: () => clock });
  const client = await store.registerClient({ clientName: "Clock", redirectUris: [REDIRECT] });
  const codeVerifier = verifier();
  const answer = () => store.answerRequest(store.openRequest({ clientId: client.clientId, clientName: "Clock", redirectUri: REDIRECT,
    codeChallenge: challenge(codeVerifier), state: "", resource: "", issuer: origin }), ada);
  const late = answer();
  clock += 61 * 1000;
  assert.equal(await store.exchangeCode({ code: late.code, clientId: client.clientId, redirectUri: REDIRECT, codeVerifier }), null);
  const issued = await store.exchangeCode({ code: answer().code, clientId: client.clientId, redirectUri: REDIRECT, codeVerifier });
  assert.equal((await store.authenticate(issued.accessToken)).person.username, "ada");
  clock += 60 * 60 * 1000 + 1;
  assert.equal(await store.authenticate(issued.accessToken), null);
  const renewed = await store.refresh({ refreshToken: issued.refreshToken, clientId: client.clientId });
  assert.ok(await store.authenticate(renewed.accessToken));
  clock += 31 * 24 * 60 * 60 * 1000;
  assert.equal(await store.refresh({ refreshToken: renewed.refreshToken, clientId: client.clientId }), null);
  await store.close();
});

// 22 Dec 2026: the editor's stop rewrote this unchanged file, flushed, as it closed; on a busy workspace the write took
// longer than the whole stop's deadline (the Colleague MCP provider still "stopping" at 775 ms of 850, its temporary
// file left unrenamed). Closing writes only the last use a request deferred.
test("closing writes the store only when a last use waits to be written", async () => {
  let clock = Date.parse("2026-12-05T10:00:00Z");
  const systemRoot = path.join(root, "closing");
  const opened = createMcpAccessStore({ systemRoot, now: () => clock });
  const { token } = await opened.createToken(ada, "Laptop");
  assert.ok(await opened.authenticate(token), "the first use is written at once");
  await opened.close();
  const { ino } = await stat(opened.file);

  const unchanged = createMcpAccessStore({ systemRoot, now: () => clock });
  assert.equal((await unchanged.listFor(ada)).tokens.length, 1);
  await unchanged.close();
  assert.equal((await stat(unchanged.file)).ino, ino, "nothing changed, so nothing is written (a write replaces the file)");

  const used = createMcpAccessStore({ systemRoot, now: () => clock });
  clock += 1000;
  assert.ok(await used.authenticate(token));
  clock += 1000;
  assert.ok(await used.authenticate(token), "a use within the minute waits to be written");
  await used.close();
  const saved = JSON.parse(await readFile(used.file, "utf8"));
  assert.equal(saved.tokens[0].lastUsedAt, new Date(clock).toISOString(), "closing writes the last use that waited");
});

test("registration takes the authorization code and refresh token grants only", async () => {
  for (const grantTypes of [["implicit"], ["refresh_token"], ["authorization_code", "password"], ["client_credentials"]]) {
    const refused = await fetch(`${origin}/oauth/register`, json({ client_name: "Tester", redirect_uris: [REDIRECT], grant_types: grantTypes }));
    assert.equal(refused.status, 400, grantTypes.join());
    const body = await refused.json();
    assert.equal(body.error, "invalid_client_metadata");
    assert.match(body.error_description, /authorization_code and refresh_token grants only/u);
  }
  for (const grantTypes of [["authorization_code"], ["authorization_code", "refresh_token"]]) {
    const accepted = await fetch(`${origin}/oauth/register`, json({ client_name: "Tester", redirect_uris: [REDIRECT], grant_types: grantTypes }));
    assert.equal(accepted.status, 201, grantTypes.join());
  }
});

test("authorize answers an unsupported response type or another server's resource to the client's redirect", async () => {
  const { client_id: clientId } = await (await register()).json();
  const authorize = async (changes) => {
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s-3",
      code_challenge: challenge(verifier()), code_challenge_method: "S256", ...changes });
    return fetch(`${origin}/oauth/authorize?${query}`, { redirect: "manual" });
  };
  const sentBack = response => {
    assert.equal(response.status, 302);
    const back = new URL(response.headers.get("location"));
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
    assert.equal(back.searchParams.get("state"), "s-3");
    assert.equal(back.searchParams.get("iss"), origin);
    return back.searchParams.get("error");
  };
  assert.equal(sentBack(await authorize({ response_type: "token" })), "unsupported_response_type");
  assert.equal(sentBack(await authorize({ response_type: "" })), "unsupported_response_type");
  for (const resource of ["https://other.example/mcp", `${origin}/other`, `${origin}/mcp/extra`, `${origin}x`]) {
    assert.equal(sentBack(await authorize({ resource })), "invalid_target", resource);
  }
  for (const resource of [`${origin}/mcp`, origin, `${origin}/`]) {
    const accepted = await authorize({ resource });
    assert.equal(accepted.status, 302, resource);
    assert.match(accepted.headers.get("location"), /\?request=/u, `${resource} is this server's own`);
  }
});

test("the token endpoint refuses an unknown client and a grant type it does not issue", async () => {
  const { client_id: clientId } = await (await register()).json();
  for (const grantType of ["password", "client_credentials", "implicit", ""]) {
    const refused = await fetch(`${origin}/oauth/token`, form({ grant_type: grantType, client_id: clientId }));
    assert.equal(refused.status, 400, grantType);
    assert.equal((await refused.json()).error, "unsupported_grant_type");
  }
  for (const body of [{ grant_type: "authorization_code", client_id: "v64c_nobody", code: "x" }, { grant_type: "refresh_token" }]) {
    const unknown = await fetch(`${origin}/oauth/token`, form(body));
    assert.equal(unknown.status, 401);
    assert.equal((await unknown.json()).error, "invalid_client");
  }
});

/** An MCP door of its own, so a test of its connection limits counts only its own connections. */
async function ownDoor(t) {
  const ownRoot = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-door-"));
  const actions = createActionCatalogue();
  const door = createColleagueMcp({
    actions,
    watchReading: createWatchReading({ actions, watchSources: createWatchSources() }),
    watchSources: { list: () => [] },
    events: createEventRuntime(),
    personActionContext: async () => ({ surface: "app", channel: "internal" }),
    resolvePerson: async () => null,
    systemRoot: ownRoot,
    projectsListAction: "vibe64.project.projects.list",
    projectsListScope: () => "",
    secureRequests: Object.freeze({}),
    logger: silentLogger
  });
  const doorApp = Fastify();
  registerMcpOAuthRoutes(doorApp, { store: door.store, endAccess: door.endAccess, handleMcp: door.handleMcp });
  const doorOrigin = await doorApp.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    try {
      await door.close();
      await doorApp.close();
    } finally {
      await rm(ownRoot, { recursive: true, force: true });
    }
  });
  const headers = (accessToken, extra = {}) => ({ authorization: `Bearer ${accessToken}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", ...extra });
  return {
    store: door.store,
    /** Opens an MCP session with a bearer token; its ID. */
    async open(accessToken) {
      const response = await fetch(`${doorOrigin}/mcp`, { method: "POST", headers: headers(accessToken),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
      assert.equal(response.status, 200);
      await response.body?.cancel();
      return response.headers.get("mcp-session-id");
    },
    /** The status the endpoint answers a ping on a session with: 404 when that session is not open. */
    async status(accessToken, sessionId) {
      const response = await fetch(`${doorOrigin}/mcp`, { method: "POST", headers: headers(accessToken, { "mcp-session-id": sessionId }),
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
      await response.body?.cancel();
      return response.status;
    }
  };
}

test("one grant or token keeps at most 8 open MCP connections: the oldest is closed for a ninth", async t => {
  const door = await ownDoor(t);
  const { token } = await door.store.createToken({ key: "user:eve", username: "eve", displayName: "Eve" }, "Eight at most");
  const sessions = [];
  for (let index = 0; index < 8; index += 1) sessions.push(await door.open(token));
  for (const sessionId of sessions) assert.equal(await door.status(token, sessionId), 200);
  sessions.push(await door.open(token));
  assert.equal(await door.status(token, sessions[0]), 404, "the oldest connection was closed");
  for (const sessionId of sessions.slice(1)) assert.equal(await door.status(token, sessionId), 200);
});

test("the editor keeps at most 200 open MCP connections: the oldest is closed for another", async t => {
  const door = await ownDoor(t);
  // Eight each for 25 people, then a 26th person's first connection.
  const people = Array.from({ length: 26 }, (_, index) => ({ key: `user:p${index}`, username: `p${index}`, displayName: `P${index}` }));
  const tokens = [];
  for (const person of people) tokens.push((await door.store.createToken(person, "Many")).token);
  const sessions = [];
  for (const token of tokens.slice(0, 25)) for (let index = 0; index < 8; index += 1) sessions.push(await door.open(token));
  assert.equal(await door.status(tokens[0], sessions[0]), 200, "all 200 are open");
  sessions.push(await door.open(tokens[25]));
  assert.equal(await door.status(tokens[0], sessions[0]), 404, "the oldest connection of the editor was closed");
  assert.equal(await door.status(tokens[0], sessions[1]), 200);
  assert.equal(await door.status(tokens[25], sessions.at(-1)), 200);
});
