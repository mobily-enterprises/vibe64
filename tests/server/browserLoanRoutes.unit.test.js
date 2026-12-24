// The browser loan's actions, routes and the extension's socket: never tools, project or workspace operations whose
// lender policy decides who lends; the socket address Lend answers; and the
// socket route, which admits only the extension's origin and which the local editor's access gate leaves to that check.
// The socket server is the editor's, with its frame limit, which ends a loan whose browser sends a larger frame.
// browserLoan.unit.test.js covers what the loan itself answers, browserLoanRelay.unit.test.js the relay.
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WebSocket } from "ws";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { NOT_A_TOOL, PROJECT_OPERATION, WORKSPACE_OPERATION } from "@local/vibe64-core/server/actionContext";
import { BROWSER_LOAN_ACTIONS, createBrowserLoanActions, createBrowserLoanOperations } from "@local/vibe64-browser-loan/server/actions";
import { createLocalLenderPolicy } from "@local/vibe64-browser-loan/server/lender-policy";
import { createBrowserLoan } from "@local/vibe64-browser-loan/server/loan";
import { createBrowserLoanRelay } from "@local/vibe64-browser-loan/server/relay";
import { registerBrowserLoanSocketRoute } from "@local/vibe64-browser-loan/server/routes";
import { BROWSER_LOAN_SOCKET_PATH } from "@local/vibe64-browser-loan/shared";

import { EXTENSION_IDS, MAX_FRAME_BYTES } from "../../packages/vibe64-browser-loan/extension/protocol.js";
import { EDITOR_WEBSOCKET_OPTIONS } from "../../server/lib/editorSockets.js";
import { localAccessCookieName, requireLocalAccessToken } from "../../server/lib/localAccess.js";

const EDITOR = "acme.example.studio";
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_IDS[0]}`;
const SESSION = "2026-12-03_10-41-53";
const ORIGIN_REFUSAL = Object.freeze({ ok: false, code: "vibe64_browser_origin_refused", error: "Only the Vibe64 extension opens this socket." });

// The relay as the editor makes it: only its admission is used here; accept records what reached it.
function relayAdmission(t) {
  const browserLoan = createBrowserLoan({ lenderPolicy: createLocalLenderPolicy({ localhostCheckBypassed: false }), publish: () => {} });
  const relay = createBrowserLoanRelay({ browserLoan, extensionIds: EXTENSION_IDS, ops: [], protocolVersion: 1,
    siteLists: async () => ({ allow: [], block: [], askBeforeNewSites: true }), logger: { warn() {} } });
  t.after(() => relay.close());
  return relay.admits;
}

/** The socket route on Fastify with the editor's WebSocket plugin, beside another of the editor's sockets. */
async function socketApp(t, accepted) {
  const app = Fastify({ logger: false });
  // Both ends of an open socket go at once: a closing handshake would wait on a timer.
  t.after(async () => {
    for (const client of app.websocketServer?.clients || []) client.terminate();
    await app.close();
  });
  await app.register(fastifyWebsocket, EDITOR_WEBSOCKET_OPTIONS);
  registerBrowserLoanSocketRoute(app, { relay: { admits: relayAdmission(t), accept: (socket, connection) => accepted.push(connection) } });
  app.get("/api/vibe64/other-socket", { websocket: true }, () => {});
  await app.ready();
  return app;
}

// How long an upgrade may go unanswered before its helper fails saying so (a gate that answers does so at once).
const UPGRADE_ANSWER_MS = 5000;

/** The status of a real upgrade: "open", or the status code of its refusal. */
async function upgradeStatus(url, headers = {}) {
  const socket = new WebSocket(url, { headers });
  // Ending a refused handshake reports an error; the status is the outcome.
  socket.on("error", () => {});
  const signal = AbortSignal.timeout(UPGRADE_ANSWER_MS);
  try {
    const [outcome] = await Promise.race([
      once(socket, "open", { signal }).then(() => ["open"]),
      once(socket, "unexpected-response", { signal }).then(([, response]) => [response.statusCode])
    ]);
    return outcome;
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`The upgrade of ${url} was not answered within ${UPGRADE_ANSWER_MS} ms.`);
    throw error;
  } finally {
    socket.terminate();
  }
}

test("the loan's actions are never tools: its banner, Lend and Stop are the project's, and the lender policy decides who lends", () => {
  const actions = Object.fromEntries(createBrowserLoanActions({ browserExtensionDownload: {}, browserLoan: {}, browserLoanOperations: {}, browserSiteLists: {} })
    .map((action) => [action.id, action]));
  assert.deepEqual(Object.keys(actions).sort(), Object.values(BROWSER_LOAN_ACTIONS).sort());
  for (const id of Object.keys(actions)) assert.match(id, /^vibe64\.browser-loan\./u);
  assert.deepEqual(actions[BROWSER_LOAN_ACTIONS.STATUS].extensions, { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION });
  assert.deepEqual(actions[BROWSER_LOAN_ACTIONS.LEND].extensions, { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION });
  assert.deepEqual(actions[BROWSER_LOAN_ACTIONS.STOP].extensions, { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION });
  for (const id of [BROWSER_LOAN_ACTIONS.CURRENT, BROWSER_LOAN_ACTIONS.SITE_LISTS, BROWSER_LOAN_ACTIONS.SITE_LISTS_WRITE,
    BROWSER_LOAN_ACTIONS.EXTENSION_DOWNLOAD]) {
    assert.deepEqual(actions[id].extensions, { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION }, id);
  }
});

test("Lend takes whole minutes or until-stopped, and the site lists their asking switch as a true boolean", async () => {
  const actions = createActionCatalogue();
  actions.register({ contributorId: "browser-loan", domain: "vibe64-browser-loan", actions: createBrowserLoanActions({
    browserExtensionDownload: {},
    browserLoan: {},
    browserLoanOperations: { lend: async (input) => input },
    browserSiteLists: { write: async (input) => input }
  }) });
  const run = (actionId, input) => actions.execute({ actionId, input, context: { channel: "internal", surface: "app" } });
  const lend = (minutes) => run(BROWSER_LOAN_ACTIONS.LEND, { projectSlug: "shop", sessionId: SESSION, minutes });
  assert.equal((await lend(15)).minutes, 15);
  assert.equal((await lend("until-stopped")).minutes, "until-stopped", "the loan checks it against the lender policy");
  for (const minutes of ["15", "forever", 1.5]) {
    await assert.rejects(lend(minutes), { code: "ACTION_VALIDATION_FAILED" }, String(minutes));
  }
  const write = (lists) => run(BROWSER_LOAN_ACTIONS.SITE_LISTS_WRITE, { allow: ["shop.example"], block: [], ...lists });
  assert.deepEqual(await write({ askBeforeNewSites: true }), { allow: ["shop.example"], block: [], askBeforeNewSites: true });
  assert.equal((await write({ askBeforeNewSites: false })).askBeforeNewSites, false);
  await assert.rejects(write({ askBeforeNewSites: "no" }), { code: "ACTION_VALIDATION_FAILED" });
  // The switch is required as the lists are: a write without it would otherwise change a saved setting.
  await assert.rejects(write({}), { code: "ACTION_VALIDATION_FAILED" });
});

test("status, Lend and Stop take only a session id by public's session rule", async () => {
  const actions = createActionCatalogue();
  const reached = [];
  const echo = async (input) => {
    reached.push(input.sessionId);
    return input;
  };
  actions.register({ contributorId: "browser-loan", domain: "vibe64-browser-loan", actions: createBrowserLoanActions({
    browserExtensionDownload: {},
    browserLoan: { status: echo, stop: echo },
    browserLoanOperations: { lend: echo },
    browserSiteLists: {}
  }) });
  const run = (actionId, input) => actions.execute({ actionId, input, context: { channel: "internal", surface: "app" } });
  for (const [actionId, extra] of [[BROWSER_LOAN_ACTIONS.STATUS, {}], [BROWSER_LOAN_ACTIONS.LEND, { minutes: 15 }],
    [BROWSER_LOAN_ACTIONS.STOP, {}]]) {
    for (const sessionId of ["../x", "a/b", "-leading", "x".repeat(129)]) {
      await assert.rejects(run(actionId, { projectSlug: "shop", sessionId, ...extra }), { code: "ACTION_VALIDATION_FAILED" },
        `${actionId} ${sessionId}`);
    }
    assert.equal((await run(actionId, { projectSlug: "shop", sessionId: SESSION, ...extra })).sessionId, SESSION);
  }
  assert.deepEqual(reached, [SESSION, SESSION, SESSION]);
});

test("Lend answers ws:// only to a plain-HTTP request from a loopback host, else wss://", async () => {
  const operations = createBrowserLoanOperations({
    browserLoan: { lend: async () => ({ loan: { active: true }, pairingCode: "code" }) },
    lenderPolicy: createLocalLenderPolicy({ localhostCheckBypassed: false })
  });
  const socketFor = async (request) => (await operations.lend({ projectSlug: "shop", sessionId: SESSION, minutes: 15 },
    { requestMeta: { request: { headers: {}, ...request } } })).socketUrl;
  const path = BROWSER_LOAN_SOCKET_PATH;
  assert.equal(path, "/api/vibe64/browser-loan/socket");
  assert.equal(await socketFor({ host: EDITOR, protocol: "https" }), `wss://${EDITOR}${path}`);
  assert.equal(await socketFor({ host: EDITOR, protocol: "http" }), `wss://${EDITOR}${path}`, "not loopback");
  assert.equal(await socketFor({ host: "127.0.0.1:4000", protocol: "http" }), `ws://127.0.0.1:4000${path}`);
  assert.equal(await socketFor({ host: "localhost:3000", protocol: "http" }), `ws://localhost:3000${path}`);
  assert.equal(await socketFor({ host: "[::1]:3000", protocol: "http" }), `ws://[::1]:3000${path}`);
  assert.equal(await socketFor({ headers: { host: "localhost:3000" }, protocol: "http" }), `ws://localhost:3000${path}`);
  assert.equal(await socketFor({ host: "127.0.0.1:4000", protocol: "https" }), `wss://127.0.0.1:4000${path}`);
  // Behind a trusted edge that ended TLS, Fastify's protocol is the edge's X-Forwarded-Proto (server.js trustProxy).
  assert.equal(await socketFor({ host: "localhost:3000", protocol: "https", headers: { "x-forwarded-proto": "https" } }),
    `wss://localhost:3000${path}`, "behind an edge that ended TLS");
});

test("Lend answers the code with this editor's socket address and the extension's IDs; Colleague can't lend or read where it is", async () => {
  const lent = [];
  const lenderPolicy = createLocalLenderPolicy({ localhostCheckBypassed: false });
  const browserLoan = createBrowserLoan({ lenderPolicy, publish: () => {} });
  const operations = createBrowserLoanOperations({ browserLoan: {
    ...browserLoan,
    async lend(input, context) {
      const answer = await browserLoan.lend(input, context);
      lent.push(input);
      return answer;
    }
  }, lenderPolicy });
  const request = { host: "127.0.0.1:3000", ip: "127.0.0.1", protocol: "http",
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" } };
  const colleague = { colleague: {}, requestMeta: { request } };
  await assert.rejects(operations.lend({ projectSlug: "shop", sessionId: SESSION, minutes: 15 }, colleague),
    { code: "vibe64_browser_owner_page_required" });
  await assert.rejects(operations.current({}, colleague), { code: "vibe64_browser_owner_page_required" });
  await assert.rejects(operations.lend({ projectSlug: "shop", sessionId: SESSION, minutes: 15 },
    { requestMeta: { request: { headers: { host: "evil/path" } } } }), { code: "vibe64_browser_host_unknown" });
  assert.equal(lent.length, 0, "no loan for Colleague, nor without an address the extension can reach");

  const answer = await operations.lend({ projectSlug: "shop", sessionId: SESSION, minutes: 15 }, { requestMeta: { request } });
  assert.equal(answer.socketUrl, `ws://127.0.0.1:3000${BROWSER_LOAN_SOCKET_PATH}`);
  assert.deepEqual(answer.extensionIds, [...EXTENSION_IDS]);
  assert.equal(typeof answer.pairingCode, "string");
  assert.equal(answer.loan.active, true);
  assert.equal((await operations.current({}, { requestMeta: { request } })).active, true, "the lender sees where it is");
  await browserLoan.stop({ projectSlug: "shop", sessionId: SESSION }, { requestMeta: { request } });
});

// Moved from the host's relay test, whose sign-in gate left this one path to the route's check.
test("the socket route refuses another origin with 403 before any upgrade, and lets the extension's reach the relay", async (t) => {
  const accepted = [];
  const app = await socketApp(t, accepted);
  const outsider = { origin: "https://evil.example", host: EDITOR };
  const refused = await app.inject({ method: "GET", url: BROWSER_LOAN_SOCKET_PATH, headers: outsider });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.deepEqual(refused.json(), ORIGIN_REFUSAL);
  await assert.rejects(app.injectWS(BROWSER_LOAN_SOCKET_PATH, { headers: outsider }), /Unexpected server response: 403/u);
  assert.deepEqual(accepted, []);

  const socket = await app.injectWS(BROWSER_LOAN_SOCKET_PATH, { headers: { origin: EXTENSION_ORIGIN, host: EDITOR } });
  socket.terminate();
  assert.deepEqual(accepted, [{ workspace: EDITOR }], "the extension's socket reaches the relay without a sign-in");
});

test("the local access gate lets the extension's upgrade to the socket through without the page's key, and no other", async (t) => {
  const accepted = [];
  const app = await socketApp(t, accepted);
  const token = "k".repeat(40);
  requireLocalAccessToken(app.server, { token });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address();
  const base = `ws://127.0.0.1:${port}`;

  assert.equal(await upgradeStatus(`${base}${BROWSER_LOAN_SOCKET_PATH}`, { origin: EXTENSION_ORIGIN }), "open");
  assert.deepEqual(accepted, [{ workspace: `127.0.0.1:${port}` }], "the relay has it");
  assert.equal(await upgradeStatus(`${base}${BROWSER_LOAN_SOCKET_PATH}`, { origin: "https://evil.example" }), 403,
    "the route still checks the origin");
  assert.equal(await upgradeStatus(`${base}/api/vibe64/other-socket`, { origin: EXTENSION_ORIGIN }), 403,
    "every other upgrade still needs the key");
  assert.equal(await upgradeStatus(`${base}/api/vibe64/other-socket?path=${BROWSER_LOAN_SOCKET_PATH}`, { origin: EXTENSION_ORIGIN }), 403);
  assert.equal(await upgradeStatus(`${base}/api/vibe64/other-socket`, { cookie: `${localAccessCookieName(port)}=${token}` }), "open");
  assert.equal(accepted.length, 1);

  // The path is compared as sent: nothing that is not exactly the socket's address, however a router might read it,
  // passes without the key.
  for (const variant of [`${BROWSER_LOAN_SOCKET_PATH}/`, `${BROWSER_LOAN_SOCKET_PATH}/../../other-socket`,
    BROWSER_LOAN_SOCKET_PATH.replace("/socket", "%2Fsocket"), BROWSER_LOAN_SOCKET_PATH.replace("socket", "Socket"),
    `/${BROWSER_LOAN_SOCKET_PATH}`, `http://127.0.0.1:${port}${BROWSER_LOAN_SOCKET_PATH}`]) {
    assert.equal(await rawUpgradeStatus(port, variant), 403, variant);
  }
  assert.equal(await rawUpgradeStatus(port, `${BROWSER_LOAN_SOCKET_PATH}?x=1`), 101, "a query leaves the path itself");
  assert.equal(accepted.length, 2);
});

test("a frame over the editor's 1 MiB closes the lent browser's socket and ends the loan as disconnected", async (t) => {
  // The Program's limit, written out, so the server is held to it whatever its options say.
  const limit = 1024 * 1024;
  assert.ok(MAX_FRAME_BYTES < limit, "the extension's largest frame fits under the editor's limit");
  const browserLoan = createBrowserLoan({ lenderPolicy: createLocalLenderPolicy({ localhostCheckBypassed: false }), publish: () => {} });
  const relay = createBrowserLoanRelay({ browserLoan, extensionIds: EXTENSION_IDS, ops: [], protocolVersion: 1,
    siteLists: async () => ({ allow: [], block: [], askBeforeNewSites: true }), logger: { warn() {} } });
  const app = Fastify({ logger: false });
  t.after(async () => {
    relay.close();
    for (const client of app.websocketServer?.clients || []) client.terminate();
    await app.close();
  });
  await app.register(fastifyWebsocket, EDITOR_WEBSOCKET_OPTIONS);
  registerBrowserLoanSocketRoute(app, { relay });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const host = `127.0.0.1:${app.server.address().port}`;
  const request = { host, ip: "127.0.0.1", protocol: "http", headers: { host, origin: `http://${host}` } };
  const { pairingCode } = await browserLoan.lend({ projectSlug: "shop", sessionId: SESSION, minutes: 15 }, { requestMeta: { request } });
  const ended = new Promise((resolve) => browserLoan.onEnd((loan, lastEnd) => resolve(lastEnd)));

  const socket = new WebSocket(`ws://${host}${BROWSER_LOAN_SOCKET_PATH}`, { headers: { origin: EXTENSION_ORIGIN } });
  t.after(() => socket.terminate());
  // The server closes with 1009 once it has refused the frame; when the socket resets before that close frame
  // arrives, ws reports the reset as a close with 1006 and no 'error' (its socketOnError only destroys the socket).
  const closed = once(socket, "close").then(([code]) => code);
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "hello", code: pairingCode, version: "1.0.0" }));
  const [ready] = await once(socket, "message");
  assert.equal(JSON.parse(String(ready)).type, "ready");

  // A frame the server takes is followed by the pong to the ping sent after it; one it refuses ends the loan instead.
  const sendThenPing = (bytes) => {
    socket.send("x".repeat(bytes));
    socket.ping();
    return Promise.race([once(socket, "pong").then(() => "answered"), ended.then(({ reason }) => reason)]);
  };
  // A frame of exactly 1 MiB is taken (and, not being JSON, ignored).
  assert.equal(await sendThenPing(limit), "answered", "a frame at the limit keeps the loan");
  assert.equal(browserLoan.current().connected, true);
  assert.equal(await sendThenPing(limit + 1), "disconnected");
  const code = await closed;
  assert.ok([1006, 1009].includes(code), `the socket closed (${code}): 1009, or a reset before the close frame arrived`);
  assert.equal(browserLoan.current(), null);
});

/** The status an upgrade written byte for byte gets: its path reaches the server exactly as given, never normalised. */
async function rawUpgradeStatus(port, requestPath) {
  const socket = net.connect({ host: "127.0.0.1", port });
  const signal = AbortSignal.timeout(UPGRADE_ANSWER_MS);
  try {
    await once(socket, "connect", { signal });
    socket.write([`GET ${requestPath} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13", `Origin: ${EXTENSION_ORIGIN}`, "", ""].join("\r\n"));
    const [chunk] = await once(socket, "data", { signal });
    return Number(/^HTTP\/1\.1 (\d{3})/u.exec(String(chunk))?.[1]);
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`The upgrade of ${requestPath} was not answered within ${UPGRADE_ANSWER_MS} ms.`);
    throw error;
  } finally {
    socket.destroy();
  }
}
