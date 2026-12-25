import assert from "node:assert/strict";
import test from "node:test";

import {
  proxyRequestHeaders,
  proxyUpgradeHeaders
} from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";

// Browsers keep cookies apart by host, not port, so a browser that has opened two Previews on this computer's
// loopback ports sends each one the other's access and held session cookies. The app behind a Preview is code a
// session's agent writes, so it must never get another Preview's token, which would open that Preview to it.

const PROXY_ORIGIN = "http://127.0.0.1:49000";
const TARGET_URL = new URL("http://127.0.0.1:5173/echo-cookie");
const BROWSER_COOKIE = [
  "vibe64_preview_token_49000=own-token",
  "vibe64_preview_token_49001=other-preview-token",
  "vibe64_preview_session_49001=other-preview-held-session",
  "__Host-vibe64_preview_token_443=hosted-preview-token",
  "app_session=alice"
].join("; ");

test("a loopback Preview passes no Preview's own cookies, this one's or another's, to its app", () => {
  const forwarded = proxyRequestHeaders({ cookie: BROWSER_COOKIE }, TARGET_URL, { proxyOrigin: PROXY_ORIGIN });
  assert.equal(forwarded.cookie, "app_session=alice");
});

test("a loopback Preview's WebSocket upgrade passes no Preview's own cookies to its app", () => {
  const forwarded = proxyUpgradeHeaders({ cookie: BROWSER_COOKIE, upgrade: "websocket" }, TARGET_URL, { proxyOrigin: PROXY_ORIGIN });
  assert.equal(forwarded.cookie, "app_session=alice");
});

test("a request with only Preview cookies reaches the app with no Cookie header", () => {
  const forwarded = proxyRequestHeaders({ cookie: "vibe64_preview_token_49001=other-preview-token" }, TARGET_URL, {
    proxyOrigin: PROXY_ORIGIN
  });
  assert.equal(Object.hasOwn(forwarded, "cookie"), false);
});
