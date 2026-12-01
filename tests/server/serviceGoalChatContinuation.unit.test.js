import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceGoalChatContinuation } from "../../packages/vibe64-terminals/src/server/serviceGoalChatContinuation.js";

// Standalone Vibe64 has no signed-in person, so Main Claude's Resume carries no user:
// the goal still continues once the turn ends, with no actor, as its restart continuation does.
test("a Resume asked for in a standalone chat, which has no signed-in person, continues the goal once with no actor", async () => {
  let intent = { version: 1, id: "paused-intent", active: false, actor: null, native: { threadId: "thread" } };
  const writes = [];
  const shutdownWork = [];
  const goal = { status: "paused", createdAt: "2026-11-12T00:00:00.000Z", objective: "Finish every check" };
  const continuation = createServiceGoalChatContinuation({
    state: { lifecycle: { closing: false }, assistantRuntime: { authorizeProjectMessage: async actor => actor },
      trackShutdownWork: work => shutdownWork.push(work) },
    logger: { warn() {}, info() {}, error() {} },
    sessionAccess: { projectRuntimeContext: () => ({ projectSlug: "example-project" }) },
    assistantContext: { assistantSessionOptions: async () => ({ session: { metadata: {} } }) },
    sessionAgent: {},
    goalRuntimeId: "this-server",
    readGoalIntent: () => intent,
    changeGoalIntent: async (_sessionId, _context, change) => { intent = change(intent) ?? intent; },
    readCanonicalAgentGoal: async () => ({ goal: { ...goal, id: "goal" }, target: { segmentId: "segment" } }),
    writeAgentGoal: async (sessionId, input, options) => { writes.push({ sessionId, input, options }); return { ok: true }; }
  });

  await continuation.requestResume("session", { runtime: {}, vibe64User: null, threadId: "thread", goal });
  assert.equal(intent.active, true);
  assert.equal(intent.resumeRequested, true);
  assert.equal(intent.actor, null);
  assert.equal(await continuation.resumeAfterTurn("session"), true);
  await Promise.all(shutdownWork);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].input.action, "resume");
  assert.equal(writes[0].input.vibe64User, null);
  assert.deepEqual(writes[0].options, { canonical: true, continuesIntentId: intent.id });
  assert.equal(intent.error, null);
  assert.equal(await continuation.resumeAfterTurn("session"), false, "the asked-for Resume runs once");
});

// The owner, 1 Dec 2026: "if I STOP a pass, it should only be started if I PRESS a button." A goal the person stopped,
// paused or cancelled is held for their Continue: Main Claude's Resume asked for in chat is refused, saying what to
// tell them, and their next message enrolls nothing.
test("a goal the person stopped or paused is not resumed through Main Claude's chat Resume, nor continued by their next message", async () => {
  let intent = { version: 1, id: "held-intent", active: false, heldByPerson: true, actor: null,
    native: { threadId: "thread", createdAt: "2026-11-12T00:00:00.000Z", objective: "Finish every check" } };
  const writes = [];
  const goal = { status: "paused", createdAt: intent.native.createdAt, objective: intent.native.objective };
  const continuation = createServiceGoalChatContinuation({
    state: { lifecycle: { closing: false }, assistantRuntime: { authorizeProjectMessage: async actor => actor }, trackShutdownWork() {} },
    logger: { warn() {}, info() {}, error() {} },
    sessionAccess: { projectRuntimeContext: () => ({ projectSlug: "example-project" }) },
    assistantContext: { assistantSessionOptions: async () => ({ session: { metadata: {} } }) },
    sessionAgent: { readGoal: async () => ({ status: "available", threadId: "thread", goal: { ...goal, status: "active" } }) },
    goalRuntimeId: "this-server",
    readGoalIntent: () => intent,
    changeGoalIntent: async (_sessionId, _context, change) => { intent = change(intent) ?? intent; },
    readCanonicalAgentGoal: async () => ({ goal: { ...goal, id: "goal" }, target: { segmentId: "segment" } }),
    writeAgentGoal: async (...args) => { writes.push(args); return { ok: true }; }
  });

  await assert.rejects(continuation.requestResume("session", { runtime: {}, vibe64User: null, threadId: "thread", goal }),
    error => error.code === "vibe64_main_goal_held_by_person" && /only their Continue resumes it/u.test(error.message));
  assert.deepEqual([intent.id, intent.active, intent.resumeRequested], ["held-intent", false, undefined], "nothing is enrolled");
  assert.equal(await continuation.resumeAfterTurn("session"), false);
  assert.equal(await continuation.continueAfterMessage("session"), false, "their next message continues nothing");
  assert.equal(intent.active, false);
  assert.deepEqual(writes, []);
  // A goal Claude or Vibe64 paused, not held, is still resumed when the person asks in chat.
  intent = { ...intent, heldByPerson: undefined };
  await continuation.requestResume("session", { runtime: {}, vibe64User: null, threadId: "thread", goal });
  assert.equal(intent.resumeRequested, true);
});
