import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";

import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { __testables as previewHeaderTestables } from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";

const { previewTokenCookieName } = previewHeaderTestables;

// What a running Preview's proxy tells a person, or the app's own requests, when it refuses or cannot reach the app:
// a sentence that says what to do, never a Node error with a loopback address and port.

async function withApp(callback) {
  const app = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><html><head></head><body>app</body></html>");
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    await callback(`http://127.0.0.1:${app.address().port}`);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
}

async function previewCookie(href) {
  const bootstrap = await fetch(href, { headers: { Accept: "text/html" }, redirect: "manual" });
  assert.equal(bootstrap.status, 302);
  const name = previewTokenCookieName(new URL(href).origin);
  const match = new RegExp(`(?:^|,\\s*)(${name}=[^;,]+)`, "u").exec(String(bootstrap.headers.get("set-cookie") || ""));
  assert.ok(match, "the bootstrap sets the Preview's access cookie");
  return match[1];
}

/** A request with its target kept as written, which fetch would normalise. */
function rawRequest(origin, { headers = {}, method = "GET", path }) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin);
    const request = httpRequest({ headers, hostname, method, path, port }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ body, headers: response.headers, status: response.statusCode }));
    });
    request.on("error", reject);
    request.end();
  });
}

// c118 F2: a running Preview refused a page load with one unstyled line; it gets the designed page a sleeping Preview
// refuses with, in words for a Preview that is running, with the editor linked.
test("a Preview page load without access is told, on the designed page, to open the Preview from the editor", async () => {
  await withApp(async (appOrigin) => {
    const registry = createLaunchPreviewProxyRegistry({ env: {} });
    try {
      const preview = await registry.ensure({
        editorOrigin: "https://editor.example.test",
        sessionId: "session-refused-page",
        targetHref: `${appOrigin}/home`,
        terminalSessionId: "terminal-refused-page"
      });
      const origin = new URL(preview.href).origin;
      const page = await rawRequest(origin, {
        headers: { Accept: "text/html", "Sec-Fetch-Dest": "document" },
        path: "/home"
      });
      assert.equal(page.status, 403);
      assert.match(page.headers["content-type"], /^text\/html/u);
      assert.match(page.body, /<h1 id="waiting-heading">Open this Preview from the editor<\/h1>/u);
      assert.match(page.body, /<p id="waiting-detail">This browser has no access to this Preview\. [^<]+<\/p>/u);
      assert.doesNotMatch(page.body, /asleep/u, "a running Preview is not called asleep");
      assert.match(page.body, /<a class="action" href="https:\/\/editor\.example\.test\/">Open the editor<\/a>/u);

      const asset = await rawRequest(origin, {
        headers: { Accept: "*/*", "Sec-Fetch-Dest": "script" },
        path: "/main.js"
      });
      assert.deepEqual([asset.status, asset.body], [403, "Launch preview token is missing or invalid."]);
    } finally {
      await registry.closeAll();
    }
  });
});

test("a Preview address that names another host is refused as a bad address, not answered as an app starting", async () => {
  await withApp(async (appOrigin) => {
    const registry = createLaunchPreviewProxyRegistry({ env: {} });
    try {
      const preview = await registry.ensure({
        sessionId: "session-escaped-address",
        targetHref: `${appOrigin}/home`,
        terminalSessionId: "terminal-escaped-address"
      });
      const cookie = await previewCookie(preview.href);
      const escaped = await rawRequest(new URL(preview.href).origin, {
        headers: { Accept: "text/html", Cookie: cookie },
        path: "//other.example/x"
      });
      assert.equal(escaped.status, 400);
      assert.equal(escaped.body, "This address is not one the Preview can serve.");
    } finally {
      await registry.closeAll();
    }
  });
});

test("an app that is not answering gives its own requests a plain sentence, not the connection error", async () => {
  const registry = createLaunchPreviewProxyRegistry({ env: {} });
  try {
    const preview = await registry.ensure({
      sessionId: "session-app-away",
      targetHref: `http://127.0.0.1:${await portBelowEphemeralRange()}/home`,
      terminalSessionId: "terminal-app-away"
    });
    const cookie = await previewCookie(preview.href);
    const away = await rawRequest(new URL(preview.href).origin, {
      headers: { Accept: "application/json", Cookie: cookie },
      method: "POST",
      path: "/api/ping"
    });
    assert.equal(away.status, 502);
    assert.equal(away.body, "The app is not answering. It may be restarting; try again in a moment.");
    assert.equal(away.headers["retry-after"], "2");
    assert.doesNotMatch(away.body, /ECONNREFUSED|127\.0\.0\.1/u);
  } finally {
    await registry.closeAll();
  }
});
