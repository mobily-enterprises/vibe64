import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { createServer } from "../../server.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = `editor-trusted-proxies-${process.pid}`;

// mobilynet's edge connects to a machine from its host's bridge address, which mobilynet names to every app it runs in
// MOBILYNET_EDGE_ADDRESSES. While TRUSTED_PROXIES is unset the editor believes loopback and those addresses (JSKIT's
// resolveTrustedProxies), so request.ip, and every limit counted by it, is the visitor behind the edge.
const EDGE = "10.64.3.1";
const VISITOR = "198.51.100.7";
// An address that is neither loopback nor the edge: a request that reached the machine some other way.
const ELSEWHERE = "192.0.2.9";
const PROXY_SETTINGS = Object.freeze(["TRUSTED_PROXIES", "MOBILYNET_EDGE_ADDRESSES"]);
// Each editor's folder, which its test's end removes whole.
const editorRoots = [];
const COMPOSED = Object.freeze({
  authRequired: false,
  local: false,
  mode: "composed",
  projectCatalogEnabled: true,
  singleTargetRoot: ""
});

/**
 * The editor's server, created with these proxy settings in its environment and none of the shell's, as a host starts
 * it, with a route of its own that answers the address it takes the request to come from.
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string>} settings
 */
async function editorWith(t, settings) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-editor-proxies-"));
  editorRoots.push(root);
  const before = Object.fromEntries(PROXY_SETTINGS.map((name) => [name, process.env[name]]));
  let app = null;
  // One hook, in this order: the editor writes its run's record below its folder until it has stopped.
  t.after(async () => {
    await app?.close();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  for (const name of PROXY_SETTINGS) delete process.env[name];
  Object.assign(process.env, settings);
  app = await createServer({
    logLevel: "silent",
    projectsRoot: path.join(root, "projects"),
    runtimeProfile: COMPOSED,
    systemRoot: path.join(root, "state")
  });
  app.get("/api/trust-proof/ip", (request) => ({ ip: request.ip }));
  return app;
}

/** The address the editor takes a request from `peer`, naming `forwardedFor` in X-Forwarded-For, to come from. */
async function ipOf(app, peer, forwardedFor) {
  const response = await app.inject({
    headers: { "x-forwarded-for": forwardedFor },
    method: "GET",
    remoteAddress: peer,
    url: "/api/trust-proof/ip"
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().ip;
}

test("with TRUSTED_PROXIES unset the editor believes the edge MOBILYNET_EDGE_ADDRESSES names, beside loopback", async (t) => {
  const app = await editorWith(t, { MOBILYNET_EDGE_ADDRESSES: EDGE });
  // Through the edge: the visitor, whatever address the visitor claimed before it.
  assert.equal(await ipOf(app, EDGE, VISITOR), VISITOR);
  assert.equal(await ipOf(app, EDGE, `203.0.113.5, ${VISITOR}`), VISITOR);
  // A proxy on the editor's own machine in front of the edge's hop: both believed.
  assert.equal(await ipOf(app, "127.0.0.1", `${VISITOR}, ${EDGE}`), VISITOR);
  // A request that reached the machine without the edge is its own client, whatever it names.
  assert.equal(await ipOf(app, ELSEWHERE, VISITOR), ELSEWHERE);
});

test("without MOBILYNET_EDGE_ADDRESSES or TRUSTED_PROXIES the editor believes loopback alone", async (t) => {
  const app = await editorWith(t, {});
  assert.equal(await ipOf(app, EDGE, VISITOR), EDGE);
  assert.equal(await ipOf(app, ELSEWHERE, VISITOR), ELSEWHERE);
  assert.equal(await ipOf(app, "127.0.0.1", VISITOR), VISITOR);
});

test("TRUSTED_PROXIES, the app owner's choice, wins over the edge mobilynet names", async (t) => {
  const app = await editorWith(t, { MOBILYNET_EDGE_ADDRESSES: EDGE, TRUSTED_PROXIES: ELSEWHERE });
  assert.equal(await ipOf(app, ELSEWHERE, VISITOR), VISITOR);
  assert.equal(await ipOf(app, EDGE, VISITOR), EDGE);
  assert.equal(await ipOf(app, "127.0.0.1", VISITOR), "127.0.0.1");
});

test("an edge address that is not one plain address stops the editor's start, naming MOBILYNET_EDGE_ADDRESSES", async (t) => {
  await assert.rejects(editorWith(t, { MOBILYNET_EDGE_ADDRESSES: "10.64.0.0/16" }), /MOBILYNET_EDGE_ADDRESSES/u);
});

// The editor writes its run's record below its folder as it starts and again as it stops, so a test that removed the
// folder before the editor stopped raced those writes (ENOTEMPTY on a busy host) and left the folder behind.
test("each editor's folder is gone once its test has ended", async () => {
  assert.ok(editorRoots.length > 0);
  for (const root of editorRoots) await assert.rejects(stat(root), { code: "ENOENT" }, root);
});
