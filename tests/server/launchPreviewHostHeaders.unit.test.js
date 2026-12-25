import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";

import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import {
  applyHostRequestHeaders,
  assertPreviewLaunchHost,
  hostLaunchEnvironment,
  hostRequestHeaders
} from "../../packages/vibe64-terminals/src/server/previewLaunchHost.js";

// A host's headers on a Preview's forwarded requests (previewLaunchHost.js): the proxy sets them only on what passed
// its access check, and a browser can never send a value of its own under their names, since an app behind the Preview
// may trust them as the proxy's word.
const HEADER = "x-host-preview-proof";

/** A stand-in app that records each request's and upgrade's headers. */
async function withApp(t) {
  const seen = [];
  const app = createServer((request, response) => {
    seen.push({ kind: "request", url: request.url, headers: request.headers });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  app.on("upgrade", (request, socket) => {
    seen.push({ kind: "upgrade", url: request.url, headers: request.headers });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }));
  return { origin: `http://127.0.0.1:${app.address().port}`, seen };
}

/** An upgrade through the Preview: resolves once the app's answer comes back, whichever it is. */
function upgrade(href, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(href, { headers: { connection: "Upgrade", upgrade: "websocket", ...headers } });
    request.once("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.once("response", (response) => { response.resume(); resolve(response.statusCode); });
    request.once("error", reject);
    request.end();
  });
}

/** The Preview's address `href` (its access token in its query) at `pathname`. */
function at(href, pathname) {
  const url = new URL(href);
  url.pathname = pathname;
  return url;
}

/** A host whose headers for each project are `headers[projectSlug]`, recording what it was asked. */
function host(headers) {
  const asked = [];
  return {
    asked,
    environment: async () => ({}),
    requestHeaders: async (preview) => {
      asked.push(preview);
      return headers[preview.projectSlug] || {};
    },
    ended: async () => {}
  };
}

test("a Preview proxy sets its host's headers on every request and upgrade it forwards, over the browser's own", async (t) => {
  const app = await withApp(t);
  const previewHost = host({ shop: { [HEADER]: "host-value" }, blog: { [HEADER]: "" } });
  const registry = createLaunchPreviewProxyRegistry({ env: process.env, previewLaunchHost: previewHost });
  t.after(() => registry.closeAll());

  const shop = await registry.ensure({ sessionId: "s1", projectScope: "project:shop", targetHref: `${app.origin}/` });
  assert.deepEqual(previewHost.asked, [{ projectSlug: "shop", sessionId: "s1" }]);
  for (const sent of [{}, { [HEADER]: "browser-value" }, { "X-Host-Preview-Proof": "browser-value" }]) {
    assert.equal((await fetch(at(shop.href, "/api/one"), { headers: sent })).status, 200);
    assert.equal(app.seen.at(-1).headers[HEADER], "host-value", JSON.stringify(sent));
    assert.equal(await upgrade(at(shop.href, "/hmr"), sent), 101);
    assert.equal(app.seen.at(-1).kind, "upgrade");
    assert.equal(app.seen.at(-1).headers[HEADER], "host-value", JSON.stringify(sent));
  }

  // An empty value: the host owns the name but has nothing to send, so the browser's value is removed.
  const blog = await registry.ensure({ sessionId: "s2", projectScope: "project:blog", targetHref: `${app.origin}/` });
  await fetch(at(blog.href, "/api/two"), { headers: { [HEADER]: "browser-value" } });
  assert.equal(app.seen.at(-1).headers[HEADER], undefined);
  assert.equal(await upgrade(at(blog.href, "/hmr"), { [HEADER]: "browser-value" }), 101);
  assert.equal(app.seen.at(-1).headers[HEADER], undefined);

  // A request the access check refuses reaches no app, whatever it sends.
  const seen = app.seen.length;
  const tokenless = at(shop.href, "/api/one");
  tokenless.search = "";
  assert.equal((await fetch(tokenless, { headers: { [HEADER]: "host-value" } })).status, 403);
  assert.equal(app.seen.length, seen);
});

test("a host's environment and headers are plain names and one-line values, and a host part names every operation", () => {
  assert.deepEqual(hostLaunchEnvironment({ HOST_VALUE: "x" }), { HOST_VALUE: "x" });
  assert.throws(() => hostLaunchEnvironment({ "bad name": "x" }), /names bad name/u);
  assert.throws(() => hostLaunchEnvironment({ HOST_VALUE: 1 }), /no text value/u);
  assert.deepEqual(hostRequestHeaders({ "X-Proof": "v", "x-empty": "" }), { "x-proof": "v", "x-empty": "" });
  assert.throws(() => hostRequestHeaders({ "x-proof": "two\r\nlines" }), /not a plain header/u);
  assert.throws(() => hostRequestHeaders({ "bad header": "v" }), /not a plain header/u);
  assert.deepEqual(applyHostRequestHeaders({ "X-Proof": "browser", other: "kept" }, { "x-proof": "host" }), { other: "kept", "x-proof": "host" });
  assert.throws(() => assertPreviewLaunchHost({ environment: async () => ({}) }), /needs requestHeaders, ended/u);
  assert.doesNotThrow(() => assertPreviewLaunchHost(null));
});
