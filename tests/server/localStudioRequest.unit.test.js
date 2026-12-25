import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  __testables,
  LOCALHOST_CHECK_BYPASS_ENV,
  LOCALHOST_CHECK_BYPASS_REFUSED,
  assertLocalhostCheckBypassAllowed,
  isLocalhostCheckBypassEnabled,
  launchHostArg,
  stripLocalhostCheckBypassArgs
} from "@local/vibe64-core/server/localhostCheckBypass";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { createServer, startServer } from "../../server.js";
import {
  isLocalStudioRequest,
  isLoopbackAddress,
  isTrustedStudioWebSocketRequest,
  originMatchesRequest,
  requestScheme,
  trustedProxyTest
} from "@local/vibe64-core/server/localStudioRequest";

const { LOCALHOST_CHECK_BYPASS_FLAG } = __testables;
const CHECKED = Object.freeze({ localhostCheckBypassed: false });

test("localhost check bypass is enabled by the explicit CLI flag", () => {
  assert.equal(isLocalhostCheckBypassEnabled({
    argv: ["node", "server.js", LOCALHOST_CHECK_BYPASS_FLAG],
    env: { APP_ENV: "development" }
  }), true);
});

test("websocket origins match exact scheme, host and port through direct TLS and proxied requests", () => {
  const request = {
    protocol: "https", headers: { host: "workspace.example:8443", origin: "https://workspace.example:8443" },
    ip: "10.0.0.8", vibe64User: { username: "owner" }
  };
  assert.equal(isTrustedStudioWebSocketRequest(request, CHECKED), true);
  // A handshake without request.protocol takes the proxy's scheme from a proxy the server trusts; Fastify's own
  // request.protocol, whose trustProxy has already decided, is never overridden by the header.
  const proxied = { ...request, protocol: undefined, headers: { ...request.headers, "x-forwarded-proto": "https" } };
  assert.equal(originMatchesRequest({ ...proxied, socket: { remoteAddress: "127.0.0.1" } }), true);
  assert.equal(originMatchesRequest({ ...proxied, protocol: "http" }), false);
  assert.equal(originMatchesRequest({ ...request, protocol: undefined, socket: { encrypted: true } }), true);
  for (const origin of [undefined, "", "null", "https://other.example:8443", "https://workspace.example",
    "http://workspace.example:8443", "https://workspace.example:8443/path", "https://owner@workspace.example:8443",
    "https://workspace.example:8443#fragment", "https://workspace.example:8443,https://other.example",
    ["https://workspace.example:8443"], "file://workspace.example:8443"]) {
    assert.equal(isTrustedStudioWebSocketRequest({ ...request, headers: { ...request.headers, origin } }, CHECKED), false, String(origin));
  }
  assert.equal(originMatchesRequest({ ...request, headers: { ...request.headers, host: "workspace.example:8443/path" } }), false);
  assert.equal(originMatchesRequest({ ...request, headers: { ...request.headers, host: ["workspace.example:8443"] } }), false);
});

// Security pass, 24 Dec 2026: the origin checks, a page's origin and a Preview's public routing took X-Forwarded-Proto
// from any sender. requestScheme believes it only from a proxy the server trusts, as Fastify's trustProxy does.
test("a request's scheme is a proxy's X-Forwarded-Proto only from a proxy the server trusts", async (t) => {
  const trustedProxy = trustedProxyTest(["loopback", "10.64.3.1"]);
  const sent = (remoteAddress, proto) => ({ headers: { "x-forwarded-proto": proto }, socket: { remoteAddress } });
  assert.equal(requestScheme(sent("203.0.113.9", "https"), { trustedProxy }), "http", "a visitor's own header is not believed");
  assert.equal(requestScheme(sent("10.64.3.1", "https"), { trustedProxy }), "https", "the edge is believed");
  assert.equal(requestScheme(sent("::ffff:127.0.0.1", "https"), { trustedProxy }), "https", "loopback is believed");
  assert.equal(requestScheme(sent("10.64.3.1", "https, http"), { trustedProxy }), "http", "the proxy's own, last value decides");
  assert.equal(requestScheme(sent("10.64.3.1", "http, https"), { trustedProxy }), "https");
  assert.equal(requestScheme({ headers: { "x-forwarded-proto": "https" } }, { trustedProxy }), "http", "no peer, no proxy");
  assert.equal(requestScheme({ raw: { socket: { remoteAddress: "10.64.3.1" } }, headers: { "x-forwarded-proto": "https" } },
    { trustedProxy }), "https", "a copy of a Fastify request is judged by its raw socket's peer");
  assert.equal(requestScheme({ headers: {}, socket: { remoteAddress: "203.0.113.9", encrypted: true } }), "https");
  // Unset, the proxies are the server's own (TRUSTED_PROXIES, loopback by default).
  assert.equal(requestScheme(sent("127.0.0.1", "https")), "https");
  assert.equal(requestScheme(sent("203.0.113.9", "https")), "http");

  // The same rule as Fastify's trustProxy over the same list, which answers request.protocol.
  const app = Fastify({ trustProxy: ["loopback", "10.64.3.1"] });
  t.after(() => app.close());
  app.get("/scheme", async (request) => ({
    scheme: requestScheme(request),
    origin: originMatchesRequest(request, { trustedProxy }),
    handshake: requestScheme({ headers: request.headers, socket: { remoteAddress: request.socket.remoteAddress } }, { trustedProxy })
  }));
  const asked = async (remoteAddress) => (await app.inject({ url: "/scheme", remoteAddress,
    headers: { host: "workspace.example", origin: "https://workspace.example", "x-forwarded-proto": "https" } })).json();
  assert.deepEqual(await asked("203.0.113.9"), { scheme: "http", origin: false, handshake: "http" });
  assert.deepEqual(await asked("10.64.3.1"), { scheme: "https", origin: true, handshake: "https" });
});

test("loopback command-line websocket clients may omit Origin but local foreign pages are refused", () => {
  const request = { ip: "127.0.0.1", headers: { host: "localhost:3000" } };
  assert.equal(isTrustedStudioWebSocketRequest(request, CHECKED), true);
  assert.equal(isTrustedStudioWebSocketRequest({ ...request,
    headers: { ...request.headers, origin: "http://localhost:3000" } }, CHECKED), true);
  assert.equal(isTrustedStudioWebSocketRequest({ ...request,
    headers: { ...request.headers, origin: "http://localhost:4000" } }, CHECKED), false);
  assert.equal(isTrustedStudioWebSocketRequest({ ...request,
    headers: { ...request.headers, origin: "http://127.0.0.1:3000" } }, CHECKED), false);
});

test("the local check reads the Host its connection carries, never a proxy's forwarded host", () => {
  // Behind a trusted proxy request.hostname is X-Forwarded-Host, which only routes output.
  const routed = { ip: "127.0.0.1", hostname: "example.users.example.test",
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "x-forwarded-host": "example.users.example.test" } };
  assert.equal(isLocalStudioRequest(routed, CHECKED), true);
  const rebound = { ip: "127.0.0.1", hostname: "127.0.0.1",
    headers: { host: "rebound.example.test:3000", origin: "http://127.0.0.1:3000", "x-forwarded-host": "127.0.0.1" } };
  assert.equal(isLocalStudioRequest(rebound, CHECKED), false);
});

test("loopback guard does not treat a DNS hostname with a 127 prefix as an IP address", () => {
  for (const address of ["127.0.0.1", "127.23.45.67", "::1", "::ffff:127.0.0.1", "[::1]:3000", "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]:3000"]) {
    assert.equal(isLoopbackAddress(address), true, address);
  }
  for (const host of ["127.attacker.example", "127.0.0.1.attacker.example", "127.1", "127.0.0.999"]) {
    assert.equal(isLoopbackAddress(host), false, host);
    assert.equal(isTrustedStudioWebSocketRequest({
      ip: "127.0.0.1", headers: { host, origin: `http://${host}` }
    }, CHECKED), false, host);
  }
});

test("localhost check bypass is enabled by the explicit environment variable", () => {
  assert.equal(isLocalhostCheckBypassEnabled({
    argv: [],
    env: {
      APP_ENV: "development",
      [LOCALHOST_CHECK_BYPASS_ENV]: "true"
    }
  }), true);
});

test("localhost check bypass refuses a host that shares or provisions its machine", (t) => {
  t.after(() => configureVibe64Host(null));
  const env = { APP_ENV: "development", [LOCALHOST_CHECK_BYPASS_ENV]: "1" };
  for (const profile of [{ sharedGroupAccess: true }, { execHelperPath: "/usr/local/libexec/vibe64-exec" }]) {
    configureVibe64Host(profile);
    assert.throws(() => isLocalhostCheckBypassEnabled({ argv: [], env }), { code: LOCALHOST_CHECK_BYPASS_REFUSED });
    assert.equal(isLocalhostCheckBypassEnabled({ argv: [], env: {} }), false, "without the bypass the host starts");
  }
  configureVibe64Host(null);
  assert.equal(isLocalhostCheckBypassEnabled({ argv: [], env }), true, "a developer's own computer keeps it");
});

test("localhost check bypass is a development-only setting that a staging or production start refuses", () => {
  for (const enabled of [{ argv: [LOCALHOST_CHECK_BYPASS_FLAG], env: {} }, { argv: [], env: { [LOCALHOST_CHECK_BYPASS_ENV]: "1" } }]) {
    for (const environment of ["staging", "production"]) {
      assert.throws(() => isLocalhostCheckBypassEnabled({ ...enabled, env: { ...enabled.env, APP_ENV: environment, NODE_ENV: "production" } }), {
        code: LOCALHOST_CHECK_BYPASS_REFUSED,
        message: `The localhost check bypass is only for local development on this computer, and APP_ENV is ${environment}. Remove ${LOCALHOST_CHECK_BYPASS_FLAG} and ${LOCALHOST_CHECK_BYPASS_ENV} to start.`
      }, environment);
    }
    for (const environment of ["development", "test"]) {
      assert.equal(isLocalhostCheckBypassEnabled({ ...enabled, env: { ...enabled.env, APP_ENV: environment, NODE_ENV: "production" } }), true, environment);
    }
    assert.throws(() => isLocalhostCheckBypassEnabled(enabled), /^Error: APP_ENV is not set\./u, "a bypass with no environment names the fix");
  }
  assert.equal(isLocalhostCheckBypassEnabled({ argv: [], env: { APP_ENV: "production", NODE_ENV: "production" } }), false, "a production start without the bypass starts");
});

test("localhost check bypass refuses a listener beyond loopback or a server that is not a local editor", () => {
  for (const host of ["", "127.0.0.1", "localhost", "::1", "[::1]"]) {
    assert.doesNotThrow(() => assertLocalhostCheckBypassAllowed({ host }), host);
  }
  for (const host of ["0.0.0.0", "::", "192.168.1.20", "studio.example.test"]) {
    assert.throws(() => assertLocalhostCheckBypassAllowed({ host }), { code: LOCALHOST_CHECK_BYPASS_REFUSED }, host);
  }
  assert.throws(() => assertLocalhostCheckBypassAllowed({ local: false }), { code: LOCALHOST_CHECK_BYPASS_REFUSED });
  assert.equal(launchHostArg(["--port", "5174"]), "");
  assert.equal(launchHostArg(["--host", "0.0.0.0"]), "0.0.0.0");
  assert.equal(launchHostArg(["--host=localhost"]), "localhost");
  assert.equal(launchHostArg(["--host"]), "0.0.0.0", "a bare --host listens on every interface");
  assert.equal(launchHostArg(["--host", "--port", "5174"]), "0.0.0.0");
});

test("a server with the localhost check bypassed refuses to start on a public host or as a shared server", async () => {
  const keys = ["HOST", "PORT", LOCALHOST_CHECK_BYPASS_ENV, VIBE64_RUNTIME_NAMESPACE_ENV];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env[LOCALHOST_CHECK_BYPASS_ENV] = "1";
  process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-bypass";
  delete process.env.HOST;
  delete process.env.PORT;
  // A start that should have been refused and was not leaves a server up (on every interface, for the first): whatever
  // started is closed, so the regression fails this test rather than hanging the file.
  const started = [];
  const keepIfStarted = (start) => start.then((app) => { started.push(app); return app; });
  try {
    await assert.rejects(keepIfStarted(startServer({ host: "0.0.0.0", port: 0, strictPort: false })), { code: LOCALHOST_CHECK_BYPASS_REFUSED });
    await assert.rejects(keepIfStarted(createServer({
      runtimeProfile: Object.freeze({ local: false, mode: "composed", projectCatalogEnabled: true, singleTargetRoot: "" })
    })), { code: LOCALHOST_CHECK_BYPASS_REFUSED });
  } finally {
    await Promise.all(started.map((app) => app.close()));
    for (const [key, value] of previous) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("localhost check bypass flag is stripped before launching Vite", () => {
  assert.deepEqual(stripLocalhostCheckBypassArgs([
    "--host",
    "0.0.0.0",
    LOCALHOST_CHECK_BYPASS_FLAG,
    "--port",
    "5174"
  ]), [
    "--host",
    "0.0.0.0",
    "--port",
    "5174"
  ]);
});

test("local Studio request guard blocks non-loopback requests unless the server bypassed the check", () => {
  assert.equal(isLocalStudioRequest({
    headers: {
      host: "example.com",
      origin: "https://example.com"
    },
    ip: "10.0.0.8"
  }, { localhostCheckBypassed: false }), false);
});

test("local Studio request guard accepts authenticated Vibe64 requests from non-loopback hosts", () => {
  assert.equal(isLocalStudioRequest({
    headers: {
      host: "example.com",
      origin: "https://example.com"
    },
    ip: "10.0.0.8",
    vibe64User: {
      email: "owner@example.com"
    }
  }, { localhostCheckBypassed: false }), true);
});

test("local Studio request guard accepts authenticated OS-user Vibe64 requests from non-loopback hosts", () => {
  assert.equal(isLocalStudioRequest({
    headers: {
      host: "person.users.example.test",
      origin: "https://person.users.example.test"
    },
    ip: "10.0.0.8",
    vibe64User: {
      username: "person"
    }
  }, { localhostCheckBypassed: false }), true);
});

test("local Studio request guard accepts non-loopback requests when the server bypassed the check", () => {
  assert.equal(isLocalStudioRequest({
    headers: {
      host: "example.com",
      origin: "https://example.com"
    },
    ip: "10.0.0.8"
  }, { localhostCheckBypassed: true }), true);
});
