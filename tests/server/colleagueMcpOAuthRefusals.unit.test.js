import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
import { registerMcpOAuthRoutes } from "../../packages/vibe64-colleague/src/server/mcp/mcpOAuth.js";

// The refusals of Colleague's MCP OAuth door that its main test (colleagueMcpOAuth.unit.test.js) does not send: each
// request here is one a client or an attacker may send, and each is refused with OAuth's own error, issuing nothing.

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

/** @param {Record<string, unknown>} [metadata] */
async function register(metadata = {}) {
  return fetch(`${origin}/oauth/register`, json({ client_name: "Tester", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...metadata }));
}

async function clientId() {
  return (await (await register()).json()).client_id;
}

/** An authorization request's answer, not followed. */
function authorize(values) {
  return fetch(`${origin}/oauth/authorize?${new URLSearchParams(values)}`, { redirect: "manual" });
}

/** The person approves `client`'s sign-in, whose challenge is `codeChallenge`: the code it issues. */
async function approvedCode(client, codeChallenge) {
  const response = await authorize({ response_type: "code", client_id: client, redirect_uri: REDIRECT, state: "s-1",
    code_challenge: codeChallenge, code_challenge_method: "S256" });
  assert.equal(response.status, 302);
  const requestId = new URL(response.headers.get("location"), origin).searchParams.get("request");
  return mcp.store.answerRequest(requestId, ada).code;
}

function exchange(client, code, codeVerifier) {
  return fetch(`${origin}/oauth/token`, form({ grant_type: "authorization_code", client_id: client, code,
    redirect_uri: REDIRECT, code_verifier: codeVerifier }));
}

/** A token answer's status and OAuth error, which carries no token. */
async function refusal(response) {
  const body = await response.json();
  assert.equal(body.access_token, undefined);
  assert.equal(body.refresh_token, undefined);
  return [response.status, body.error];
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-oauth-refusals-"));
  const actions = createActionCatalogue();
  mcp = createColleagueMcp({
    actions,
    watchReading: createWatchReading({ actions, watchSources: createWatchSources() }),
    watchSources: { list: () => [] },
    events: createEventRuntime(),
    personActionContext: async () => ({ surface: "app", channel: "internal" }),
    resolvePerson: async () => null,
    systemRoot: root,
    projectsListAction: "vibe64.project.projects.list",
    projectsListScope: () => "",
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

test("registration refuses more than ten redirects, and any grant but the code and refresh grants", async () => {
  const eleven = Array.from({ length: 11 }, (_, index) => `http://127.0.0.1:${41001 + index}/callback`);
  for (const [metadata, error, why] of [
    [{ redirect_uris: eleven }, "invalid_redirect_uri", "eleven redirects"],
    [{ redirect_uris: [] }, "invalid_redirect_uri", "no redirect"],
    [{ grant_types: ["authorization_code", "client_credentials"] }, "invalid_client_metadata", "a client credentials grant"],
    [{ grant_types: ["refresh_token"] }, "invalid_client_metadata", "no code grant"]
  ]) {
    const refused = await register(metadata);
    assert.equal(refused.status, 400, why);
    const body = await refused.json();
    assert.equal(body.error, error, why);
    assert.equal(body.client_id, undefined, why);
  }
});

test("authorize sends a request with no PKCE challenge, another response type or another server's resource back, opening no sign-in", async () => {
  const client = await clientId();
  const asked = { response_type: "code", client_id: client, redirect_uri: REDIRECT, state: "s-2",
    code_challenge: challenge(verifier()), code_challenge_method: "S256" };
  for (const [change, error] of [
    [{ code_challenge: "" }, "invalid_request"],
    [{ code_challenge_method: "" }, "invalid_request"],
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ resource: "https://other.example/mcp" }, "invalid_target"]
  ]) {
    const response = await authorize({ ...asked, ...change });
    assert.equal(response.status, 302, error);
    const back = new URL(response.headers.get("location"));
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT, "Refused back at the client's own address, never the person's page.");
    assert.equal(back.searchParams.get("error"), error);
    assert.equal(back.searchParams.get("state"), "s-2");
    assert.equal(back.searchParams.get("request"), null, "No sign-in waits for the person.");
  }
});

test("the token endpoint refuses an unknown client, another client's code, another grant type and a verifier of no PKCE shape", async () => {
  const [client, other] = [await clientId(), await clientId()];
  const goodVerifier = verifier();

  assert.deepEqual(await refusal(await exchange("v64c_nobody", "x", goodVerifier)), [401, "invalid_client"]);
  assert.deepEqual(await refusal(await exchange("", "x", goodVerifier)), [401, "invalid_client"]);
  assert.deepEqual(await refusal(await fetch(`${origin}/oauth/token`, form({ grant_type: "password", client_id: client,
    username: "ada", password: "x" }))), [400, "unsupported_grant_type"]);

  // A code another registered client intercepted is refused with its right verifier, and is spent: its own client
  // cannot use it after either.
  const intercepted = await approvedCode(client, challenge(goodVerifier));
  assert.deepEqual(await refusal(await exchange(other, intercepted, goodVerifier)), [400, "invalid_grant"]);
  assert.deepEqual(await refusal(await exchange(client, intercepted, goodVerifier)), [400, "invalid_grant"]);

  // RFC 7636: a verifier is 43 to 128 unreserved characters. One outside that, matching its challenge, is refused.
  for (const shapeless of ["a".repeat(42), "a".repeat(129), `${"a".repeat(42)} `, `${"a".repeat(42)}/`]) {
    const issued = await approvedCode(client, challenge(shapeless));
    assert.deepEqual(await refusal(await exchange(client, issued, shapeless)), [400, "invalid_grant"], shapeless);
  }

  const kept = await approvedCode(client, challenge(goodVerifier));
  const accepted = await exchange(client, kept, goodVerifier);
  assert.equal(accepted.status, 200, "A code exchanged by its own client with its verifier still signs in.");
  assert.match((await accepted.json()).access_token, /^v64at_/u);
});
