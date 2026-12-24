import vm from "node:vm";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { chmod, lstat, mkdir, mkdtemp, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

import {
  PREVIEW_BRIDGE_READY_MESSAGE_TYPE,
  PREVIEW_IDENTITY_REQUEST_MESSAGE_TYPE,
  PREVIEW_IDENTITY_RESPONSE_MESSAGE_TYPE,
  PREVIEW_LOCATION_MESSAGE_TYPE,
  PREVIEW_PRESENCE_PATH,
  PREVIEW_PROXY_TOKEN_QUERY_PARAM,
  PREVIEW_QUERY_MESSAGE_TYPE,
  PREVIEW_RESOURCE_FAILURE_MESSAGE_TYPE
} from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import {
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { __testables, previewProxyPortRange } from "../../packages/vibe64-core/src/server/launchPreviewProxyEnv.js";
import {
  APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
  PREVIEW_IDENTITY_CONTROL_PATH,
  PREVIEW_IDENTITY_LOGIN_OPERATION,
  PREVIEW_IDENTITY_LOGOUT_OPERATION,
  createPreviewIdentityGrant
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import { PREVIEW_IDENTITY_SELECTOR_EMAIL } from "../../packages/vibe64-core/src/shared/previewIdentity.js";
import {
  connectPreviewSocket,
  createLaunchPreviewProxyRegistry,
  previewPublicSocketPath
} from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { injectLaunchPreviewBridge } from "../../packages/vibe64-terminals/src/server/launchPreviewBridge.js";
import {
  PREVIEW_FRAME_LOAD_RECORD_LIMIT,
  createPreviewFrameLoadRecorder
} from "../../packages/vibe64-terminals/src/server/launchPreviewFrameLoads.js";
import {
  __testables as previewHeaderTestables,
  appendPreviewTokenQueryParam,
  normalizePreviewTargetHref,
  previewTokenCookie,
  stripPreviewTokenQueryParam
} from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";
import {
  __testables as previewListeningTestables,
  pruneStalePreviewSockets
} from "../../packages/vibe64-terminals/src/server/launchPreviewListening.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";

const { PREVIEW_PROXY_PORT_END_ENV, PREVIEW_PROXY_PORT_START_ENV } = __testables;
const { previewTokenCookieName, proxiedLocation } = previewHeaderTestables;
const { assertPrivateFallbackSocketParent } = previewListeningTestables;
const { end: PREVIEW_PROXY_PORT_END, start: PREVIEW_PROXY_PORT_START } = previewProxyPortRange({});

const TEST_PREVIEW_IDENTITY_SECRET = "a".repeat(64);

test("launch preview bridge injects once and reports target URLs", () => {
  const html = "<!doctype html><html><head><title>App</title></head><body></body></html>";
  const injected = injectLaunchPreviewBridge(html, {
    targetOrigin: "http://127.0.0.1:4103"
  });

  assert.match(injected, /data-vibe64-preview-bridge="1"/u);
  assert.match(injected, new RegExp(PREVIEW_BRIDGE_READY_MESSAGE_TYPE, "u"));
  assert.match(injected, new RegExp(PREVIEW_LOCATION_MESSAGE_TYPE, "u"));
  assert.match(injected, new RegExp(PREVIEW_QUERY_MESSAGE_TYPE, "u"));
  assert.match(injected, new RegExp(PREVIEW_IDENTITY_REQUEST_MESSAGE_TYPE, "u"));
  assert.match(injected, new RegExp(PREVIEW_IDENTITY_RESPONSE_MESSAGE_TYPE, "u"));
  assert.match(injected, new RegExp(PREVIEW_RESOURCE_FAILURE_MESSAGE_TYPE, "u"));
  assert.match(injected, /Application resource failed to load/u);
  assert.match(injected, /resourceFailurePublished/u);
  assert.match(injected, /force: true/u);
  assert.match(injected, /title: String\(document\.title/u);
  assert.match(injected, /networkCharacterCount/u);
  assert.match(injected, /networkEntryCharacterCounts = new WeakMap/u);
  assert.doesNotMatch(injected, /networkEntries\.reduce/u);
  assert.doesNotMatch(injected, /vibe64:preview-ready/u);
  assert.doesNotMatch(injected, /MutationObserver/u);
  assert.match(injected, /http:\/\/127\.0\.0\.1:4103/u);
  assert.equal(injectLaunchPreviewBridge(injected), injected);
});

test("launch preview target URLs are constrained to loopback HTTP origins", () => {
  assert.equal(
    normalizePreviewTargetHref("http://127.0.0.1:4103/home").toString(),
    "http://127.0.0.1:4103/home"
  );
  assert.equal(
    normalizePreviewTargetHref("http://vibe64-launch-abcdef123456:4103/home").toString(),
    "http://vibe64-launch-abcdef123456:4103/home"
  );
  assert.throws(() => normalizePreviewTargetHref("file:///tmp/index.html"), /must use HTTP/u);
  assert.throws(() => normalizePreviewTargetHref("https://example.com"), /must be loopback/u);
  assert.throws(() => normalizePreviewTargetHref("http://vibe64-launch-notvalid:4103/home"), /must be loopback/u);
});

test("launch preview bearer cookies are host-only __Host- cookies on proxied HTTPS origins", () => {
  const hostedCookie = previewTokenCookie("secret", {
    proxyOrigin: "https://v64preview-abc123def456.workspace.studio.example"
  });
  // Cross-site attributes: launchPreviewCrossSiteCookies.unit.test.js.
  assert.match(hostedCookie, /^__Host-vibe64_preview_token_443=secret; Path=\/; HttpOnly; Secure; SameSite=None; Partitioned$/u);
  assert.doesNotMatch(hostedCookie, /Domain=/iu);
  const localCookie = previewTokenCookie("secret", {
    proxyOrigin: "http://127.0.0.1:49000"
  });
  assert.match(localCookie, /^vibe64_preview_token_49000=secret; Path=\/; SameSite=Lax; HttpOnly$/u);
});

test("launch preview public socket path accepts Previews nested under their editor host", () => {
  const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: "/srv/preview-sockets" };
  assert.equal(
    previewPublicSocketPath("https://v64preview-abcd1234ef56.workspace.studio.example", env),
    "/srv/preview-sockets/v64preview-abcd1234ef56--workspace.sock"
  );
  assert.equal(
    previewPublicSocketPath("http://v64preview-abcd1234ef56.workspace.users.localhost:3000", env),
    "/srv/preview-sockets/v64preview-abcd1234ef56--workspace--p3000.sock"
  );
  assert.throws(() => previewPublicSocketPath("https://workspace.studio.example", env), /host format/u);
});

test("launch preview proxy injects HTML and proxies app-relative requests", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure("session-1", `${target.origin}/home?mode=dev`);

      assert.equal(preview.available, true);
      assert.equal(preview.targetHref, `${target.origin}/home?mode=dev`);
      const previewUrl = new URL(preview.href);
      assert.equal(previewUrl.hostname, "127.0.0.1");
      assert.ok(Number(previewUrl.port) >= PREVIEW_PROXY_PORT_START);
      assert.ok(Number(previewUrl.port) <= PREVIEW_PROXY_PORT_END);
      assert.equal(previewUrl.pathname, "/home");
      assert.equal(previewUrl.searchParams.get("mode"), "dev");
      assert.ok(previewUrl.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM));

      const missingToken = new URL(preview.href);
      missingToken.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      const missingTokenResponse = await fetch(missingToken);
      assert.equal(missingTokenResponse.status, 403);

      const wrongToken = new URL(preview.href);
      wrongToken.searchParams.set(PREVIEW_PROXY_TOKEN_QUERY_PARAM, "wrong-token");
      const wrongTokenResponse = await fetch(wrongToken);
      assert.equal(wrongTokenResponse.status, 403);

      const cleanPreviewUrl = new URL(preview.href);
      cleanPreviewUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      const bootstrapResponse = await fetch(preview.href, {
        headers: {
          Accept: "text/html"
        },
        redirect: "manual"
      });
      assert.equal(bootstrapResponse.status, 302);
      assert.equal(bootstrapResponse.headers.get("location"), cleanPreviewUrl.toString());
      const previewCookieName = previewTokenCookieName(previewUrl.origin);
      const bootstrapCookie = bootstrapResponse.headers.get("set-cookie");
      assert.match(bootstrapCookie, new RegExp(`${previewCookieName}=`, "u"));

      const bootstrapFollowResponse = await fetch(cleanPreviewUrl, {
        headers: {
          Accept: "text/html",
          Cookie: previewCookiePair(bootstrapCookie, previewCookieName)
        }
      });
      assert.equal(bootstrapFollowResponse.status, 200);
      assert.match(await bootstrapFollowResponse.text(), /Target home/u);

      const htmlResponse = await fetch(preview.href);
      const html = await htmlResponse.text();
      assert.equal(htmlResponse.status, 200);
      assert.match(html, /Target home/u);
      assert.match(html, /data-vibe64-preview-bridge="1"/u);
      assert.match(html, new RegExp(target.origin.replaceAll(".", "\\."), "u"));
      const previewCookie = htmlResponse.headers.get("set-cookie");
      assert.match(previewCookie, /target_cookie=target/u);
      assert.match(previewCookie, new RegExp(`${previewCookieName}=`, "u"));

      const apiResponse = await fetch(previewPath(preview.href, "/api/ping"));
      assert.equal(apiResponse.status, 200);
      assert.deepEqual(await apiResponse.json(), {
        ok: true
      });

      const cookieOnlyResponse = await fetch(new URL("/api/ping", previewUrl.origin), {
        headers: {
          Cookie: previewCookiePair(previewCookie, previewCookieName)
        }
      });
      assert.equal(cookieOnlyResponse.status, 200);
      assert.deepEqual(await cookieOnlyResponse.json(), {
        ok: true
      });

      const cookieEchoResponse = await fetch(new URL("/echo-cookie", previewUrl.origin), {
        headers: {
          Cookie: `${previewCookiePair(previewCookie, previewCookieName)}; target_cookie=target`
        }
      });
      assert.equal(cookieEchoResponse.status, 200);
      assert.deepEqual(await cookieEchoResponse.json(), {
        cookie: "target_cookie=target"
      });

      const secondPreview = await registry.ensure("session-2", `${target.origin}/home`);
      assert.notEqual(
        previewTokenCookieName(new URL(secondPreview.href).origin),
        previewCookieName
      );

      const again = await registry.ensure("session-1", `${target.origin}/home?mode=dev`);
      assert.equal(again.href, preview.href);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy never revalidates transformed HTML with upstream validators", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure("session-transformed-cache", `${target.origin}/cached-page`);
      const previewUrl = new URL(preview.href);
      const cleanPreviewUrl = new URL(preview.href);
      cleanPreviewUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      const previewCookieName = previewTokenCookieName(previewUrl.origin);
      const bootstrapResponse = await fetch(preview.href, {
        headers: {
          Accept: "text/html"
        },
        redirect: "manual"
      });
      const bootstrapCookie = bootstrapResponse.headers.get("set-cookie");

      const response = await fetch(cleanPreviewUrl, {
        headers: {
          Accept: "text/html",
          Cookie: previewCookiePair(bootstrapCookie, previewCookieName),
          "If-Modified-Since": "Mon, 01 Jan 2024 00:00:00 GMT",
          "If-None-Match": "\"target-v1\""
        }
      });

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("etag"), null);
      assert.equal(response.headers.get("expires"), null);
      assert.equal(response.headers.get("last-modified"), null);
      assert.match(await response.text(), /data-vibe64-preview-bridge="1"/u);
      assert.equal(target.requests.at(-1)?.ifModifiedSince, "");
      assert.equal(target.requests.at(-1)?.ifNoneMatch, "");
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy uses the configured local port range", async () => {
  // The registry binds the port after the test chose it: from below the ephemeral range, where no other process's
  // listen(0) or outgoing connection is given it meanwhile.
  const port = await portBelowEphemeralRange();
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        [PREVIEW_PROXY_PORT_END_ENV]: String(port),
        [PREVIEW_PROXY_PORT_START_ENV]: String(port)
      }
    });
    try {
      const preview = await registry.ensure("session-range", `${target.origin}/home`);
      const previewUrl = new URL(preview.href);

      assert.equal(previewUrl.port, String(port));
      assert.equal((await fetch(preview.href)).status, 200);
    } finally {
      await registry.closeAll();
    }
  });
});

test("local preview keeps bootstrap and app redirects on the browser's loopback host", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure("loopback-alias", `${target.origin}/forwarded-redirect?mode=dev`);
      const browserUrl = new URL(preview.href);
      browserUrl.hostname = "localhost";
      const bootstrap = await fetch(browserUrl, {
        headers: { Accept: "text/html" },
        redirect: "manual"
      });
      const cleanUrl = new URL(browserUrl);
      cleanUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      assert.equal(bootstrap.status, 302);
      assert.equal(bootstrap.headers.get("location"), cleanUrl.href);
      const cookieName = previewTokenCookieName(browserUrl.origin);
      const cookie = previewCookiePair(bootstrap.headers.get("set-cookie"), cookieName);
      const redirect = await fetch(new URL("/forwarded-redirect", browserUrl), {
        headers: { Cookie: cookie },
        redirect: "manual"
      });
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get("location"), `${browserUrl.origin}/home`);
      const response = await fetch(redirect.headers.get("location"), {
        headers: { Cookie: cookie }
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Target home/u);

      for (const host of ["foreign.invalid", "localhost:1", `foreign.invalid@${browserUrl.host}`]) {
        const response = await fetch(preview.href, {
          headers: { Accept: "text/html", Host: host },
          redirect: "manual"
        });
        assert.equal(response.status, 302);
        assert.equal(new URL(response.headers.get("location")).origin, new URL(preview.href).origin);
      }
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy preserves the canonical target host when using an alternate connect URL", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    const canonicalHref = "http://127.0.0.1:4101/home?mode=dev";
    try {
      const preview = await registry.ensure({
        sessionId: "session-alternate-connect",
        targetHref: canonicalHref,
        terminalSessionId: "terminal-alternate-connect"
      }, `${target.origin}/home?mode=dev`);

      assert.equal(preview.available, true);
      assert.equal(preview.targetHref, canonicalHref);

      const response = await fetch(preview.href);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Target home/u);
      assert.equal(target.requests.at(-1)?.host, "127.0.0.1:4101");
    } finally {
      await registry.closeAll();
    }
  });
});

async function previewBootstrapCookie(href) {
  const bootstrap = await fetch(href, { headers: { Accept: "text/html" }, redirect: "manual" });
  assert.equal(bootstrap.status, 302);
  return previewCookiePair(bootstrap.headers.get("set-cookie"), previewTokenCookieName(new URL(href).origin));
}

test("Preview streams every method's request body upstream with its own framing", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure({
        sessionId: "session-request-body",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-request-body"
      });
      const cookie = await previewBootstrapCookie(preview.href);
      const echo = `${new URL(preview.href).origin}/echo-body`;
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const response = await fetch(echo, { method, headers: { Cookie: cookie }, body: `${method} payload` });
        assert.equal(response.status, 200, method);
        assert.deepEqual(await response.json(), {
          body: `${method} payload`,
          contentLength: String(`${method} payload`.length),
          method,
          transferEncoding: ""
        });
      }
      const chunked = await fetch(echo, {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("first,"));
            controller.enqueue(new TextEncoder().encode("second"));
            controller.close();
          }
        }),
        duplex: "half",
        headers: { Cookie: cookie },
        method: "POST"
      });
      assert.deepEqual(await chunked.json(), {
        body: "first,second",
        contentLength: "",
        method: "POST",
        transferEncoding: "chunked"
      });
    } finally {
      await registry.closeAll();
    }
  });
});

test("Preview refuses an HTML page too large to inject the bridge", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure({
        sessionId: "session-huge-html",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-huge-html"
      });
      const cookie = await previewBootstrapCookie(preview.href);
      const response = await fetch(`${new URL(preview.href).origin}/huge-html`, {
        headers: { Accept: "text/html", Cookie: cookie }
      });
      assert.equal(response.status, 502);
      assert.equal(await response.text(), "Preview page is too large to inject the bridge.");
    } finally {
      await registry.closeAll();
    }
  });
});

test("an injected Preview page is addressed only by the editors that asked for it and sets no frame-ancestors", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    const input = {
      sessionId: "session-editor-origin",
      targetHref: `${target.origin}/home`,
      terminalSessionId: "terminal-editor-origin"
    };
    try {
      const unknown = await registry.ensure(input);
      const silent = await fetch(unknown.href, { redirect: "follow" });
      // Nested Previews have ancestors this proxy never learns, so no frame-ancestors policy.
      assert.doesNotMatch(String(silent.headers.get("content-security-policy") || ""), /frame-ancestors/u);
      assert.match(await silent.text(), /"parentOrigins":\[\]/u);

      await registry.ensure({ ...input, editorOrigin: "http://LOCALHOST:3000/ignored" });
      const preview = await registry.ensure({ ...input, editorOrigin: "javascript:alert(1)" });
      const response = await fetch(preview.href, { redirect: "follow" });
      assert.doesNotMatch(String(response.headers.get("content-security-policy") || ""), /frame-ancestors/u);
      const body = await response.text();
      assert.match(body, /"parentOrigins":\["http:\/\/localhost:3000"\]/u);
      assert.doesNotMatch(body, /postMessage\([^)]*"\*"/u);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy can expose previews through a Caddy-compatible Unix socket origin", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sockets-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-abcd1234ef56.workspace.users.example.test";
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }
    });
    try {
      const preview = await registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId: "session-public",
        targetHref: `${target.origin}/home?mode=dev`,
        terminalSessionId: "terminal-public"
      });

      assert.equal(preview.available, true);
      assert.equal(new URL(preview.href).origin, publicOrigin);
      assert.equal(
        previewPublicSocketPath(publicOrigin, {
          VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
        }),
        path.join(socketDir, "v64preview-abcd1234ef56--workspace.sock")
      );
      assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
      assert.equal(
        (await stat(path.join(socketDir, "v64preview-abcd1234ef56--workspace.sock"))).mode & 0o777,
        0o600
      );

      const response = await requestUnixSocket({
        headers: {
          Host: "v64preview-abcd1234ef56.workspace.users.example.test"
        },
        path: `${new URL(preview.href).pathname}${new URL(preview.href).search}`,
        socketPath: path.join(socketDir, "v64preview-abcd1234ef56--workspace.sock")
      });
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /Target home/u);
      assert.match(response.body, /data-vibe64-preview-bridge="1"/u);
    } finally {
      await registry.closeAll();
      await rm(socketDir, {
        force: true,
        recursive: true
      });
    }
  });
});

test("HTTPS preview preserves secure cookies and redirects from a proxy-aware HTTP app", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-https-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-abcd1234ef56.workspace.users.example.test";
    const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
    const registry = createLaunchPreviewProxyRegistry({ env });
    try {
      const preview = await registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId: "secure-origin"
      }, `${target.origin}/forwarded-redirect`);
      const url = new URL(preview.href);
      const response = await requestUnixSocket({
        headers: {
          Host: url.host,
          Origin: publicOrigin,
          Forwarded: "host=spoofed.invalid;proto=http",
          "X-Forwarded-Proto": "http",
          "X-Forwarded-Host": url.host,
          "X-Forwarded-Port": "8080"
        },
        path: `${url.pathname}${url.search}`,
        socketPath: previewPublicSocketPath(publicOrigin, env)
      });
      assert.equal(response.statusCode, 302);
      assert.equal(response.headers.location, `${publicOrigin}/home`);
      assert.ok(response.headers["set-cookie"].includes("target_session=example; HttpOnly; Secure; SameSite=None; Partitioned"));
      const forwarded = target.requests.at(-1);
      assert.equal(forwarded.origin, target.origin.replace("http:", "https:"));
      assert.equal(forwarded.forwardedProto, "https");
      assert.equal(forwarded.forwardedHost, undefined);
      assert.equal(forwarded.forwardedPort, undefined);
      assert.equal(forwarded.forwarded, undefined);
      await requestUnixSocket({
        headers: {
          Host: url.host,
          "X-Forwarded-Host": "spoofed.invalid",
          "X-Forwarded-Prefix": "/spoofed",
          "X-Forwarded-Ssl": "off",
          "X-Forwarded-Scheme": "http",
          "X-Forwarded-For": "203.0.113.9"
        },
        path: `${url.pathname}${url.search}`,
        socketPath: previewPublicSocketPath(publicOrigin, env)
      });
      const page = target.requests.at(-1);
      assert.equal(page.forwardedProto, "https");
      assert.equal(page.forwardedHost, new URL(publicOrigin).host);
      assert.equal(page.forwardedPort, "443");
      assert.equal(page.forwardedPrefix, undefined);
      assert.equal(page.forwardedSsl, undefined);
      assert.equal(page.forwardedScheme, undefined);
      assert.equal(page.forwardedFor, "203.0.113.9");
    } finally {
      await registry.closeAll();
      await rm(socketDir, { force: true, recursive: true });
    }
  });
});

test("launch preview proxy republishes a public socket removed outside its registry", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-republish-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-deadbeef1234.workspace.users.example.test";
    const env = {
      VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
    };
    const registry = createLaunchPreviewProxyRegistry({ env });
    const input = {
      previewPublicOrigin: publicOrigin,
      sessionId: "session-republish",
      targetHref: `${target.origin}/home`,
      terminalSessionId: "terminal-republish"
    };
    const socketPath = previewPublicSocketPath(publicOrigin, env);
    try {
      const first = await registry.ensure(input);
      await rm(socketPath, {
        force: true
      });

      const [second, concurrent] = await Promise.all([
        registry.ensure(input),
        registry.ensure(input)
      ]);

      assert.equal(second.href, concurrent.href);
      // The republished proxy is the same session's Preview, so tabs keep their token.
      assert.equal(second.href, first.href);
      assert.equal((await lstat(socketPath)).isSocket(), true);
      const response = await requestUnixSocket({
        headers: {
          Host: new URL(publicOrigin).host
        },
        path: `${new URL(second.href).pathname}${new URL(second.href).search}`,
        socketPath
      });
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /Target home/u);
    } finally {
      await registry.closeAll();
      await rm(socketDir, {
        force: true,
        recursive: true
      });
    }
  });
});

test("launch preview proxy places its public socket under the env's XDG runtime directory", async () => {
  // A Unix socket path holds at most 107 bytes and TMPDIR can be a long path (macOS
  // gives each user one), so the sockets get a folder under /tmp, as Vibe64's own fallback does.
  const runtimeDir = await mkdtemp(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "v64-xdg-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-feedface1234.workspace.users.example.test";
    const socketPath = previewPublicSocketPath(publicOrigin, {
      XDG_RUNTIME_DIR: runtimeDir
    });
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        XDG_RUNTIME_DIR: runtimeDir
      }
    });
    try {
      const preview = await registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId: "session-host-runtime",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-host-runtime"
      });

      assert.equal(preview.available, true);
      assert.equal((await stat(socketPath)).isSocket(), true);
    } finally {
      await registry.closeAll();
      await rm(runtimeDir, {
        force: true,
        recursive: true
      });
    }
  });
});

// A Preview socket's full path can pass the 107 bytes a socket address holds: a deep socket folder and a long
// workspace name, which the socket's name repeats, are enough. Each test gives a 27-character workspace a runtime
// folder deep under its own folder in /tmp.
const LONG_WORKSPACE = "longworkspacename0123456789";
const LONG_WORKSPACE_ORIGIN = `https://v64preview-feedface1234.${LONG_WORKSPACE}.users.example.test`;
const PREVIEW_SOCKET_HANDLES_SKIP = process.platform === "linux"
  ? false
  : "Preview sockets are reached through their folder's handle on Linux only";

async function longWorkspacePreviewSockets(t) {
  const root = await mkdtemp(path.join("/tmp", "v64-preview-long-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { XDG_RUNTIME_DIR: path.join(root, "a-deep-runtime-folder", LONG_WORKSPACE) };
  const socketPath = previewPublicSocketPath(LONG_WORKSPACE_ORIGIN, env);
  assert.equal(LONG_WORKSPACE.length, 27);
  assert.ok(Buffer.byteLength(socketPath) > 107, socketPath);
  return { env, root, socketPath };
}

/** A request to a Preview through connectPreviewSocket, as the editor's ingress makes one. */
function requestThroughPreviewSocket(socketPath, preview) {
  const url = new URL(preview.href);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      createConnection: () => connectPreviewSocket(socketPath),
      headers: { Host: url.host },
      path: `${url.pathname}${url.search}`
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve({ body, statusCode: response.statusCode }));
    });
    request.once("error", reject);
    request.end();
  });
}

// Another socket of a long workspace's Preview name, in another folder, which a link could aim the Preview's name at.
async function socketElsewhere(t, root, socketPath) {
  const elsewhere = path.join(root, "elsewhere");
  const socket = path.join(elsewhere, path.basename(socketPath));
  await mkdir(elsewhere);
  const connections = [];
  const server = createServer((_request, response) => response.end("elsewhere"));
  server.on("connection", () => connections.push("connection"));
  await listenOnUnixSocket(server, socket);
  t.after(() => closeServer(server));
  return { connections, folder: elsewhere, socket };
}

function longWorkspacePreview(registry, target, sessionId) {
  return registry.ensure({
    previewPublicOrigin: LONG_WORKSPACE_ORIGIN,
    sessionId,
    targetHref: `${target.origin}/home`,
    terminalSessionId: `terminal-${sessionId}`
  });
}

test("a 27-character workspace's Preview listens on its socket, is connected to and answers", {
  skip: PREVIEW_SOCKET_HANDLES_SKIP
}, async (t) => {
  const { env, socketPath } = await longWorkspacePreviewSockets(t);
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env });
    try {
      const preview = await longWorkspacePreview(registry, target, "session-long-workspace");
      assert.equal(new URL(preview.href).origin, LONG_WORKSPACE_ORIGIN);
      const socket = await lstat(socketPath);
      assert.equal(socket.isSocket(), true);
      assert.equal(socket.mode & 0o777, 0o600);
      const response = await requestThroughPreviewSocket(socketPath, preview);
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /Target home/u);
      // Still published, so the same Preview is reused.
      assert.equal((await longWorkspacePreview(registry, target, "session-long-workspace")).href, preview.href);
    } finally {
      await registry.closeAll();
    }
  });
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
});

test("a link swapped in for a running Preview's socket or its folder is refused, never followed", {
  skip: PREVIEW_SOCKET_HANDLES_SKIP
}, async (t) => {
  const { env, root, socketPath } = await longWorkspacePreviewSockets(t);
  const elsewhere = await socketElsewhere(t, root, socketPath);
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env });
    try {
      const preview = await longWorkspacePreview(registry, target, "session-swapped-link");
      assert.equal((await requestThroughPreviewSocket(socketPath, preview)).statusCode, 200);
      // A link swapped in for the socket.
      await rm(socketPath);
      await symlink(elsewhere.socket, socketPath);
      await assert.rejects(requestThroughPreviewSocket(socketPath, preview), { code: "ENOTSOCK" });
      // A link swapped in for the socket's folder.
      await rm(path.dirname(socketPath), { force: true, recursive: true });
      await symlink(elsewhere.folder, path.dirname(socketPath));
      await assert.rejects(requestThroughPreviewSocket(socketPath, preview), { code: "ENOTDIR" });
    } finally {
      await registry.closeAll();
    }
  });
  // Closing the Preview removed nothing through the folder's link either.
  assert.equal((await lstat(elsewhere.socket)).isSocket(), true);
  assert.deepEqual(elsewhere.connections, []);
});

test("a link left at a Preview's socket name is no live Preview: the Preview listens in its place", {
  skip: PREVIEW_SOCKET_HANDLES_SKIP
}, async (t) => {
  const { env, root, socketPath } = await longWorkspacePreviewSockets(t);
  const elsewhere = await socketElsewhere(t, root, socketPath);
  await mkdir(path.dirname(socketPath), { mode: 0o700, recursive: true });
  await symlink(elsewhere.socket, socketPath);
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env });
    try {
      const preview = await longWorkspacePreview(registry, target, "session-left-link");
      assert.equal((await lstat(socketPath)).isSocket(), true);
      const response = await requestThroughPreviewSocket(socketPath, preview);
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /Target home/u);
    } finally {
      await registry.closeAll();
    }
  });
  assert.deepEqual(elsewhere.connections, []);
});

test("launch preview public socket path isolates localhost HTTP origins by port", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sockets-"));
  try {
    assert.equal(
      previewPublicSocketPath("http://v64preview-abcd1234ef56.workspace.users.localhost:3000", {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }),
      path.join(socketDir, "v64preview-abcd1234ef56--workspace--p3000.sock")
    );
    assert.equal(
      previewPublicSocketPath("http://v64preview-abcd1234ef56.workspace.users.localhost:3001", {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }),
      path.join(socketDir, "v64preview-abcd1234ef56--workspace--p3001.sock")
    );
  } finally {
    await rm(socketDir, {
      force: true,
      recursive: true
    });
  }
});

test("launch preview public socket path defaults under XDG runtime dir", () => {
  assert.equal(
    previewPublicSocketPath("https://v64preview-abcd1234ef56.workspace.users.example.test", {
      XDG_RUNTIME_DIR: "/run/user/1000"
    }),
    "/run/user/1000/vibe64/apps/v64preview-abcd1234ef56--workspace.sock"
  );
  assert.equal(
    previewPublicSocketPath("https://v64preview-abcd1234ef56.workspace.users.example.test", {
      VIBE64_PREVIEW_PROXY_SOCKET_DIR: "/srv/preview-sockets",
      XDG_RUNTIME_DIR: "/run/user/1000"
    }),
    "/srv/preview-sockets/v64preview-abcd1234ef56--workspace.sock"
  );
});

// Unix socket paths hold at most 107 bytes, and TMPDIR may name a long folder.
async function withLongTmpdir(t) {
  const longTmpdir = await mkdtemp(path.join(os.tmpdir(), `vibe64-long-tmpdir-${"x".repeat(80)}-`));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = longTmpdir;
  t.after(async () => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    await rm(longTmpdir, { force: true, recursive: true });
  });
}

test("launch preview public socket path falls back to a short per-user folder in /tmp", async (t) => {
  await withLongTmpdir(t);
  assert.equal(
    previewPublicSocketPath("https://v64preview-abcd1234ef56.workspace.users.example.test", {}),
    path.join("/tmp", `vibe64-${process.getuid()}`, "apps", "v64preview-abcd1234ef56--workspace.sock")
  );
});

test("a Preview without XDG_RUNTIME_DIR listens under a long TMPDIR", async (t) => {
  await withLongTmpdir(t);
  const parent = path.join("/tmp", `vibe64-${process.getuid()}`);
  const created = !(await stat(parent).catch(() => null));
  t.after(async () => {
    // Shared with this user's other Previews: remove only folders this test made and left empty.
    if (!created) return;
    for (const folder of [path.join(parent, "apps"), parent]) await rmdir(folder).catch(() => {});
  });
  await withTargetServer(async (target) => {
    const publicOrigin = `https://v64preview-${randomBytes(6).toString("hex")}.workspace.users.example.test`;
    const registry = createLaunchPreviewProxyRegistry({ env: {} });
    try {
      const preview = await registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId: "session-long-tmpdir",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-long-tmpdir"
      });
      assert.equal(preview.available, true, preview.error || "");
      assert.equal((await stat(previewPublicSocketPath(publicOrigin, {}))).isSocket(), true);
      for (const folder of [parent, path.join(parent, "apps")]) assert.equal((await stat(folder)).mode & 0o777, 0o700);
    } finally {
      await registry.closeAll();
    }
  });
});

// The real fallback folder is shared with this user's other Previews, so the
// check is proved on a folder of its own.
test("the temporary preview socket folder must be private to this user", async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-socket-parent-"));
  t.after(() => rm(tmpRoot, { force: true, recursive: true }));
  const parent = path.join(tmpRoot, `vibe64-${process.getuid()}`);
  await mkdir(parent, { mode: 0o755 });
  await chmod(parent, 0o755);
  await assert.rejects(assertPrivateFallbackSocketParent(path.join(parent, "apps")),
    /must be a private folder owned by this user/u);

  await chmod(parent, 0o700);
  await assertPrivateFallbackSocketParent(path.join(parent, "apps"));
});

test("launch preview proxy prunes only stale sockets that match its managed namespace", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-prune-"));
  const staleSocketPath = path.join(socketDir, "v64preview-aaaaaaaaaaaa--workspace.sock");
  const staleLocalSocketPath = path.join(socketDir, "v64preview-dddddddddddd--workspace--p3000.sock");
  const liveSocketPath = path.join(socketDir, "v64preview-bbbbbbbbbbbb--workspace.sock");
  const regularPath = path.join(socketDir, "v64preview-cccccccccccc--workspace.sock");
  const unrelatedPath = path.join(socketDir, "somebody-else.sock");
  const staleServer = createServer();
  const staleLocalServer = createServer();
  const liveServer = createServer();
  try {
    await Promise.all([
      listenOnUnixSocket(staleServer, staleSocketPath),
      listenOnUnixSocket(liveServer, liveSocketPath),
      listenOnUnixSocket(staleLocalServer, staleLocalSocketPath)
    ]);
    await writeFile(regularPath, "not a socket");
    await writeFile(unrelatedPath, "unrelated");

    const result = await pruneStalePreviewSockets({
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      },
      socketHasLiveListener: async (socketPath) => socketPath === liveSocketPath
    });

    assert.equal(result.removed, 2);
    await assert.rejects(() => lstat(staleSocketPath), (error) => error?.code === "ENOENT");
    await assert.rejects(() => lstat(staleLocalSocketPath), (error) => error?.code === "ENOENT");
    assert.equal((await lstat(liveSocketPath)).isSocket(), true);
    assert.equal((await lstat(regularPath)).isFile(), true);
    assert.equal((await lstat(unrelatedPath)).isFile(), true);
    assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
  } finally {
    await Promise.all([
      closeServer(staleServer),
      closeServer(staleLocalServer),
      closeServer(liveServer)
    ]);
    await rm(socketDir, {
      force: true,
      recursive: true
    });
  }
});

test("launch preview proxy reuses an in-flight public Unix socket start", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sockets-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-concurrent12.workspace.users.example.test";
    const socketPath = previewPublicSocketPath(publicOrigin, {
      VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
    });
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }
    });
    try {
      const input = {
        previewPublicOrigin: publicOrigin,
        sessionId: "session-concurrent",
        targetHref: `${target.origin}/home?mode=dev`,
        terminalSessionId: "terminal-concurrent"
      };
      const previews = await Promise.all(Array.from({
        length: 6
      }, () => registry.ensure(input)));
      assert.equal(new Set(previews.map((preview) => preview.href)).size, 1);

      const previewUrl = new URL(previews[0].href);
      const response = await requestUnixSocket({
        headers: {
          Host: previewUrl.host
        },
        path: `${previewUrl.pathname}${previewUrl.search}`,
        socketPath
      });
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /Target home/u);
    } finally {
      await registry.closeAll();
      await rm(socketDir, {
        force: true,
        recursive: true
      });
    }
  });
});

test("an app restart keeps its Preview's origin and the token that open tabs carry", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-restart-"));
  await withTargetServer(async (firstRun) => {
    await withTargetServer(async (secondRun) => {
      const publicOrigin = "https://v64preview-123456abcdef.workspace.users.example.test";
      const env = {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      };
      const host = new URL(publicOrigin).host;
      const socketPath = previewPublicSocketPath(publicOrigin, env);
      const registry = createLaunchPreviewProxyRegistry({ env });
      const run = (target, terminalSessionId) => registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId: "session-restart",
        targetHref: `${target.origin}/home`,
        terminalSessionId
      });
      try {
        const first = await run(firstRun, "terminal-one");
        // The tab opened before the restart holds the token in its cookie.
        const bootstrap = await requestUnixSocket({
          headers: {
            Accept: "text/html",
            Host: host
          },
          path: `${new URL(first.href).pathname}${new URL(first.href).search}`,
          socketPath
        });
        assert.equal(bootstrap.statusCode, 302);
        const tabCookie = previewCookiePair(
          String(bootstrap.headers["set-cookie"]),
          previewTokenCookieName(publicOrigin)
        );

        // The restarted app listens on a new loopback port behind a new proxy.
        const second = await run(secondRun, "terminal-two");
        assert.equal(second.href, first.href);
        const reloaded = await requestUnixSocket({
          headers: {
            Accept: "text/html",
            Cookie: tabCookie,
            Host: host
          },
          path: "/home",
          socketPath
        });
        assert.equal(reloaded.statusCode, 200);
        assert.match(reloaded.body, /Target home/u);
        assert.equal(secondRun.requests.length, 1);

        // When the session ends its token is retired: a later Preview gets a new one.
        await registry.retire({ sessionId: "session-restart" });
        const nextSessionRun = await run(secondRun, "terminal-three");
        assert.notEqual(previewToken(nextSessionRun.href), previewToken(first.href));
        const retired = await requestUnixSocket({
          headers: {
            Cookie: tabCookie,
            Host: host
          },
          path: "/home",
          socketPath
        });
        assert.equal(retired.statusCode, 403);
      } finally {
        await registry.closeAll();
        await rm(socketDir, {
          force: true,
          recursive: true
        });
      }
    });
  });
});

test("a restarted app's live reload reconnects with the open tab's token, which another session's Preview refuses", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-reload-"));
  await withWebSocketTargetServer(async (firstRun) => {
    await withWebSocketTargetServer(async (secondRun) => {
      const env = {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      };
      const sessionOrigin = "https://v64preview-aaaaaaaaaaaa.workspace.users.example.test";
      const otherSessionOrigin = "https://v64preview-bbbbbbbbbbbb.workspace.users.example.test";
      const registry = createLaunchPreviewProxyRegistry({ env });
      const preview = (sessionId, publicOrigin, target, terminalSessionId) => registry.ensure({
        previewPublicOrigin: publicOrigin,
        sessionId,
        targetHref: `${target.origin}/hmr`,
        terminalSessionId
      });
      const liveReload = (publicOrigin, token) => connectWebSocket(
        `ws+unix:${previewPublicSocketPath(publicOrigin, env)}:/hmr`,
        {
          headers: {
            Cookie: `${previewTokenCookieName(publicOrigin)}=${token}`,
            Host: new URL(publicOrigin).host
          }
        }
      );
      try {
        const tabToken = previewToken((await preview("session-reload", sessionOrigin, firstRun, "terminal-one")).href);
        const otherSession = await preview("session-other", otherSessionOrigin, firstRun, "terminal-other");
        await preview("session-reload", sessionOrigin, secondRun, "terminal-two");

        const reconnected = await liveReload(sessionOrigin, tabToken);
        assert.equal(reconnected.ok, true);
        assert.equal(await sendWebSocketMessage(reconnected.socket, "ping"), "echo:ping");
        reconnected.socket.close();
        assert.equal(firstRun.upgradeRequests.length, 0);
        assert.equal(secondRun.upgradeRequests.length, 1);
        assert.equal(secondRun.upgradeRequests[0].cookie, "", "the app never sees the Preview's token cookie");

        assert.notEqual(previewToken(otherSession.href), tabToken);
        const refused = await liveReload(otherSessionOrigin, tabToken);
        assert.equal(refused.ok, false);
        assert.equal(refused.statusCode, 403);
        const refusedPage = await requestUnixSocket({
          headers: {
            Host: new URL(otherSessionOrigin).host
          },
          path: `/hmr?${PREVIEW_PROXY_TOKEN_QUERY_PARAM}=${tabToken}`,
          socketPath: previewPublicSocketPath(otherSessionOrigin, env)
        });
        assert.equal(refusedPage.statusCode, 403);
        assert.equal(firstRun.upgradeRequests.length, 0);
      } finally {
        await registry.closeAll();
        await rm(socketDir, {
          force: true,
          recursive: true
        });
      }
    });
  });
});

test("launch preview proxy does not unlink a live public Unix socket owned outside the registry", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sockets-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-liveowned123.workspace.users.example.test";
    const socketPath = previewPublicSocketPath(publicOrigin, {
      VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
    });
    const externalServer = createServer((_request, response) => {
      response.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8"
      });
      response.end("external listener");
    });
    await new Promise((resolve, reject) => {
      externalServer.once("error", reject);
      externalServer.listen(socketPath, () => {
        externalServer.off("error", reject);
        resolve();
      });
    });
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }
    });
    try {
      await assert.rejects(
        () => registry.ensure({
          previewPublicOrigin: publicOrigin,
          sessionId: "session-live-owned",
          targetHref: `${target.origin}/home`,
          terminalSessionId: "terminal-live-owned"
        }),
        (error) => {
          assert.equal(error?.code, "EADDRINUSE");
          assert.match(String(error?.message || ""), /live listener/u);
          return true;
        }
      );

      const response = await requestUnixSocket({
        headers: {
          Host: new URL(publicOrigin).host
        },
        socketPath
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.body, "external listener");
    } finally {
      await registry.closeAll();
      await new Promise((resolve) => {
        externalServer.close(() => resolve());
      });
      await rm(socketDir, {
        force: true,
        recursive: true
      });
    }
  });
});

test("launch preview proxy keeps public tokens valid after local status ensures", async () => {
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sockets-"));
  await withTargetServer(async (target) => {
    const publicOrigin = "https://v64preview-tokenstable1.workspace.users.example.test";
    const registry = createLaunchPreviewProxyRegistry({
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      }
    });
    try {
      const scope = {
        sessionId: "session-token-stable",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-token-stable"
      };
      const publicPreview = await registry.ensure({
        ...scope,
        previewPublicOrigin: publicOrigin
      });
      const publicUrl = new URL(publicPreview.href);
      const publicSocketPath = previewPublicSocketPath(publicOrigin, {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir
      });

      const localPreview = await registry.ensure(scope);
      assert.notEqual(new URL(localPreview.href).origin, publicOrigin);
      assert.equal((await fetch(localPreview.href)).status, 200);

      const stillPublic = await requestUnixSocket({
        headers: {
          Host: publicUrl.host
        },
        path: `${publicUrl.pathname}${publicUrl.search}`,
        socketPath: publicSocketPath
      });
      assert.equal(stillPublic.statusCode, 200);
      assert.match(stillPublic.body, /Target home/u);

      const publicAgain = await registry.ensure({
        ...scope,
        previewPublicOrigin: publicOrigin
      });
      assert.equal(publicAgain.href, publicPreview.href);
    } finally {
      await registry.closeAll();
      await rm(socketDir, {
        force: true,
        recursive: true
      });
    }
  });
});

test("launch preview proxy refuses another project's token for the same session id", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const alpha = await runWithProjectRequestContext({
        slug: "alpha_1",
        targetRoot: "/tmp/vibe64/alpha_1"
      }, () => registry.ensure({
        sessionId: "same-session",
        targetHref: `${target.origin}/alpha`,
        terminalSessionId: "same-terminal"
      }));
      const beta = await runWithProjectRequestContext({
        slug: "beta_2",
        targetRoot: "/tmp/vibe64/beta_2"
      }, () => registry.ensure({
        sessionId: "same-session",
        targetHref: `${target.origin}/beta`,
        terminalSessionId: "same-terminal"
      }));

      assert.notEqual(new URL(alpha.href).origin, new URL(beta.href).origin);

      const alphaToken = new URL(alpha.href).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      const betaWithAlphaToken = new URL(beta.href);
      betaWithAlphaToken.searchParams.set(PREVIEW_PROXY_TOKEN_QUERY_PARAM, alphaToken);

      const wrongScopeResponse = await fetch(betaWithAlphaToken);
      assert.equal(wrongScopeResponse.status, 403);

      const betaResponse = await fetch(beta.href);
      assert.equal(betaResponse.status, 200);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy does not inject JSKIT auth cookies into ordinary requests", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "ordinary-request");
      const preview = await registry.ensure({
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });

      const response = await fetch(previewPath(preview.href, "/echo-cookie"), {
        headers: {
          Cookie: `${previewTokenCookieName(new URL(preview.href).origin)}=should-be-stripped; target_cookie=target`
        }
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.match(payload.cookie, /target_cookie=target/u);
      assert.doesNotMatch(payload.cookie, /jskit_local_access_token/u);
      assert.doesNotMatch(payload.cookie, /jskit_local_refresh_token/u);
      assert.doesNotMatch(payload.cookie, /vibe64_preview_token/u);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy preserves browser-owned native JSKIT auth cookies", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "native-cookie");
      const preview = await registry.ensure({
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });

      const response = await fetch(previewPath(preview.href, "/echo-cookie"), {
        headers: {
          Cookie: [
            `${previewTokenCookieName(new URL(preview.href).origin)}=should-be-stripped`,
            "target_cookie=target",
            "jskit_local_access_token=real-access",
            "jskit_local_refresh_token=real-refresh"
          ].join("; ")
        }
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.match(payload.cookie, /target_cookie=target/u);
      assert.match(payload.cookie, /jskit_local_access_token=real-access/u);
      assert.match(payload.cookie, /jskit_local_refresh_token=real-refresh/u);
      assert.doesNotMatch(payload.cookie, /vibe64_preview_token/u);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy treats a retired preview auth kind as no preview auth", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure({
        previewAuth: {
          kind: "vibe64-self",
          sessionId: "session-retired-auth",
          targetHref: `${target.origin}/home`,
          terminalSessionId: "terminal-retired-auth"
        },
        sessionId: "session-retired-auth",
        targetHref: `${target.origin}/home`,
        terminalSessionId: "terminal-retired-auth"
      });

      const response = await fetch(previewPath(preview.href, "/echo-cookie"), {
        headers: {
          Cookie: [
            `${previewTokenCookieName(new URL(preview.href).origin)}=should-be-stripped`,
            "target_cookie=target",
            "vibe64_session_self=browser-session"
          ].join("; ")
        }
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.cookie, "target_cookie=target; vibe64_session_self=browser-session");
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy delegates identity exchange to the app-owned command", async () => {
  await withTargetServer(async (target) => {
    const invocations = [];
    const executePreviewIdentityCommand = async (input) => {
        invocations.push(input);
        return {
          identity: {
            displayName: "Alice",
            email: "alice@example.com",
            userId: "user-alice"
          },
          ok: true,
          setCookie: ["application_session=app-native-alice; Path=/; HttpOnly; SameSite=Lax"],
          signedOut: false,
          statusCode: 200
        };
      };
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = {
        ...commandPreviewAuth(target.origin, "application-command"),
        identityTypes: [PREVIEW_IDENTITY_SELECTOR_EMAIL],
        kind: APPLICATION_COMMAND_PREVIEW_AUTH_KIND
      };
      const preview = await registry.ensure({
        executePreviewIdentityCommand,
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });
      const grant = createPreviewIdentityGrant(
        previewAuth,
        previewLoginSelection(PREVIEW_IDENTITY_SELECTOR_EMAIL, "alice@example.com")
      );
      const response = await fetch(previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH), {
        body: JSON.stringify({ grant }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });

      assert.equal(response.status, 200);
      assert.equal(invocations.length, 1);
      assert.deepEqual(invocations[0].selection, previewLoginSelection(
        PREVIEW_IDENTITY_SELECTOR_EMAIL,
        "alice@example.com"
      ));
      assert.equal(invocations[0].previewAuth.terminalSessionId, previewAuth.terminalSessionId);
      assert.deepEqual(await response.json(), {
        identity: {
          displayName: "Alice",
          email: "alice@example.com",
          login: "",
          selector: {
            type: PREVIEW_IDENTITY_SELECTOR_EMAIL,
            value: "alice@example.com"
          },
          userId: "user-alice",
          username: ""
        },
        ok: true
      });
      assert.match(response.headers.get("set-cookie") || "", /application_session=app-native-alice/u);
      assert.equal(target.requests.filter((request) => request.url.startsWith("/api/")).length, 0);

      const replay = await fetch(previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH), {
        body: JSON.stringify({ grant }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });
      assert.equal(replay.status, 409);
      assert.match((await replay.json()).error, /already been used/u);
      assert.equal(invocations.length, 1);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview identity control requires preview authorization and a valid scoped grant", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "grant-validation");
      const preview = await registry.ensure({
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });
      const controlUrl = previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH);
      const missingTokenUrl = new URL(controlUrl);
      missingTokenUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);

      const missingToken = await fetch(missingTokenUrl, {
        body: JSON.stringify({ grant: "anything" }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });
      assert.equal(missingToken.status, 403);

      const wrongMethod = await fetch(controlUrl);
      assert.equal(wrongMethod.status, 405);

      const missingGrant = await fetch(controlUrl, {
        body: JSON.stringify({}),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });
      assert.equal(missingGrant.status, 400);
      assert.equal((await missingGrant.json()).code, "vibe64_preview_identity_grant_missing");

      const validGrant = createPreviewIdentityGrant(
        previewAuth,
        previewLoginSelection(PREVIEW_IDENTITY_SELECTOR_EMAIL, "alice@example.com")
      );
      const tamperedGrant = `${validGrant.slice(0, -1)}${validGrant.endsWith("a") ? "b" : "a"}`;
      const tampered = await fetch(controlUrl, {
        body: JSON.stringify({ grant: tamperedGrant }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });
      assert.equal(tampered.status, 400);
      assert.equal((await tampered.json()).code, "vibe64_preview_identity_grant_invalid");

      const wrongScopeGrant = createPreviewIdentityGrant({
        ...previewAuth,
        terminalSessionId: "another-terminal"
      }, previewLoginSelection(PREVIEW_IDENTITY_SELECTOR_EMAIL, "alice@example.com"));
      const wrongScope = await fetch(controlUrl, {
        body: JSON.stringify({ grant: wrongScopeGrant }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });
      assert.equal(wrongScope.status, 400);
      assert.equal((await wrongScope.json()).code, "vibe64_preview_identity_grant_scope_mismatch");
      assert.equal(target.requests.filter((request) => request.url.startsWith("/api/")).length, 0);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview identity failure leaves the browser signed out with the exact app error", async () => {
  await withTargetServer(async (target) => {
    const executePreviewIdentityCommand = async () => ({
        code: "user_not_found",
        error: "User not found.",
        ok: false,
        setCookie: ["application_session=; Max-Age=0; Path=/"],
        signedOut: true,
        statusCode: 404
      });
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "missing-user");
      const preview = await registry.ensure({
        executePreviewIdentityCommand,
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });
      const grant = createPreviewIdentityGrant(
        previewAuth,
        previewLoginSelection(PREVIEW_IDENTITY_SELECTOR_EMAIL, "missing@example.com")
      );
      const response = await fetch(previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH), {
        body: JSON.stringify({ grant }),
        headers: {
          "Content-Type": "application/json",
          Cookie: "jskit_local_refresh_token=previous-session"
        },
        method: "POST"
      });

      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), {
        code: "user_not_found",
        error: "User not found.",
        ok: false,
        signedOut: true
      });
      assert.match(response.headers.get("set-cookie") || "", /application_session=; Max-Age=0/u);
      assert.equal(target.requests.filter((request) => request.url.startsWith("/api/")).length, 0);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview Guest exchange forwards native logout cookies", async () => {
  await withTargetServer(async (target) => {
    const invocations = [];
    const executePreviewIdentityCommand = async (input) => {
        invocations.push(input);
        return {
          identity: null,
          ok: true,
          setCookie: ["application_session=; Max-Age=0; Path=/"],
          signedOut: true,
          statusCode: 200
        };
      };
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "guest");
      const preview = await registry.ensure({
        executePreviewIdentityCommand,
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });
      const grant = createPreviewIdentityGrant(previewAuth, {
        operation: PREVIEW_IDENTITY_LOGOUT_OPERATION
      });
      const response = await fetch(previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH), {
        body: JSON.stringify({ grant }),
        headers: {
          "Content-Type": "application/json"
        },
        method: "POST"
      });

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        identity: null,
        ok: true
      });
      assert.match(response.headers.get("set-cookie") || "", /application_session=; Max-Age=0/u);
      assert.equal(invocations.length, 1);
      assert.equal(invocations[0].selection.operation, PREVIEW_IDENTITY_LOGOUT_OPERATION);
      assert.equal(target.requests.filter((request) => request.url.startsWith("/api/")).length, 0);
    } finally {
      await registry.closeAll();
    }
  });
});

test("separate preview browsers can exchange different identities without shared proxy state", async () => {
  await withTargetServer(async (target) => {
    const invocations = [];
    const executePreviewIdentityCommand = async (input) => {
        invocations.push(input);
        const email = input.selection.selector.value;
        const login = email.split("@", 1)[0];
        return {
          identity: {
            email,
            username: login
          },
          ok: true,
          setCookie: [`application_session=${login}; Path=/; HttpOnly`],
          signedOut: false,
          statusCode: 200
        };
      };
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "two-browsers");
      const preview = await registry.ensure({
        executePreviewIdentityCommand,
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });
      const controlUrl = previewPath(preview.href, PREVIEW_IDENTITY_CONTROL_PATH);
      const exchange = (email, browserCookie) => fetch(controlUrl, {
        body: JSON.stringify({
          grant: createPreviewIdentityGrant(previewAuth, {
            ...previewLoginSelection(PREVIEW_IDENTITY_SELECTOR_EMAIL, email)
          })
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `browser=${browserCookie}`
        },
        method: "POST"
      });

      const alice = await exchange("alice@example.com", "alice-context");
      const bob = await exchange("bob@example.com", "bob-context");
      assert.match(alice.headers.get("set-cookie") || "", /application_session=alice/u);
      assert.match(bob.headers.get("set-cookie") || "", /application_session=bob/u);
      assert.equal(invocations.length, 2);
      assert.equal(invocations[0].selection.selector.value, "alice@example.com");
      assert.equal(invocations[1].selection.selector.value, "bob@example.com");
      assert.equal(target.requests.filter((request) => request.url.startsWith("/api/")).length, 0);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy forwards provider-native JSKIT cookies from ordinary app responses", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const previewAuth = commandPreviewAuth(target.origin, "native-set-cookie");
      const preview = await registry.ensure({
        previewAuth,
        sessionId: previewAuth.sessionId,
        targetHref: previewAuth.targetHref,
        terminalSessionId: previewAuth.terminalSessionId
      });

      const response = await fetch(previewPath(preview.href, "/set-auth-cookies"));
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie") || "";
      assert.match(setCookie, /target_cookie=target/u);
      assert.match(setCookie, new RegExp(`${previewTokenCookieName(new URL(preview.href).origin)}=`, "u"));
      assert.match(setCookie, /sb_access_token=target-access/u);
      assert.match(setCookie, /sb_refresh_token=target-refresh/u);
    } finally {
      await registry.closeAll();
    }
  });
});

test("preview HTTP and WebSockets present their own origin on loopback and forward the browser origin otherwise", async () => {
  for (const transport of ["http", "websocket"]) {
    const withServer = transport === "http" ? withTargetServer : withWebSocketTargetServer;
    await withServer(async (target) => {
      const registry = createLaunchPreviewProxyRegistry({ env: process.env });
      try {
        const preview = await registry.ensure("origin-proof", `${target.origin}/api/ping`);
        const browserUrl = new URL(preview.href);
        browserUrl.hostname = "localhost";
        const origin = browserUrl.origin;
        for (const browserOrigin of [origin, `${origin}.foreign.invalid`, "https://foreign.invalid", "null", undefined]) {
          const headers = {
            Forwarded: "host=spoofed.invalid;proto=https",
            "X-Forwarded-Host": "spoofed.invalid",
            "X-Forwarded-Port": "443",
            "X-Forwarded-Proto": "https",
            "X-Forwarded-For": "203.0.113.9",
            ...(browserOrigin === undefined ? {} : { Origin: browserOrigin })
          };
          if (transport === "http") {
            const response = await fetch(browserUrl, { headers });
            assert.equal(response.status, 200);
            await response.text();
          } else {
            const connection = await connectWebSocket(previewWebSocketHref(browserUrl.href), { headers });
            assert.equal(connection.ok, true);
            assert.equal(await sendWebSocketMessage(connection.socket, "origin-proof"), "echo:origin-proof");
            connection.socket.close();
            await waitForWebSocketClose(connection.socket);
          }
          const forwarded = (target.requests || target.upgradeRequests).at(-1);
          assert.equal(forwarded.origin, browserOrigin === origin ? target.origin : browserOrigin);
          assert.equal(forwarded.forwardedProto, "http");
          assert.equal(forwarded.forwardedHost, browserOrigin === origin ? undefined : browserUrl.host);
          assert.equal(forwarded.forwardedPort, browserOrigin === origin ? undefined : browserUrl.port);
          assert.equal(forwarded.forwarded, undefined);
          assert.equal(forwarded.forwardedFor, "127.0.0.1");
        }
      } finally {
        await registry.closeAll();
      }
    });
  }
});

test("a form post presented on loopback returns its page on the preview origin", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure("form-origin", `${target.origin}/form-page`);
      const browserUrl = new URL(preview.href);
      const page = async (origin) => {
        const response = await fetch(browserUrl, {
          body: "name=value",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
          method: "POST"
        });
        assert.equal(response.status, 200);
        return response.text();
      };
      const own = await page(browserUrl.origin);
      assert.equal(target.requests.at(-1).forwardedHost, undefined);
      assert.match(own, new RegExp(`href="${browserUrl.origin}/app.css"`, "u"));
      assert.match(own, new RegExp(`action="${browserUrl.origin}/form-page"`, "u"));
      assert.ok(own.includes(`${browserUrl.origin.replaceAll("/", "\\/")}\\/home`));
      assert.ok(own.includes(`href="${target.origin}0/other"`));
      const foreign = await page("https://foreign.invalid");
      assert.match(foreign, new RegExp(`href="${browserUrl.origin}/app.css"`, "u"));
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy forwards tokenized WebSocket upgrades without leaking token material", async () => {
  await withWebSocketTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure({
        sessionId: "session-websocket",
        targetHref: `${target.origin}/hmr?definePage&vue&lang.tsx`,
        terminalSessionId: "terminal-websocket"
      });
      assert.match(preview.href, /\?definePage&vue&lang\.tsx&vibe64_preview_token=/u);

      const accepted = await connectWebSocket(previewWebSocketHref(preview.href));
      assert.equal(accepted.ok, true);
      const reply = await sendWebSocketMessage(accepted.socket, "ping");
      assert.equal(reply, "echo:ping");
      accepted.socket.close();

      assert.equal(target.upgradeRequests.length, 1);
      assert.equal(target.upgradeRequests[0].url, "/hmr?definePage&vue&lang.tsx");
      assert.equal(target.upgradeRequests[0].cookie, "target_cookie=target");

      const missingTokenHref = previewWebSocketHref(preview.href, {
        token: ""
      });
      const missing = await connectWebSocket(missingTokenHref);
      assert.equal(missing.ok, false);
      assert.equal(missing.statusCode, 403);

      const wrongTokenHref = previewWebSocketHref(preview.href, {
        token: "wrong-token"
      });
      const wrong = await connectWebSocket(wrongTokenHref);
      assert.equal(wrong.ok, false);
      assert.equal(wrong.statusCode, 403);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy close resolves while a browser WebSocket is still open", async () => {
  await withWebSocketTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    const preview = await registry.ensure({
      sessionId: "session-websocket-close",
      targetHref: `${target.origin}/hmr`,
      terminalSessionId: "terminal-websocket-close"
    });
    const accepted = await connectWebSocket(previewWebSocketHref(preview.href));
    assert.equal(accepted.ok, true);

    await withTimeout(
      registry.closeAll(),
      1000,
      "Preview proxy close should not wait for browser WebSocket clients to disconnect."
    );
    await waitForWebSocketClose(accepted.socket);
    await waitForCondition(
      () => target.targetSockets.size === 0,
      "Preview proxy close should destroy upstream WebSocket sockets."
    );
  });
});

test("launch preview proxy keeps idle WebSocket upgrades alive until proxy close", async () => {
  await withWebSocketTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({
      env: process.env,
      socketIdleTimeoutMs: 50
    });
    try {
      const preview = await registry.ensure({
        sessionId: "session-websocket-idle-timeout",
        targetHref: `${target.origin}/hmr`,
        terminalSessionId: "terminal-websocket-idle-timeout"
      });
      const accepted = await connectWebSocket(previewWebSocketHref(preview.href));
      assert.equal(accepted.ok, true);

      // jskit-test: fixed-wait - the window, twice the proxy's 50 ms socket idle timeout, in which the idle upgrade must stay open: the timer that would close it is the proxy's net.Socket#setTimeout (launchPreviewConnections.js) on a socket the test cannot reach, which runs on Node's internal timers that t.mock.timers does not fake, and a socket left open fires no event, so only real time past the timeout shows it was never armed
      await delay(100);
      assert.equal(accepted.socket.readyState, WebSocket.OPEN);
      const update = new Promise((resolve, reject) => {
        accepted.socket.once("message", (data) => resolve(data.toString()));
        accepted.socket.once("error", reject);
      });
      assert.equal(target.webSockets.size, 1);
      target.webSockets.values().next().value.send("vite-hot-update");
      assert.equal(
        await withTimeout(update, 1000, "Timed out waiting for the delayed hot update."),
        "vite-hot-update"
      );

      await registry.closeAll();
      await waitForWebSocketClose(accepted.socket);
      await waitForCondition(
        () => target.targetSockets.size === 0,
        "Preview proxy close should destroy upstream WebSocket sockets."
      );
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy handles client abort during rejected WebSocket upgrade", async () => {
  await withRejectedUpgradeTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure({
        sessionId: "session-websocket-rejected-abort",
        targetHref: `${target.origin}/hmr`,
        terminalSessionId: "terminal-websocket-rejected-abort"
      });

      // The target keeps writing its rejection's body after the browser went away; once its socket has closed, the
      // proxy has handled every chunk it could still forward.
      const uncaught = await captureUncaughtException(async () => {
        await abortRejectedWebSocketUpgrade(previewWebSocketHref(preview.href));
        await target.upgradeClosed;
      });

      assert.equal(uncaught, null);
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview proxy rewrites same-origin redirects to the proxy origin", () => {
  assert.equal(
    proxiedLocation("/home", {
      proxyOrigin: "http://127.0.0.1:4200",
      targetOrigin: "http://127.0.0.1:4103"
    }),
    "http://127.0.0.1:4200/home"
  );
  assert.equal(
    proxiedLocation("http://example.com/home", {
      proxyOrigin: "http://127.0.0.1:4200",
      targetOrigin: "http://127.0.0.1:4103"
    }),
    "http://example.com/home"
  );
});

test("launch preview proxy keeps target redirects on clean proxy URLs", () => {
  assert.equal(
    proxiedLocation("/auth/login?returnTo=/home%3Fmode%3Ddev", {
      proxyOrigin: "https://v64preview-abcd1234ef56.workspace.users.example.test",
      targetOrigin: "http://127.0.0.1:4100",
      token: "preview-token"
    }),
    "https://v64preview-abcd1234ef56.workspace.users.example.test/auth/login?returnTo=/home%3Fmode%3Ddev"
  );
});

test("launch preview proxy strips only its token while preserving app query flags", async () => {
  await withTargetServer(async (target) => {
    const registry = createLaunchPreviewProxyRegistry({ env: process.env });
    try {
      const preview = await registry.ensure("session-query-flags", `${target.origin}/home`);
      const previewUrl = new URL(preview.href);
      const token = previewUrl.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
      const proxiedModuleUrl = `${previewUrl.origin}/echo-url?definePage&vue&lang.tsx&${PREVIEW_PROXY_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`;

      const response = await fetch(proxiedModuleUrl);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        url: "/echo-url?definePage&vue&lang.tsx"
      });
    } finally {
      await registry.closeAll();
    }
  });
});

test("launch preview token stripping preserves valueless query parameters", () => {
  assert.equal(
    stripPreviewTokenQueryParam("?definePage&vue&lang.tsx&vibe64_preview_token=abc"),
    "?definePage&vue&lang.tsx"
  );
  assert.equal(
    stripPreviewTokenQueryParam("?vibe64_preview_token=abc&definePage&vue&lang.tsx"),
    "?definePage&vue&lang.tsx"
  );
  assert.equal(
    stripPreviewTokenQueryParam("?definePage=&vue=&lang.tsx=&vibe64_preview_token=abc"),
    "?definePage=&vue=&lang.tsx="
  );
});

test("launch preview token appending preserves valueless query parameters", () => {
  assert.equal(
    appendPreviewTokenQueryParam("?definePage&vue&lang.tsx", "abc"),
    "?definePage&vue&lang.tsx&vibe64_preview_token=abc"
  );
  assert.equal(
    appendPreviewTokenQueryParam("", "abc"),
    "?vibe64_preview_token=abc"
  );
});

/**
 * Runs the starting page's script with each check answered in turn, its timers
 * firing at once, until it reloads or the answers run out.
 */
async function startingPageOutcome(html, answers) {
  const script = /<script>(?<source>.*)<\/script>/su.exec(html).groups.source;
  const pending = [...answers];
  const outcome = { reloads: 0, requests: [], waits: [] };
  await new Promise((finished) => {
    vm.runInNewContext(script, {
      fetch(href, options) {
        outcome.requests.push({ ...options, headers: { ...options.headers }, href });
        return pending.shift()();
      },
      location: {
        href: "http://preview.test/home",
        reload() {
          outcome.reloads += 1;
          finished();
        }
      },
      setTimeout(check, delay) {
        outcome.waits.push(delay);
        if (pending.length > 0) check();
        else finished();
      }
    });
  });
  return outcome;
}

test("launch preview proxy serves stable starting HTML while the target is unavailable", async () => {
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    const preview = await registry.ensure("session-unavailable", "http://127.0.0.1:9/home");
    const previewUrl = new URL(preview.href);
    const cleanPreviewUrl = new URL(preview.href);
    cleanPreviewUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
    const previewCookieName = previewTokenCookieName(previewUrl.origin);

    const bootstrapResponse = await fetch(preview.href, {
      headers: {
        Accept: "text/html"
      },
      redirect: "manual"
    });
    assert.equal(bootstrapResponse.status, 302);
    assert.equal(bootstrapResponse.headers.get("location"), cleanPreviewUrl.toString());
    const bootstrapCookie = bootstrapResponse.headers.get("set-cookie");
    assert.match(bootstrapCookie, new RegExp(`${previewCookieName}=`, "u"));

    const htmlResponse = await fetch(cleanPreviewUrl, {
      headers: {
        Accept: "text/html",
        Cookie: previewCookiePair(bootstrapCookie, previewCookieName)
      }
    });
    const html = await htmlResponse.text();
    assert.equal(htmlResponse.status, 503);
    assert.match(html, /Starting preview\./u);
    assert.doesNotMatch(html, /http-equiv="refresh"/u);

    const answers = (status) => async () => ({ status });
    const waiting = await startingPageOutcome(html, [answers(503), async () => {
      throw new TypeError("Failed to fetch");
    }]);
    assert.equal(waiting.reloads, 0);
    assert.deepEqual(waiting.waits, [1000, 1000, 1000]);
    // Its checks name themselves, so none is a page load, even from a browser that names no destination.
    assert.deepEqual(waiting.requests[0], {
      cache: "no-store",
      headers: { Accept: "text/html", "X-Vibe64-Preview-Check": "1" },
      href: "http://preview.test/home",
      redirect: "manual"
    });
    // A redirect left unfollowed reads as status 0.
    for (const status of [200, 404, 0]) {
      assert.equal((await startingPageOutcome(html, [answers(503), answers(status)])).reloads, 1);
    }

    const apiResponse = await fetch(previewPath(preview.href, "/api/ping"), {
      headers: {
        Accept: "application/json"
      }
    });
    assert.equal(apiResponse.status, 502);
    assert.match(await apiResponse.text(), /Launch preview proxy failed:/u);
  } finally {
    await registry.closeAll();
  }
});

test("launch preview proxy records a page load that got the starting page and the real page served after it", async () => {
  const target = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<h1>App</h1>");
  });
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  const { port } = target.address();
  await new Promise(resolve => target.close(resolve));
  const records = [];
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    const preview = await registry.ensure({
      recordFrameLoad: record => records.push(record),
      sessionId: "session-frame-loads"
    }, `http://127.0.0.1:${port}/home`);
    const previewUrl = new URL(preview.href);
    previewUrl.pathname = "/reset/secret-in-path";
    previewUrl.searchParams.set("code", "secret-in-query");
    previewUrl.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
    const bootstrap = await fetch(preview.href, { headers: { Accept: "text/html" }, redirect: "manual" });
    const cookieName = previewTokenCookieName(previewUrl.origin);
    const cookie = previewCookiePair(bootstrap.headers.get("set-cookie"), cookieName);
    const load = async (destination) => {
      const response = await fetch(previewUrl, {
        headers: { Accept: "text/html", Cookie: cookie, "Sec-Fetch-Dest": destination },
        redirect: "manual"
      });
      await response.text();
      return response.status;
    };

    assert.equal(await load("iframe"), 503);
    assert.equal(await load("empty"), 503);
    assert.equal(await load("iframe"), 503);
    assert.deepEqual(records, [{ reason: "starting_page", status: "frame-load" }]);

    await new Promise(resolve => target.listen(port, "127.0.0.1", resolve));
    assert.equal(await load("empty"), 200);
    assert.equal(records.length, 1);
    assert.equal(await load("iframe"), 200);
    assert.equal(await load("iframe"), 200);
    assert.deepEqual(records, [
      { reason: "starting_page", status: "frame-load" },
      { details: { httpStatus: 200 }, reason: "first_page", status: "frame-load" }
    ]);
    assert.doesNotMatch(JSON.stringify(records), /secret|token|\/reset/u);
  } finally {
    await registry.closeAll();
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
  }
});

test("a Preview page load is activity at most once a minute; its assets and live-reload socket never are", async () => {
  await withWebSocketTargetServer(async (target) => {
    let now = 1_000_000;
    let activity = 0;
    const registry = createLaunchPreviewProxyRegistry({ env: process.env, nowMs: () => now });
    try {
      const preview = await registry.ensure({
        onActivity: () => { activity += 1; },
        sessionId: "session-activity",
        targetHref: `${target.origin}/`,
        terminalSessionId: "terminal-activity"
      });
      const socket = await connectWebSocket(previewWebSocketHref(preview.href));
      assert.equal(socket.ok, true);
      socket.socket.close();
      assert.equal(target.upgradeRequests.length, 1);
      await (await fetch(previewPath(preview.href, "/app.js"), {
        headers: { Accept: "*/*", "Sec-Fetch-Dest": "script" }
      })).text();
      assert.equal(activity, 0);

      const load = async () => (await fetch(preview.href, {
        headers: { Accept: "text/html", "Sec-Fetch-Dest": "iframe" },
        redirect: "manual"
      })).status;
      assert.equal(await load(), 302);
      assert.equal(await load(), 302);
      assert.equal(activity, 1);
      now += 59_999;
      await load();
      assert.equal(activity, 1);
      now += 1;
      await load();
      assert.equal(activity, 2);
    } finally {
      await registry.closeAll();
    }
  });
});

test("the starting page's checks of its own address are not someone looking at the Preview; a page load is", async () => {
  // An app that is not answering: every page request gets the starting page, which checks its address once a second.
  const target = createServer();
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  const { port } = target.address();
  await new Promise(resolve => target.close(resolve));
  let activity = 0;
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    const preview = await registry.ensure({
      onActivity: () => { activity += 1; },
      sessionId: "session-starting-checks"
    }, `http://127.0.0.1:${port}/home`);
    const previewUrl = new URL(preview.href);
    const cookie = `${previewTokenCookieName(previewUrl.origin)}=${previewToken(preview.href)}`;
    const ask = async (destination) => {
      const response = await fetch(new URL("/home", previewUrl.origin), {
        headers: { Accept: "text/html", Cookie: cookie, "Sec-Fetch-Dest": destination },
        redirect: "manual"
      });
      await response.text();
      return response.status;
    };

    // The starting page's script fetches with Accept: text/html, which the browser names as no document (empty).
    for (let check = 0; check < 3; check += 1) assert.equal(await ask("empty"), 503);
    assert.equal(activity, 0, "a hidden tab left on the starting page keeps nothing awake");
    // A plain-HTTP origin, or an older Safari, sends no Sec-Fetch-Dest: the check names itself with its own header.
    const plainCheck = await new Promise((resolve, reject) => {
      const request = httpRequest(new URL("/home", previewUrl.origin), {
        headers: { Accept: "text/html", Cookie: cookie, "X-Vibe64-Preview-Check": "1" }
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
      request.end();
    });
    assert.equal(plainCheck, 503);
    assert.equal(activity, 0, "a check with the check header and no Sec-Fetch-Dest is no page load");
    assert.equal(await ask("document"), 503);
    assert.equal(activity, 1);
  } finally {
    await registry.closeAll();
  }
});

test("the bridge's presence beacon is activity the Preview answers itself, once it admits the page", async () => {
  await withTargetServer(async (target) => {
    let now = 1_000_000;
    let activity = 0;
    const registry = createLaunchPreviewProxyRegistry({ env: process.env, nowMs: () => now });
    try {
      const preview = await registry.ensure({
        onActivity: () => { activity += 1; },
        sessionId: "session-presence"
      }, `${target.origin}/home`);
      const cookie = await previewBootstrapCookie(preview.href);
      assert.equal(activity, 1);
      now += 60_000;
      const presence = new URL(PREVIEW_PRESENCE_PATH, new URL(preview.href).origin);

      const refused = await fetch(presence, { method: "POST" });
      await refused.text();
      assert.equal(refused.status, 403);
      assert.equal(activity, 1);

      const answered = await fetch(presence, { headers: { Cookie: cookie }, method: "POST" });
      assert.equal(answered.status, 204);
      assert.equal(await answered.text(), "");
      assert.equal(activity, 2);
      assert.deepEqual(target.requests, []);
    } finally {
      await registry.closeAll();
    }
  });
});

test("a module the page asks for while its app restarts is answered by the restarted app", async (t) => {
  // Each path the app, away, refused the Preview, as Node's HTTP client reports it.
  const refused = [];
  const onError = ({ error, request }) => {
    if (error?.code === "ECONNREFUSED") refused.push(new URL(request.path, "http://app").pathname);
  };
  subscribe("http.client.request.error", onError);
  t.after(() => unsubscribe("http.client.request.error", onError));
  const seen = [];
  let dropNext = false;
  const target = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (dropNext) {
      // A restarting dev server closes the connections it has not answered yet.
      dropNext = false;
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end(`export default ${JSON.stringify(request.url)};`);
  });
  const listen = (port = 0) => new Promise(resolve => target.listen(port, "127.0.0.1", resolve));
  const stop = () => {
    target.closeAllConnections();
    return new Promise(resolve => target.close(resolve));
  };
  await listen();
  const { port } = target.address();
  await stop();
  const targetRestartWaitMs = 5000;
  const registry = createLaunchPreviewProxyRegistry({ env: process.env, targetRestartWaitMs });
  try {
    const preview = await registry.ensure("session-restart-wait", `http://127.0.0.1:${port}/home`);
    const cookie = await previewBootstrapCookie(preview.href);
    const load = (pathname, init = {}) => fetch(`${new URL(preview.href).origin}${pathname}`, {
      ...init,
      headers: { Accept: "*/*", Cookie: cookie }
    });

    // An app that has never answered is still starting: the starting page comes at once.
    const askedAt = Date.now();
    const starting = await load("/src/main.js");
    assert.equal(starting.status, 503);
    assert.match(await starting.text(), /Starting preview\./u);
    assert.ok(Date.now() - askedAt < targetRestartWaitMs / 2);

    await listen(port);
    assert.equal((await load("/src/app.js")).status, 200);

    // The app stops listening for a moment, as Vite does when `.env` changes.
    await stop();
    refused.length = 0;
    const waiting = load("/src/main.js");
    // The app comes back once the Preview, waiting the restart out, has been refused by it.
    await waitForCondition(() => refused.includes("/src/main.js"), "the Preview tried the app while it was away", { timeoutMs: 5000 });
    await listen(port);
    const restarted = await waiting;
    assert.equal(restarted.status, 200);
    assert.equal(await restarted.text(), "export default \"/src/main.js\";");

    dropNext = true;
    const dropped = await load("/src/pages/home.vue");
    assert.equal(dropped.status, 200);
    assert.equal(await dropped.text(), "export default \"/src/pages/home.vue\";");
    assert.equal(seen.filter(entry => entry === "GET /src/pages/home.vue").length, 2);

    // A request with a body is never sent twice.
    dropNext = true;
    const write = await load("/api/save", { body: "once", method: "POST" });
    assert.equal(write.status, 502);
    assert.equal(seen.filter(entry => entry === "POST /api/save").length, 1);
  } finally {
    await registry.closeAll();
    if (target.listening) await stop();
  }
});

test("a terminal session's frame load records stop at their limit however often its target goes away", () => {
  const records = [];
  const frameLoads = createPreviewFrameLoadRecorder(record => records.push(record));
  const pageLoad = { headers: { "sec-fetch-dest": "document" } };
  for (let outage = 0; outage < PREVIEW_FRAME_LOAD_RECORD_LIMIT * 2; outage += 1) {
    frameLoads.startingPageServed(pageLoad);
    frameLoads.pageServed(pageLoad, 200);
  }
  assert.equal(records.length, PREVIEW_FRAME_LOAD_RECORD_LIMIT);
});

test("a terminal session's first real page is recorded with its status, with or without a starting page before it", () => {
  const records = [];
  const frameLoads = createPreviewFrameLoadRecorder(record => records.push(record));
  const pageLoad = { headers: { "sec-fetch-dest": "document" } };
  // The editor asks for its frame once the Preview is ready, so a normal start serves the app's page first.
  frameLoads.pageServed(pageLoad, 500);
  frameLoads.pageServed(pageLoad, 200);
  assert.deepEqual(records, [{ details: { httpStatus: 500 }, reason: "first_page", status: "frame-load" }]);
});

test("launch preview proxy gives reused HTTP connections the configured request idle window", { timeout: 15000 }, async () => {
  const sockets = [];
  const server = createServer(async (request, response) => {
    sockets.push(request.socket.remotePort);
    // jskit-test: fixed-wait - the latency of a slow save that this stand-in app simulates, past five seconds, which the reused connection must outlast: the five seconds are the socket timeout Node's global HTTP agent gives a pooled socket (the proxy passes no agent), a net.Socket#setTimeout on Node's internal timers that t.mock.timers does not fake, which the proxy must replace with its configured window when it reuses the socket; only a save that really outlasts it shows the replacement
    if (request.method === "POST") await delay(6200);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const registry = createLaunchPreviewProxyRegistry({ env: process.env, socketIdleTimeoutMs: 10000 });
  try {
    const preview = await registry.ensure("session-http-reuse", `http://127.0.0.1:${server.address().port}/api/save`);
    const warmup = await fetch(preview.href);
    assert.equal(warmup.status, 200);
    await warmup.text();
    const saved = await fetch(preview.href, { method: "POST", body: "{}" });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1], sockets[0], "exercise the same pooled upstream connection");
  } finally {
    await registry.closeAll();
    server.closeAllConnections();
    await closeServer(server);
  }
});

test("launch preview proxy cuts the browser's body off where the app cut its own, and serves the next request", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/octet-stream"
    });
    if (request.url.startsWith("/whole")) {
      response.end("whole");
      return;
    }
    // The connection ends only once the head and the first part of the body have left, so the proxy has an answer
    // whose body stops part way (destroyed at once, the head never left and the proxy answered 503 instead).
    response.write("partial", () => response.socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    const address = server.address();
    const preview = await registry.ensure("session-aborted-body", `http://127.0.0.1:${address.port}/stream`);
    const uncaught = await captureUncaughtException(async () => {
      const response = await fetch(preview.href);
      assert.equal(response.status, 200);
      // The browser's read fails because the proxy destroys (aborts) its answer at the app's cut; ending it would
      // send the last chunk and hand the truncated body over as complete.
      await assert.rejects(response.arrayBuffer());
      const next = await fetch(previewPath(preview.href, "/whole"));
      assert.equal(next.status, 200);
      assert.equal(await next.text(), "whole");
    });
    assert.equal(uncaught, null);
  } finally {
    await registry.closeAll();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
});

async function withTargetServer(callback) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const requestRecord = {
      body: "",
      origin: request.headers.origin,
      forwarded: request.headers.forwarded,
      forwardedProto: request.headers["x-forwarded-proto"],
      forwardedHost: request.headers["x-forwarded-host"],
      forwardedPort: request.headers["x-forwarded-port"],
      forwardedPrefix: request.headers["x-forwarded-prefix"],
      forwardedSsl: request.headers["x-forwarded-ssl"],
      forwardedScheme: request.headers["x-forwarded-scheme"],
      forwardedFor: request.headers["x-forwarded-for"],
      cookie: request.headers.cookie || "",
      host: request.headers.host || "",
      ifModifiedSince: request.headers["if-modified-since"] || "",
      ifNoneMatch: request.headers["if-none-match"] || "",
      method: request.method || "GET",
      url: request.url || ""
    };
    requests.push(requestRecord);
    if (request.url === "/forwarded-redirect") {
      const protocol = request.headers["x-forwarded-proto"] || "http";
      response.writeHead(302, {
        Location: `${protocol}://${request.headers.host}/home`,
        "Set-Cookie": `target_session=example; HttpOnly${protocol === "https" ? "; Secure" : ""}`
      });
      response.end();
      return;
    }
    if (request.url === "/form-page") {
      const origin = `${request.headers["x-forwarded-proto"] || "http"}://${request.headers["x-forwarded-host"] || request.headers.host}`;
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<html><head><link rel="stylesheet" href="${origin}/app.css"></head><body><form action="${origin}/form-page"></form><a href="http://${request.headers.host}0/other">port</a><script>const app = ${JSON.stringify({ url: `${origin}/home` }).replaceAll("/", "\\/")};</script></body></html>`);
      return;
    }
    if (request.url === "/echo-body") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        body: Buffer.concat(chunks).toString("utf8"),
        contentLength: request.headers["content-length"] || "",
        method: request.method,
        transferEncoding: request.headers["transfer-encoding"] || ""
      }));
      return;
    }
    if (request.url === "/huge-html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      const chunk = "x".repeat(1024 * 1024);
      for (let index = 0; index < 17; index += 1) {
        if (!response.write(chunk)) await new Promise(resolve => response.once("drain", resolve));
      }
      response.end();
      return;
    }
    if (request.url === "/api/ping") {
      response.writeHead(200, {
        "Content-Type": "application/json"
      });
      response.end(JSON.stringify({
        ok: true
      }));
      return;
    }
    if (String(request.url || "").startsWith("/echo-url")) {
      response.writeHead(200, {
        "Content-Type": "application/json"
      });
      response.end(JSON.stringify({
        url: request.url
      }));
      return;
    }
    if (request.url === "/echo-cookie") {
      response.writeHead(200, {
        "Content-Type": "application/json"
      });
      response.end(JSON.stringify({
        cookie: request.headers.cookie || ""
      }));
      return;
    }
    if (request.url === "/set-auth-cookies") {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": [
          "target_cookie=target; Path=/",
          "sb_access_token=target-access; Path=/",
          "sb_refresh_token=target-refresh; Path=/"
        ]
      });
      response.end(JSON.stringify({
        ok: true
      }));
      return;
    }
    if (request.url === "/cached-page") {
      if (
        request.headers["if-none-match"] === "\"target-v1\"" ||
        request.headers["if-modified-since"] === "Mon, 01 Jan 2024 00:00:00 GMT"
      ) {
        response.writeHead(304, {
          ETag: "\"target-v1\""
        });
        response.end();
        return;
      }
      response.writeHead(200, {
        "Cache-Control": "no-cache",
        ETag: "\"target-v1\"",
        Expires: "Wed, 01 Jan 2025 00:00:00 GMT",
        "Last-Modified": "Mon, 01 Jan 2024 00:00:00 GMT",
        "Content-Type": "text/html; charset=utf-8"
      });
      response.end("<!doctype html><html><head><title>Cached target</title></head><body>Cached target home</body></html>");
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": "target_cookie=target; Path=/"
    });
    response.end("<!doctype html><html><head><title>Target</title></head><body>Target home</body></html>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  try {
    await callback({
      origin: `http://127.0.0.1:${address.port}`,
      requests
    });
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function withWebSocketTargetServer(callback) {
  const upgradeRequests = [];
  const targetSockets = new Set();
  const server = createServer((request, response) => {
    response.writeHead(404, {
      "Content-Type": "text/plain; charset=utf-8"
    });
    response.end("Not found");
  });
  const websocketServer = new WebSocketServer({
    noServer: true
  });
  websocketServer.on("connection", (socket) => {
    socket.on("message", (message) => {
      socket.send(`echo:${message.toString()}`);
    });
  });
  server.on("upgrade", (request, socket, head) => {
    upgradeRequests.push({
      origin: request.headers.origin,
      forwarded: request.headers.forwarded,
      forwardedProto: request.headers["x-forwarded-proto"],
      forwardedHost: request.headers["x-forwarded-host"],
      forwardedPort: request.headers["x-forwarded-port"],
      forwardedFor: request.headers["x-forwarded-for"],
      cookie: request.headers.cookie || "",
      url: request.url
    });
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit("connection", websocket, request);
    });
  });
  server.on("connection", (socket) => {
    targetSockets.add(socket);
    socket.once("close", () => {
      targetSockets.delete(socket);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  try {
    await callback({
      origin: `http://127.0.0.1:${address.port}`,
      targetSockets,
      upgradeRequests,
      webSockets: websocketServer.clients
    });
  } finally {
    websocketServer.close();
    for (const socket of [...targetSockets]) {
      socket.destroy();
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function withRejectedUpgradeTargetServer(callback) {
  const server = createServer();
  const upgradeClosed = Promise.withResolvers();
  server.on("upgrade", (_request, socket) => {
    let interval = null;
    socket.on("error", () => {
      clearInterval(interval);
    });
    socket.write([
      "HTTP/1.1 401 Unauthorized",
      "Content-Type: text/plain; charset=utf-8",
      "Connection: close",
      "",
      ""
    ].join("\r\n"));
    let writes = 0;
    interval = setInterval(() => {
      writes += 1;
      if (writes > 20) {
        clearInterval(interval);
        socket.end();
        return;
      }
      socket.write("rejected upgrade body chunk\n");
    }, 10);
    socket.on("close", () => {
      clearInterval(interval);
      upgradeClosed.resolve();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  try {
    await callback({
      origin: `http://127.0.0.1:${address.port}`,
      // Settles once the rejected upgrade's socket has closed.
      upgradeClosed: upgradeClosed.promise
    });
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
}

function commandPreviewAuth(targetOrigin = "", suffix = "identity") {
  return {
    identityTypes: [PREVIEW_IDENTITY_SELECTOR_EMAIL],
    kind: APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
    projectScope: `project:${suffix}`,
    secret: TEST_PREVIEW_IDENTITY_SECRET,
    sessionSourceRoot: `/tmp/vibe64-preview-${suffix}`,
    sessionId: `session-${suffix}`,
    targetHref: `${targetOrigin}/home`,
    terminalSessionId: `terminal-${suffix}`
  };
}

function previewLoginSelection(type = PREVIEW_IDENTITY_SELECTOR_EMAIL, value = "") {
  return {
    operation: PREVIEW_IDENTITY_LOGIN_OPERATION,
    selector: {
      type,
      value
    }
  };
}

function previewPath(previewHref = "", pathname = "/") {
  const previewUrl = new URL(previewHref);
  const nextUrl = new URL(pathname, previewUrl.origin);
  nextUrl.searchParams.set(
    PREVIEW_PROXY_TOKEN_QUERY_PARAM,
    previewUrl.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM)
  );
  return nextUrl;
}

function previewToken(previewHref = "") {
  return new URL(previewHref).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
}

function previewWebSocketHref(previewHref = "", {
  token = undefined
} = {}) {
  const previewUrl = new URL(previewHref);
  const targetToken = token === undefined
    ? previewUrl.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM)
    : token;
  const search = stripPreviewTokenQueryParam(previewUrl.search);
  previewUrl.protocol = "ws:";
  previewUrl.search = targetToken
    ? appendPreviewTokenQueryParam(search, targetToken)
    : search;
  return previewUrl.toString();
}

function previewCookiePair(setCookieHeader = "", cookieName = "") {
  const match = new RegExp(`(?:^|,\\s*)(${cookieName}=[^;,]+)`, "u").exec(String(setCookieHeader || ""));
  assert.ok(match, `Expected preview cookie ${cookieName}.`);
  return match[1];
}

function connectWebSocket(href = "", options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new WebSocket(href, {
      headers: {
        Cookie: "target_cookie=target",
        ...options.headers
      }
    });
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    socket.once("open", () => finish({
      ok: true,
      socket
    }));
    socket.once("unexpected-response", (_request, response) => finish({
      ok: false,
      statusCode: response.statusCode
    }));
    socket.once("error", (error) => finish({
      error,
      ok: false
    }));
  });
}

function abortRejectedWebSocketUpgrade(href = "") {
  return new Promise((resolve, reject) => {
    const url = new URL(href);
    let timeout = null;
    const socket = netConnect({
      host: url.hostname,
      port: Number(url.port)
    }, () => {
      socket.write([
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        ""
      ].join("\r\n"));
    });

    const finish = (callback, value) => {
      clearTimeout(timeout);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.destroy();
      callback(value);
    };
    const onData = () => finish(resolve);
    const onError = (error) => finish(reject, error);
    socket.once("data", onData);
    socket.once("error", onError);
    timeout = setTimeout(() => {
      socket.destroy();
      finish(reject, new Error("Timed out waiting for rejected WebSocket upgrade."));
    }, 2000);
  });
}

async function captureUncaughtException(operation) {
  let uncaught = null;
  const onUncaught = (error) => {
    uncaught = error;
  };
  process.on("uncaughtException", onUncaught);
  try {
    await operation();
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  return uncaught;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, message = "Timed out waiting for condition.", {
  intervalMs = 10,
  timeoutMs = 1000
} = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await delay(intervalMs);
  }
  assert.fail(message);
}

function waitForWebSocketClose(socket) {
  if (!socket || socket.readyState === WebSocket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
  });
}

function withTimeout(promise, timeoutMs, message = "Timed out.") {
  let timeout = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      clearTimeout(timeout);
    }),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    })
  ]);
}

function listenOnUnixSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server) {
  if (!server?.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function requestUnixSocket({
  headers = {},
  path: requestPath = "/",
  socketPath = ""
} = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      headers,
      method: "GET",
      path: requestPath,
      socketPath
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => {
        resolve({
          body,
          headers: response.headers,
          statusCode: response.statusCode
        });
      });
    });
    request.once("error", reject);
    request.end();
  });
}

function sendWebSocketMessage(socket, message = "") {
  return new Promise((resolve, reject) => {
    socket.once("message", (data) => resolve(data.toString()));
    socket.once("error", reject);
    socket.send(message);
  });
}


test("Preview bridge reports bounded module failures while requesting only one automatic recovery", () => {
  const listeners = new Map();
  const messages = [];
  const window = { location: new URL("https://preview.example/jobs"), history: {},
    parent: { postMessage: value => messages.push(value) },
    addEventListener: (type, listener) => listeners.set(type, listener) };
  const html = injectLaunchPreviewBridge("<head></head>", {
    parentOrigins: ["https://acme.users.example"],
    targetOrigin: "http://127.0.0.1:4000"
  });
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/u)[1];
  vm.runInNewContext(script, { window, document: { readyState: "complete", title: "Jobs" }, URL,
    ErrorEvent: class ErrorEvent {}, queueMicrotask });
  for (let i = 0; i < 60; i += 1) {
    listeners.get("error")({ target: { tagName: "SCRIPT", src: `https://preview.example/src/jobs-${i}.js?vibe64_preview_token=secret` } });
  }
  const failures = messages.filter(message => message.type === PREVIEW_RESOURCE_FAILURE_MESSAGE_TYPE);
  assert.equal(failures.length, 50);
  assert.equal(failures.filter(message => message.recover).length, 1);
  assert.equal(failures[1].href, "http://127.0.0.1:4000/src/jobs-1.js");
  assert.doesNotMatch(JSON.stringify(failures), /secret/u);
});
