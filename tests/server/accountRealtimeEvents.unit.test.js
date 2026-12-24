import assert from "node:assert/strict";
import test from "node:test";
import { aiAccountWasSet } from "../../packages/vibe64-accounts/src/server/accountRealtimeEvents.js";

// The rule that makes a goal its AI account stopped continue: only an AI account being set counts, once.

const event = (entity, payload, source = "vibe64") => ({ source, entity, realtime: { payload } });

test("aiAccountWasSet counts an AI account that connected or an API key that was saved", () => {
  assert.equal(aiAccountWasSet(event("account", { accountId: "codex", connected: true })), true);
  assert.equal(aiAccountWasSet(event("account", { accountId: "claude", connected: true })), true);
  assert.equal(aiAccountWasSet(event("account", { accountId: "opencode", connected: false, reason: "provider-key-saved" })), true);
  assert.equal(aiAccountWasSet(event("connection", { connected: true })), true, "an OpenCode connection has no account");
});

test("aiAccountWasSet does not count GitHub, a sign-out, a removal, a twin connection event or another source", () => {
  assert.equal(aiAccountWasSet(event("account", { accountId: "github", connected: true })), false, "GitHub is not an AI account");
  assert.equal(aiAccountWasSet(event("account", { accountId: "github", connected: false, reason: "provider-key-saved" })), false);
  assert.equal(aiAccountWasSet(event("account", { accountId: "codex", connected: false, reason: "logout" })), false, "a sign-out");
  assert.equal(aiAccountWasSet(event("account", { accountId: "codex" })), false, "a change that says nothing is connected");
  assert.equal(aiAccountWasSet(event("connection", { accountId: "codex", connected: true })), false, "the twin of an account event is not counted again");
  assert.equal(aiAccountWasSet(event("connection", { connected: false })), false, "a removal");
  assert.equal(aiAccountWasSet(event("connection", {})), false);
  assert.equal(aiAccountWasSet(event("account", { accountId: "codex", connected: true }, "other")), false, "another source");
  assert.equal(aiAccountWasSet(event("session", { connected: true })), false, "another entity");
  assert.equal(aiAccountWasSet({ source: "vibe64", entity: "account" }), false, "an event without a payload");
  assert.equal(aiAccountWasSet(null), false);
});
