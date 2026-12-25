import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { connect as netConnect } from "node:net";
import test from "node:test";
import { WebSocket } from "ws";

import {
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { MCP_PUBLIC_PATHS } from "@local/vibe64-colleague/server/mcp";
import { startServer } from "../../server.js";
import { ownEditorRoots } from "../fixtures/ownEditorRoots.js";
import {
  LOCAL_ACCESS_HEADER,
  LOCAL_ACCESS_QUERY_PARAMETER,
  LOCAL_ACCESS_TOKEN_ENV,
  localAccessCookieName,
  localAccessTokenForStart,
  resolveLocalAccessToken
} from "../../server/lib/localAccess.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

async function upgradeStatus(url, headers = {}) {
  const socket = new WebSocket(url, { headers });
  // Ending a refused handshake reports an error; the status is the outcome.
  socket.on("error", () => {});
  const [outcome] = await Promise.race([
    once(socket, "open").then(() => ["open"]),
    once(socket, "unexpected-response").then(([, response]) => [response.statusCode])
  ]);
  socket.terminate();
  return outcome;
}

test("a TCP server lets in only requests that carry this start's access key", async (t) => {
  const previousToken = process.env[LOCAL_ACCESS_TOKEN_ENV];
  delete process.env[LOCAL_ACCESS_TOKEN_ENV];
  const app = await startServer({ ...await ownEditorRoots(t), host: "127.0.0.1", port: 0, strictPort: false });
  try {
    const startUrl = new URL(app.vibe64Url);
    const token = startUrl.searchParams.get(LOCAL_ACCESS_QUERY_PARAMETER);
    assert.ok(token && token.length >= 32, "the printed address carries the key");
    const origin = startUrl.origin;
    const cookieName = localAccessCookieName(app.vibe64Listen.port);

    // Another local process or account: loopback, but no key.
    const refused = await fetch(`${origin}/app`, { redirect: "manual" });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).errors[0].code, "vibe64_local_access_required");
    // A browser opening the address without the key (a bookmark, a restarted browser) reads a page, not JSON.
    const browser = await fetch(`${origin}/app`, { headers: { accept: "text/html,application/xhtml+xml" }, redirect: "manual" });
    assert.equal(browser.status, 403);
    assert.match(browser.headers.get("content-type"), /^text\/html/u);
    const browserPage = await browser.text();
    assert.match(browserPage, /Open Vibe64 from the address it printed when it started\./u);
    assert.doesNotMatch(browserPage, /vibe64_local_access_required|"ok"/u);
    assert.equal((await fetch(`${origin}/api/anything`, { headers: { accept: "application/json" } })).status, 403);
    const wrongKey = await fetch(`${origin}/app`, { headers: { cookie: `${cookieName}=${"x".repeat(token.length)}` }, redirect: "manual" });
    assert.equal(wrongKey.status, 403);
    assert.equal((await fetch(`${origin}/api/health`)).status, 200, "health stays open for start-up checks");

    // A request target that is no address (`//` names a host but no address; a port past 65535) is refused, before the
    // key is looked at, and the editor keeps serving: any local process could otherwise end it with one request line.
    for (const target of ["//", "http://a:99999/", `//?${LOCAL_ACCESS_QUERY_PARAMETER}=${token}`]) {
      const answer = await rawExchange(app.vibe64Listen.port, `GET ${target} HTTP/1.1`);
      assert.match(answer, /^HTTP\/1\.1 400 /u, target);
      assert.match(answer, /"code":"vibe64_request_address_invalid"/u, target);
    }
    assert.equal((await fetch(`${origin}/api/health`)).status, 200, "the editor still serves after them");

    // The browser opens the printed address once and keeps the cookie.
    const opened = await fetch(app.vibe64Url, { redirect: "manual" });
    assert.equal(opened.status, 302);
    assert.equal(opened.headers.get("location"), "/app");
    assert.match(opened.headers.get("set-cookie"), new RegExp(`^${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax$`, "u"));
    const withCookie = await fetch(`${origin}/app`, { headers: { cookie: `${cookieName}=${token}` }, redirect: "manual" });
    assert.doesNotMatch(await withCookie.text(), /vibe64_local_access_required/u);
    const withHeader = await fetch(`${origin}/app`, { headers: { [LOCAL_ACCESS_HEADER]: token }, redirect: "manual" });
    assert.doesNotMatch(await withHeader.text(), /vibe64_local_access_required/u);

    // Terminal and realtime sockets need the key as well.
    const socketUrl = `ws://127.0.0.1:${app.vibe64Listen.port}/socket.io/?EIO=4&transport=websocket`;
    assert.equal(await upgradeStatus(socketUrl), 403);
    assert.equal(await upgradeStatus(socketUrl, { cookie: `${cookieName}=${token}` }), "open");
  } finally {
    await app.close();
    if (previousToken == null) delete process.env[LOCAL_ACCESS_TOKEN_ENV];
    else process.env[LOCAL_ACCESS_TOKEN_ENV] = previousToken;
  }
});

/** The answer to one request sent byte for byte as written, its request line first, as any local process can send it. */
async function rawExchange(port, requestLine) {
  const socket = netConnect({ host: "127.0.0.1", port });
  await once(socket, "connect");
  socket.end(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  let answer = "";
  socket.setEncoding("utf8");
  for await (const chunk of socket) answer += chunk;
  return answer;
}

/** The status of a request whose path reaches the server exactly as given, never normalised as fetch does. */
async function rawRequestStatus(port, requestPath, method = "GET") {
  const request = http.request({ host: "127.0.0.1", port, path: requestPath, method });
  request.end();
  const [response] = await once(request, "response");
  response.resume();
  return response.statusCode;
}

// An outside agent (Claude Code's `claude mcp add`) brings no cookie and no header: Colleague's MCP door and its OAuth
// paths carry their own authority (a bearer token, a registration, a code and its verifier), as a host's gate knows.
test("the local access gate lets an outside agent reach Colleague's MCP door and its sign-in without the key", async (t) => {
  const previousToken = process.env[LOCAL_ACCESS_TOKEN_ENV];
  delete process.env[LOCAL_ACCESS_TOKEN_ENV];
  const app = await startServer({ ...await ownEditorRoots(t), host: "127.0.0.1", port: 0, strictPort: false });
  try {
    const { origin } = new URL(app.vibe64Url);
    const { port } = app.vibe64Listen;
    for (const path of MCP_PUBLIC_PATHS) {
      const response = await fetch(`${origin}${path}`, { redirect: "manual" });
      assert.doesNotMatch(await response.text(), /vibe64_local_access_required/u, path);
    }
    const mcp = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
    assert.equal(mcp.status, 401, "the door itself asks for a token");
    assert.match(mcp.headers.get("www-authenticate"), /resource_metadata=/u);
    // Everything else still needs the key, however its path is written.
    assert.equal(await rawRequestStatus(port, "/api/vibe64/colleague/agents"), 403);
    assert.equal(await rawRequestStatus(port, "/api/vibe64/x/../../../mcp", "POST"), 403);
    assert.equal(await rawRequestStatus(port, "/mcp/../api/vibe64/colleague/agents"), 403);
    assert.equal(await rawRequestStatus(port, "/x/../api/health"), 403);
  } finally {
    await app.close();
    if (previousToken == null) delete process.env[LOCAL_ACCESS_TOKEN_ENV];
    else process.env[LOCAL_ACCESS_TOKEN_ENV] = previousToken;
  }
});

test("each start makes a new key unless a long enough one is configured", () => {
  const first = resolveLocalAccessToken({ env: {} });
  assert.notEqual(resolveLocalAccessToken({ env: {} }), first);
  const configured = "k".repeat(40);
  assert.equal(resolveLocalAccessToken({ env: { [LOCAL_ACCESS_TOKEN_ENV]: configured } }), configured);
  assert.throws(() => resolveLocalAccessToken({ env: { [LOCAL_ACCESS_TOKEN_ENV]: "1" } }), { code: "vibe64_local_access_token_invalid" });
});

test("only a local editor on a TCP port needs a start's access key", () => {
  const tcp = { transport: "tcp" };
  const local = { local: true };
  assert.ok(localAccessTokenForStart({ env: {}, listenTarget: tcp, runtimeProfile: local }).length >= 32);
  assert.equal(localAccessTokenForStart({ env: {}, listenTarget: { transport: "socket" }, runtimeProfile: local }), "");
  // A host that signs its people in serves them through its own proxy.
  assert.equal(localAccessTokenForStart({ env: {}, listenTarget: tcp, runtimeProfile: { local: false } }), "");
  assert.equal(localAccessTokenForStart({ env: {}, listenTarget: tcp, required: false, runtimeProfile: local }), "");
});

// PORT=0 asks the system for a free port, so a caller that starts Vibe64 reads the one it bound from what it reports,
// never choosing one first that another process may take before the server binds it.
test("a server told to listen on port 0 reports the port it bound, in its address and its listen record", async (t) => {
  const previousToken = process.env[LOCAL_ACCESS_TOKEN_ENV];
  delete process.env[LOCAL_ACCESS_TOKEN_ENV];
  const app = await startServer({ ...await ownEditorRoots(t), host: "127.0.0.1", port: 0, strictPort: true });
  try {
    const bound = app.server.address().port;
    assert.notEqual(bound, 0);
    assert.equal(app.vibe64Listen.port, bound);
    assert.equal(Number(new URL(app.vibe64Url).port), bound);
  } finally {
    await app.close();
    if (previousToken === undefined) delete process.env[LOCAL_ACCESS_TOKEN_ENV];
    else process.env[LOCAL_ACCESS_TOKEN_ENV] = previousToken;
  }
});
