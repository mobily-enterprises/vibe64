// Only the person, on the Packages page, confirms publishing. Chat (Colleague),
// automation and internal callers are never the person; tokens are one-shot,
// bound to the plan the person saw, and expire. Stale plans are refused.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createConfirmationService, confirmingActor } from "../../packages/vibe64-publishing/src/server/confirmationService.js";
import { PUBLISHING_ACTIONS, createPublishingActions } from "../../packages/vibe64-publishing/src/server/publishingActions.js";
import { VIBE64_COMMAND } from "../../packages/vibe64-core/src/shared/actionFields.js";

const PLAN = `sha256:${"a".repeat(64)}`;
const OTHER_PLAN = `sha256:${"b".repeat(64)}`;

async function service(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-confirm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return createConfirmationService({ runtimeRoot: root, ...options });
}

test("chat, automation and internal callers are never the person", () => {
  assert.deepEqual(confirmingActor({ channel: "api", assistant: false, user: { id: "u1" } }), { kind: "person", id: "u1" });
  assert.deepEqual(confirmingActor({ channel: "api", assistant: false, user: null }), { kind: "person", id: "local-person" });
  assert.equal(confirmingActor({ channel: "api", assistant: true, user: { id: "u1" } }).kind, "assistant", "a Colleague turn is not the person even on the api channel");
  assert.equal(confirmingActor({ channel: "automation", user: { id: "u1" } }).kind, "assistant");
  assert.equal(confirmingActor({ channel: "internal", user: { id: "u1" } }).kind, "assistant");
  assert.equal(confirmingActor({}).kind, "assistant");
});

test("confirmation actions accept only the person's own page requests", () => {
  const actions = createPublishingActions({ publishing: new Proxy({}, { get: () => () => ({ ok: true }) }) });
  const byId = new Map(actions.map((action) => [action.id, action]));
  for (const id of [PUBLISHING_ACTIONS.BASELINE_PUSH, PUBLISHING_ACTIONS.CONFIRMATION_OPEN, PUBLISHING_ACTIONS.RELEASE_CONFIRM, PUBLISHING_ACTIONS.KEYS_UNLOCK, PUBLISHING_ACTIONS.ACCOUNT_ADD, PUBLISHING_ACTIONS.RECOVERY_KIT_CREATE]) {
    assert.deepEqual(byId.get(id).channels, ["api"], `${id} is person-only`);
    assert.equal(byId.get(id).extensions.assistant, undefined, `${id} is no assistant tool`);
  }
  // No assistant asks for a confirmation any more (the owner, 22 Dec 2026): the AI asks the person in the chat, and the
  // person's own yes confirms through the answered action, which only their own request runs.
  assert.equal(byId.has("vibe64.publication.publish.run"), false);
  const answered = byId.get(PUBLISHING_ACTIONS.PUBLISH_ANSWERED);
  assert.deepEqual(answered.channels, VIBE64_COMMAND.channels);
  assert.deepEqual([answered.extensions.assistant, answered.extensions.vibe64.personOnly], [{ exclude: true }, true]);
});

test("an assistant request only waits for the person; it confirms nothing", async (t) => {
  const confirmations = await service(t);
  await assert.rejects(confirmations.request({ planHash: PLAN }), { code: "vibe64_publishing_confirmation_targets_required" }, "a request names the plan's targets");
  const pending = await confirmations.request({ planHash: PLAN, targetIds: ["sdk-npm"] });
  assert.equal(pending.requestedBy, "assistant");
  assert.deepEqual(pending.targetIds, ["sdk-npm"]);
  assert.equal(pending.planId, PLAN.slice(7, 11));
  await assert.rejects(confirmations.open({ planHash: PLAN, actor: { kind: "assistant", id: "assistant" } }), { code: "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON" });
  await assert.rejects(confirmations.redeem({ planHash: PLAN, token: "x".repeat(43), actor: { kind: "assistant", id: "assistant" } }),
    { code: "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON", message: /^Only you can confirm publishing, on the Packages page\./u });
  assert.equal((await confirmations.pendingRequest()).planHash, PLAN);
});

test("a token is one-shot, bound to the plan and person, and never stored", async (t) => {
  const confirmations = await service(t);
  const person = { kind: "person", id: "ada" };
  const { token } = await confirmations.open({ planHash: PLAN, actor: person });
  assert.doesNotMatch(await readFile(confirmations.file, "utf8"), new RegExp(token), "only the token's hash is stored");
  await assert.rejects(confirmations.redeem({ planHash: OTHER_PLAN, token, actor: person }), { code: "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED" });
  await assert.rejects(confirmations.redeem({ planHash: PLAN, token, actor: { kind: "person", id: "bob" } }), { code: "VIBE64_PUBLISH_CONFIRMATION_INVALID" });
  await assert.rejects(confirmations.redeem({ planHash: PLAN, token: "y".repeat(43), actor: person }), { code: "VIBE64_PUBLISH_CONFIRMATION_INVALID" });
  await confirmations.request({ planHash: PLAN, targetIds: ["sdk-npm"] });
  const redeemed = await confirmations.redeem({ planHash: PLAN, token, actor: person });
  assert.ok(redeemed.usedAt);
  assert.equal(await confirmations.pendingRequest(), null, "confirming clears the request");
  await assert.rejects(confirmations.redeem({ planHash: PLAN, token, actor: person }), { code: "VIBE64_PUBLISH_CONFIRMATION_USED" });
});

test("an expired confirmation is refused", async (t) => {
  let clock = Date.parse("2026-10-23T10:00:00Z");
  const confirmations = await service(t, { now: () => clock, ttlMs: 60_000 });
  const person = { kind: "person", id: "ada" };
  const { token } = await confirmations.open({ planHash: PLAN, actor: person });
  clock += 61_000;
  await assert.rejects(confirmations.redeem({ planHash: PLAN, token, actor: person }), { code: "VIBE64_PUBLISH_CONFIRMATION_EXPIRED" });
});
