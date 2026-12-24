import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizedAuthMode,
  refreshRequested,
  requestedAccountIds
} from "../../packages/vibe64-accounts/src/server/accountRecords.js";

// How an account status request is read: which accounts it names, whether it forces a live read, and how an account
// is signed in.

test("refreshRequested forces a live read only for true, \"true\" and \"1\"", () => {
  for (const refresh of [true, "true", "1"]) assert.equal(refreshRequested({ refresh }), true, String(refresh));
  for (const refresh of [false, "false", "0", 1, "yes", "", undefined, null]) assert.equal(refreshRequested({ refresh }), false, String(refresh));
  assert.equal(refreshRequested(undefined), false);
  assert.equal(refreshRequested(null), false);
});

test("requestedAccountIds names every account by default, and only the known ones, once each, when asked", () => {
  const all = ["codex", "claude", "github"];
  assert.deepEqual([...requestedAccountIds({})].sort(), [...all].sort());
  assert.deepEqual([...requestedAccountIds()].sort(), [...all].sort());
  assert.deepEqual(requestedAccountIds({ providerIds: ["claude", "codex"] }), ["claude", "codex"]);
  assert.deepEqual(requestedAccountIds({ providerIds: ["Codex", " claude ", "codex", "unknown", ""] }), ["codex", "claude"], "trimmed, lowercased, deduplicated, unknown dropped");
  assert.deepEqual(requestedAccountIds({ providerIds: "github, codex,github,nope" }), ["github", "codex"], "a comma string");
  assert.deepEqual(requestedAccountIds({ providers: ["claude"] }), ["claude"]);
  assert.deepEqual(requestedAccountIds({ accountIds: ["github"] }), ["github"]);
  assert.deepEqual(requestedAccountIds({ providerIds: ["unknown"] }), [], "asking only for unknown accounts reads none");
  assert.deepEqual(requestedAccountIds({ providerIds: [] }), [], "an explicit empty list reads none");
});

test("normalizedAuthMode keeps device and API-key sign-in for Codex only, and is the browser otherwise", () => {
  assert.equal(normalizedAuthMode("codex", "device"), "device");
  assert.equal(normalizedAuthMode("codex", " API_KEY "), "api_key");
  assert.equal(normalizedAuthMode("codex", "browser"), "browser");
  assert.equal(normalizedAuthMode("codex", "anything"), "browser");
  assert.equal(normalizedAuthMode("codex"), "browser");
  assert.equal(normalizedAuthMode("claude", "device"), "browser");
  assert.equal(normalizedAuthMode("github", "api_key"), "browser");
});
