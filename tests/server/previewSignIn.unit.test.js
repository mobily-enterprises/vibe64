// A browser test's one sign-in path (previewSignIn.js): its target starts and prints its own ready line, then the editor
// signs in on the app server the suite tests. Ticket 117: the login was prepared before the target was ready. Tickets 112
// and 178: the sign-in went through the Preview's proxy just after it switched to the test target, and got "socket hang
// up" or 403 there; the state is now made for the app server's own address, and nothing goes through the proxy.
import assert from "node:assert/strict";
import test from "node:test";

import { previewStatusSummary } from "../../packages/vibe64-terminals/src/server/agentPreviewStatusText.js";
import { signInAppServer, signedInStorageState } from "../../packages/vibe64-terminals/src/server/previewSignIn.js";

const NOW = 2_000_000_000;

function status({ ready = true, running = "running", testWorkers, agentHref = "" } = {}) {
  return {
    activeTerminal: {
      id: "test-target",
      running: running === "running",
      status: running,
      metadata: { launchReady: ready, targetUrl: "http://127.0.0.1:4102/home", ...(testWorkers ? { testWorkers } : {}) }
    },
    ...(agentHref ? { lastOutputTarget: { id: "test-target", agentHref } } : {}),
    preview: { state: "ready", targetHref: "http://127.0.0.1:4102/home" }
  };
}

test("nothing signs in on a target that has not printed its own ready line", () => {
  for (const read of [status({ ready: false }), status({ running: "exited" }), { activeTerminal: null }]) {
    assert.throws(() => signInAppServer(read, 0), { code: "vibe64_preview_identity_preview_not_ready" }, JSON.stringify(read));
  }
  assert.equal(signInAppServer(status(), 0), "http://127.0.0.1:4102/home");
});

test("each worker signs in on its own app server, and only on one the target serves", () => {
  const serving = status({ testWorkers: [{ index: 0, url: "http://127.0.0.1:4102" }, { index: 1, url: "http://127.0.0.1:4103" }] });
  assert.deepEqual([0, 1].map((worker) => signInAppServer(serving, worker)), ["http://127.0.0.1:4102", "http://127.0.0.1:4103"]);
  for (const worker of [2, -1, 1.5, "1"]) {
    assert.throws(() => signInAppServer(serving, worker), { code: "vibe64_preview_identity_worker_unavailable" }, String(worker));
  }
  assert.throws(() => signInAppServer(status(), 1), { code: "vibe64_preview_identity_worker_unavailable" });
});

// Status's direct application endpoint, which the suite tests, and the address its signed-in state is made for come
// from one field: a target whose agent address differs from the Preview's own still signs in for the address tested.
test("the sign-in is made for the very address status gives the suite to test", () => {
  for (const read of [status(), status({ agentHref: "http://localhost:4300/app" })]) {
    const tested = previewStatusSummary(read).diagnostics.directApplicationEndpoint.url;
    assert.equal(signInAppServer(read, 0), tested);
  }
  assert.equal(signInAppServer(status({ agentHref: "http://localhost:4300/app" }), 0), "http://localhost:4300/app");
});

test("the identity command's cookies become Playwright's state for the app server's own address", () => {
  const state = signedInStorageState([
    "app_session=ada; Path=/; HttpOnly; SameSite=Lax",
    "app_csrf=token; Path=/app; SameSite=None; Secure",
    "remember=yes; Max-Age=3600",
    "until=day; Expires=Sun, 01 Jan 2040 00:00:00 GMT; SameSite=Strict",
    "gone=; Max-Age=0"
  ], "http://127.0.0.1:4103/home", { nowSeconds: NOW });
  assert.deepEqual(state, {
    cookies: [
      { name: "app_session", value: "ada", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" },
      // Over plain HTTP a cookie sent to every site stays with the tested site.
      { name: "app_csrf", value: "token", domain: "127.0.0.1", path: "/app", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
      { name: "remember", value: "yes", domain: "127.0.0.1", path: "/", expires: NOW + 3600, httpOnly: false, secure: false, sameSite: "Lax" },
      { name: "until", value: "day", domain: "127.0.0.1", path: "/", expires: Date.UTC(2040, 0, 1) / 1000, httpOnly: false, secure: false,
        sameSite: "Strict" }
    ],
    origins: []
  });
  const secure = signedInStorageState(["app_csrf=token; SameSite=None; Secure"], "https://app.example.test/", { nowSeconds: NOW });
  assert.deepEqual(secure.cookies, [
    { name: "app_csrf", value: "token", domain: "app.example.test", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "None" }
  ]);
});
