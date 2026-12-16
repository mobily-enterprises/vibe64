// A session's routed goal pin (`assistant_routing_goal`) follows its native goal: it ends when the native goal is gone,
// was replaced by another one, or cannot exist on the session's engine, and only a Set still waiting for its pin keeps
// it as it is. Support case #89 (16 Dec 2026): a Junior pin stayed active after its native goal was replaced by another,
// now complete, one, and Zap refused "Finish the routed goal first." while the chat showed no goal.
import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import os from "node:os";
import { serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { assistantGoalIsActive, goalStatusIsComplete } from "@local/vibe64-runtime/shared/assistantRouting";
// A namespace import, so a build without the rule fails its assertions rather than this file's loading.
import * as serviceGoals from "../../packages/vibe64-terminals/src/server/serviceGoals.js";

const JUNIOR = { engineId: "claude", agentId: "claude", modelProviderId: "anthropic", modelId: "haiku", variantId: "" };
const PIN = Object.freeze({
  objective: "Smash all pending items!",
  status: "active",
  workflowEngineId: "claude",
  mode: "junior",
  selection: JUNIOR
});
const REPLACED = Object.freeze({
  status: "available",
  goal: { objective: "Complete your assigned items and report back.", status: "complete" }
});
const PENDING_SET = Object.freeze({
  version: 1, id: "intent-set", active: true, pending: { action: "set", objective: "Complete your assigned items and report back." }
});

test("a pin's status follows what the read of its native goal says", () => {
  const { pinnedGoalStatus } = serviceGoals;
  assert.equal(typeof pinnedGoalStatus, "function", "the goals service exports the pin's rule");
  const live = { status: "available", goal: { objective: PIN.objective, status: "active" } };
  assert.equal(pinnedGoalStatus(PIN, { status: "available", goal: null }, false), "complete", "no native goal ends the pin");
  assert.equal(pinnedGoalStatus(PIN, REPLACED, false), "cancelled", "another native goal replaced the pinned one");
  assert.equal(pinnedGoalStatus(PIN, REPLACED, true), "active", "a Set's goal can show before its pin is saved");
  assert.equal(pinnedGoalStatus(PIN, live, false), "active");
  assert.equal(pinnedGoalStatus(PIN, { status: "available", goal: { objective: PIN.objective, status: "paused" } }, false), "paused");
  assert.equal(pinnedGoalStatus({ ...PIN, status: "complete" }, live, false), "complete",
    "only an accepted Set or Resume reactivates a completed pin");
  assert.equal(pinnedGoalStatus(PIN, { status: "unsupported", goal: null }, false), "cancelled",
    "an engine with no goals cannot finish the pin");
  assert.equal(pinnedGoalStatus(PIN, { status: "unavailable", goal: null, error: "No connection." }, false), "active",
    "a read that failed leaves the pin as it is");
});

test("an ended pin stays as it is, whatever a read says", () => {
  const { pinnedGoalStatus } = serviceGoals;
  const live = { status: "available", goal: { objective: PIN.objective, status: "active" } };
  // A complete pin's reads go to the session's own AI (sessionAgentGoals.js's goalOptions), which may have no goals.
  assert.equal(pinnedGoalStatus({ ...PIN, status: "complete" }, { status: "unsupported", goal: null }, false), "complete");
  assert.equal(pinnedGoalStatus({ ...PIN, status: "complete" }, REPLACED, false), "complete");
  assert.equal(pinnedGoalStatus({ ...PIN, status: "cancelled" }, live, false), "cancelled",
    "only an accepted Set or Resume starts a cancelled pin again");
  assert.equal(pinnedGoalStatus({ ...PIN, status: "cancelled" }, { status: "available", goal: null }, false), "cancelled");
});

/** The goals service's goal read over one session's metadata, with the pin changes it publishes. */
function goalReads(metadata) {
  const published = [];
  const context = {
    // The session's files are there, so the read reaches its native goal.
    session: { sessionId: "session-1", metadata, nativeExecutionRoot: os.tmpdir() },
    runtime: {
      store: { async writeMetadataValue(_sessionId, name, value) { metadata[name] = value; } },
      async getSessionWithoutSource(sessionId) { return { sessionId, metadata: { ...metadata } }; }
    }
  };
  let nativeRead;
  const goals = serviceGoals.createServiceGoals({
    state: { lifecycle: {}, trackShutdownWork() {} },
    logger: silentLogger,
    assistantContext: { assistantSessionOptions: async () => context },
    sessionAgent: { readGoal: async () => nativeRead },
    publishAgentSessionChanged: async (_sessionId, change) => { published.push(change.reason); }
  });
  return {
    published,
    pin: () => JSON.parse(metadata.assistant_routing_goal),
    read: (result) => {
      nativeRead = result;
      return goals.readAgentGoal("session-1");
    }
  };
}

test("support case #89: a pin whose native goal was replaced is cancelled, and the chat shows the native goal", async () => {
  const reads = goalReads({
    assistant_routing_goal: JSON.stringify(PIN),
    assistant_goal_intent: JSON.stringify({ version: 1, id: "intent-89", active: false })
  });
  const view = await reads.read(REPLACED);
  assert.equal(reads.pin().status, "cancelled");
  assert.deepEqual(reads.published, ["assistant-routing-changed"]);
  assert.equal(view.goal.objective, REPLACED.goal.objective);
  assert.equal(view.routing, undefined, "another goal does not show the pin's routing");
  await reads.read(REPLACED);
  assert.deepEqual(reads.published, ["assistant-routing-changed"], "a settled pin is not written again");
});

test("a pin waiting for its Set's acknowledgement stays as it is", async () => {
  const reads = goalReads({ assistant_routing_goal: JSON.stringify(PIN), assistant_goal_intent: JSON.stringify(PENDING_SET) });
  await reads.read(REPLACED);
  assert.deepEqual(reads.pin(), PIN);
  assert.deepEqual(reads.published, []);
  const ended = goalReads({
    assistant_routing_goal: JSON.stringify(PIN),
    assistant_goal_intent: JSON.stringify({ ...PENDING_SET, active: false })
  });
  await ended.read(REPLACED);
  assert.equal(ended.pin().status, "cancelled", "a Set that ended no longer holds the pin");
});

test("a complete pin on a session whose AI has no goals is left as it is, so reads don't flip it", async () => {
  // A cancelled pin's reads would go to its own AI again (goalOptions), which would make it complete, and so on: each
  // change publishes, and each publication makes the chat read its goal again.
  const reads = goalReads({ assistant_routing_goal: JSON.stringify({ ...PIN, status: "complete" }) });
  await reads.read({ status: "unsupported", goal: null });
  assert.equal(reads.pin().status, "complete");
  assert.deepEqual(reads.published, []);
});

test("a pin on an engine with no goals is cancelled", async () => {
  const reads = goalReads({ assistant_routing_goal: JSON.stringify(PIN) });
  assert.deepEqual(await reads.read({ status: "unsupported", goal: null }), { status: "unsupported", goal: null });
  assert.equal(reads.pin().status, "cancelled");
  assert.deepEqual(reads.published, ["assistant-routing-changed"]);
});

test("the pinned goal's read shows the pin's objective and routing and keeps its native status", async () => {
  const reads = goalReads({ assistant_routing_goal: JSON.stringify(PIN) });
  const view = await reads.read({ status: "available", goal: { objective: PIN.objective, status: "paused" } });
  assert.equal(reads.pin().status, "paused");
  assert.deepEqual(view.routing, { mode: "junior", selection: JUNIOR });
  assert.equal(view.goal.objective, PIN.objective);
});

test("a goal read while a Set waits for its native acknowledgement keeps the old pin, and the Set saves its own", async () => {
  // The goal bar's Set (a canonical one) records its command as pending; this Set, the goal action's, records none.
  const NEW_OBJECTIVE = "Complete your assigned items and report back.";
  const newPin = { ...PIN, objective: NEW_OBJECTIVE };
  const metadata = {
    assistant_routing_goal: JSON.stringify(PIN),
    assistant_selection: serializeVibe64AssistantSelection({ ...JUNIOR, catalogRevision: `sha256:${"a".repeat(64)}` })
  };
  const published = [];
  const runtime = {
    store: {
      async writeMetadataValue(_sessionId, name, value) { metadata[name] = value; },
      async runSessionExclusive(_sessionId, _name, operation) { await operation(); return { acquired: true }; }
    },
    async getSessionWithoutSource(sessionId) { return { sessionId, metadata: { ...metadata } }; }
  };
  const sessionOptions = async () => ({
    session: { sessionId: "session-1", metadata: { ...metadata }, nativeExecutionRoot: os.tmpdir() },
    runtime
  });
  let nativeRead = { status: "available", threadId: "thread-1", goal: { objective: PIN.objective, status: "active" } };
  let readDuringSet;
  const goals = serviceGoals.createServiceGoals({
    state: { lifecycle: {}, trackShutdownWork() {}, assistantRuntime: { resolveAssistantUser: async () => null } },
    logger: silentLogger,
    sessionAccess: { runMainAgentWrite: async (_sessionId, _input, operation) => operation(await sessionOptions()) },
    assistantContext: { assistantSessionOptions: sessionOptions, applicationToolManifest: (context) => context },
    assistantPreparation: { prepareAgentSkillsInsideAgentWrite: async () => {} },
    assistantRouting: { prepareGoal: async (_sessionId, input, context) => ({ input, context, pinned: newPin }) },
    sessionAgent: {
      readGoal: async () => nativeRead,
      requireAssistantAccess: async () => ({ connectionIdentity: null }),
      async updateGoal() {
        // The new goal shows before the Set's result comes back, and the chat reads it then.
        nativeRead = { status: "available", threadId: "thread-1", goal: { objective: NEW_OBJECTIVE, status: "active", createdAt: 1 } };
        readDuringSet = await goals.readAgentGoal("session-1");
        return { ok: true, ...nativeRead };
      }
    },
    publishAgentSessionChanged: async (_sessionId, change) => { published.push(change.reason); }
  });
  const result = await goals.updateAgentGoal("session-1", { action: "set", objective: NEW_OBJECTIVE });
  assert.equal(result.ok, true);
  assert.equal(readDuringSet.goal.objective, NEW_OBJECTIVE);
  assert.deepEqual(JSON.parse(metadata.assistant_routing_goal), newPin, "the Set's pin is saved");
  assert.equal(published.includes("assistant-routing-changed"), false, "the old pin was not cancelled under the Set");
});

// A cancelled goal has ended like a complete one: nothing counts it as a live goal, and its pin no longer sends the
// session's goal reads to its old engine (else plan Pause refused "A goal holds this chat" while the goal bar showed
// none).
test("a cancelled goal has ended: never active, and its pin no longer picks the engine its goal reads go to", () => {
  assert.equal(goalStatusIsComplete("cancelled"), true);
  assert.equal(assistantGoalIsActive({ status: "cancelled" }), false);
  assert.equal(assistantGoalIsActive({ status: "active" }), true);
});
