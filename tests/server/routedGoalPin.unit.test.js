// A session's routed goal pin (`assistant_routing_goal`) follows its native goal: it ends when the native goal is gone,
// was replaced by another one, or cannot exist on the session's engine, and only a Set still waiting for its pin keeps
// it as it is. Support case #89 (16 Dec 2026): a Junior pin stayed active after its native goal was replaced by another,
// now complete, one, and Zap refused "Finish the routed goal first." while the chat showed no goal.
import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import os from "node:os";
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
  assert.equal(pinnedGoalStatus(PIN, { status: "available", goal: null }, null), "complete", "no native goal ends the pin");
  assert.equal(pinnedGoalStatus(PIN, REPLACED, { version: 1, id: "old", active: false }), "cancelled",
    "another native goal replaced the pinned one");
  assert.equal(pinnedGoalStatus(PIN, REPLACED, PENDING_SET), "active", "a Set's goal can show before its pin is saved");
  assert.equal(pinnedGoalStatus(PIN, REPLACED, { ...PENDING_SET, active: false }), "cancelled",
    "a Set that ended no longer holds the pin");
  assert.equal(pinnedGoalStatus(PIN, live, null), "active");
  assert.equal(pinnedGoalStatus(PIN, { status: "available", goal: { objective: PIN.objective, status: "paused" } }, null), "paused");
  assert.equal(pinnedGoalStatus({ ...PIN, status: "complete" }, live, null), "complete",
    "only an accepted Set or Resume reactivates a completed pin");
  assert.equal(pinnedGoalStatus(PIN, { status: "unsupported", goal: null }, null), "cancelled",
    "an engine with no goals cannot finish the pin");
  assert.equal(pinnedGoalStatus(PIN, { status: "unavailable", goal: null, error: "No connection." }, null), "active",
    "a read that failed leaves the pin as it is");
});

/** The goals service's goal read over one session's metadata, with the pin changes it publishes. */
function goalReads(metadata) {
  const published = [];
  const context = {
    // The session's files are there, so the read reaches its native goal.
    session: { sessionId: "session-1", metadata, nativeExecutionRoot: os.tmpdir() },
    runtime: { store: { async writeMetadataValue(_sessionId, name, value) { metadata[name] = value; } } }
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
