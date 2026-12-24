import assert from "node:assert/strict";
import { test } from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createServiceMainConversationHost } from "../../packages/vibe64-terminals/src/server/serviceMainConversationHost.js";

// Main Claude's Pause, Block and Resume goal tools act only for the current admitted Main request of the same person,
// and only on the active goal that turn owns; a browser's conversation request is authorized for the person who
// opened it alone. The host is built on a Claude Main session whose goal service records what it was asked.

const SESSION_ID = "s-1";

function mainHost({ grantActorId = "actor-1", observed = { threadId: "thread-1", goal: { status: "active", createdAt: "2026-12-01T00:00:00.000Z", objective: "All checks pass" } } } = {}) {
  const asked = { grants: 0, reads: 0, updates: [], resumes: 0 };
  const session = { sessionId: SESSION_ID, metadata: {} };
  const runtime = { store: { readMetadataValue: async () => null }, getSessionWithoutSource: async () => session };
  const provider = {
    id: "claude",
    prepareConversationHost: async () => ({ namespace: `main:${SESSION_ID}`, native: {}, state: {}, context: { runtime, session }, publish() {} })
  };
  const host = createServiceMainConversationHost({
    assistantContext: {},
    goals: {
      async readAgentGoal() { asked.reads += 1; return observed; },
      async updateAgentGoal(_sessionId, input) {
        asked.updates.push(input.action);
        return { ok: true, goal: { status: input.action === "block" ? "blocked" : "paused" } };
      },
      async requestGoalResume() { asked.resumes += 1; }
    },
    assistant: { requireAssistantSelectionAccess: async () => {} },
    actions: {
      async execute() {
        asked.grants += 1;
        return { actor: { id: grantActorId }, user: { username: "owner" } };
      }
    },
    env: {},
    logger: silentLogger,
    project: {},
    sessionAgent: { conversationProvider: () => provider },
    sessionConversations: {}
  });
  const authority = { sessionId: SESSION_ID, projectSlug: "shop", actorId: "actor-1", requestContext: { channel: "api" } };
  const admitted = (overrides = {}) => ({ conversationId: SESSION_ID, origin: "user", nativeThreadId: "thread-1", nativeTurnId: "turn-1",
    assertCurrent() {}, ...overrides });
  /** Main Claude's application tools' context for `admitted`, as its goal tools prepare it. */
  async function goalControl(current = { browserAuthority: authority }, request = admitted()) {
    const binding = await host.prepareMainConversationOperation({ id: SESSION_ID, context: { providerId: "claude", runtime },
      input: {}, options: {}, operation: "open" });
    return binding.applicationTools.prepareContext(current, request);
  }
  return { asked, authority, admitted, goalControl, host };
}

const refusal = (status, code) => error => error?.status === status && error?.code === code;

test("Main Claude's goal tools refuse a request that is not the current admitted Main request of a person", async () => {
  const h = mainHost();
  const required = refusal(403, "vibe64_main_goal_control_request_required");
  await assert.rejects(h.goalControl({}), required, "no browser authority");
  await assert.rejects(h.goalControl({ browserAuthority: { ...h.authority, sessionId: "other" } }), required, "another session's authority");
  await assert.rejects(h.goalControl(undefined, h.admitted({ conversationId: "other" })), required, "another conversation's request");
  await assert.rejects(h.goalControl(undefined, h.admitted({ origin: "automation" })), required, "a request no person sent");
  await assert.rejects(h.goalControl(undefined, h.admitted({ nativeThreadId: "" })), required, "no native thread");
  await assert.rejects(h.goalControl(undefined, h.admitted({ nativeTurnId: "" })), required, "no native turn");
  assert.equal(h.asked.grants, 0, "no access is read for a refused request");
  const control = await h.goalControl();
  assert.deepEqual(await control.mainGoalControl.pause(), { status: "paused" }, "the current admitted request controls its goal");
});

test("Main Claude's application tools, in a turn whose person was refused, answer with that refusal", async () => {
  const h = mainHost();
  const turnAuthorityRefusal = { status: 403, code: "vibe64_assistant_actor_unavailable",
    message: "The user who requested this AI task no longer has workspace access." };
  await assert.rejects(h.goalControl({ turnAuthorityRefusal }), error => refusal(403, "vibe64_assistant_actor_unavailable")(error) &&
    error.message === turnAuthorityRefusal.message, "the person's own refusal, not a missing goal-control request");
  assert.equal(h.asked.grants, 0, "no access is read again for a refused turn");
});

test("Main Claude's goal tools refuse once the conversation's person is not the one who opened it", async () => {
  const h = mainHost({ grantActorId: "actor-2" });
  await assert.rejects(h.goalControl(), refusal(409, "vibe64_main_actor_changed"));
  assert.equal(h.asked.reads, 0, "no goal is read for another person");
});

test("Main Claude's Pause and Block refuse a goal the admitted turn does not own, or one no longer active, and change nothing", async () => {
  const notOwned = refusal(409, "vibe64_main_goal_not_owned");
  const otherThread = mainHost({ observed: { threadId: "thread-2", goal: { status: "active", createdAt: "x", objective: "y" } } });
  const control = (await otherThread.goalControl()).mainGoalControl;
  await assert.rejects(control.pause(), notOwned, "another thread's goal");
  await assert.rejects(control.block({ reason: "Needs a key" }), notOwned);
  const paused = mainHost({ observed: { threadId: "thread-1", goal: { status: "paused", createdAt: "x", objective: "y" } } });
  await assert.rejects((await paused.goalControl()).mainGoalControl.pause(), notOwned, "a goal no longer active");
  const none = mainHost({ observed: { threadId: "thread-1", goal: null } });
  await assert.rejects((await none.goalControl()).mainGoalControl.block({ reason: "Needs a key" }), notOwned, "no goal");
  assert.deepEqual([...otherThread.asked.updates, ...paused.asked.updates, ...none.asked.updates], [], "no goal was changed");
});

test("a browser's Main conversation request is authorized only for the person who opened it", async () => {
  const same = mainHost();
  const context = { sessionId: SESSION_ID, browserAuthority: same.authority };
  assert.equal(await same.host.authorizeMainConversation({ context, conversationId: SESSION_ID, operation: "read" }), true);
  const other = mainHost({ grantActorId: "actor-2" });
  assert.equal(await other.host.authorizeMainConversation({ context, conversationId: SESSION_ID, operation: "read" }), false,
    "the conversation's person changed");
  assert.equal(await same.host.authorizeMainConversation({ context: { ...context, browserAuthority: { ...same.authority, sessionId: "other" } },
    conversationId: SESSION_ID, operation: "read" }), false, "another session's authority");
});
