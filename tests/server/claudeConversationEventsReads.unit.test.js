import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createClaudeConversationEvents } from "../../packages/vibe64-terminals/src/server/claudeConversationEvents.js";

// F21 (26 Dec 2026): a Data pass turn with 20 helpers ended "Claude event processing exceeded its queue limit.": Vibe64's
// handling of each Claude event fell behind the stream. Each event of a Main turn read JSKIT's native turn
// (`nativeTurn.read()`), which copies every message of the turn, so every streamed token and every helper's progress
// frame cost the whole turn so far. The watchdog's view of the turn is read only where it changes: a state event, or a
// background_tasks diagnostic, which carries the new tasks itself.

const TASKS = [{ id: "h1", kind: "local_agent", description: "Read the repositories", startedAt: "", status: "running" }];

function harness() {
  const calls = { reads: 0, away: 0, watch: 0, stop: 0 };
  let native = { phase: "", backgroundTasks: 1, tasks: TASKS, messages: [] };
  const quietWaits = {
    stop: () => { calls.stop += 1; },
    away: () => { calls.away += 1; },
    watch: () => { calls.watch += 1; },
    read: () => null,
    taskActivity: () => {},
    activity: () => {}
  };
  const store = {
    mutateSession: async (_sessionId, change) => ({ ...await change(), revision: 2 }),
    writeAgentRunEvent: async (_sessionId, _transport, { patch }) => ({ ...patch, events: [] }),
    clearConversationStream: () => null
  };
  const entry = {
    id: "claude-1",
    main: true,
    persistent: true,
    context: { sessionId: "s1", runtime: { store }, selection: { modelId: "m", modelProviderId: "p" } },
    turn: { id: "turn-1", active: true, state: "active", phase: "", startedAt: "" },
    nativeTurn: { read: () => { calls.reads += 1; return structuredClone(native); } },
    onEvent: null
  };
  const events = createClaudeConversationEvents({
    project: {},
    storage: { save: async () => {} },
    messagePolicy: {},
    owner: { snapshot: () => ({}) },
    accountQueries: { invalidateUsage: () => {} },
    publishSessionChanged: async () => {},
    trackShutdownWork: (work) => work,
    logger: silentLogger,
    quietWaits
  });
  return { calls, entry, events, setNative: (next) => { native = { ...native, ...next }; } };
}

test("a Main turn's streamed tokens and helper progress read the native turn once, not once per event", async () => {
  const { calls, entry, events } = harness();
  const EVENTS = 2000;
  for (let index = 0; index < EVENTS; index += 1) {
    await events.onEvent(entry, index % 2
      ? { type: "text", text: "x", messageId: "claude_m_0" }
      : { type: "provider-event", event: { type: "system", subtype: "task_progress", task_id: "h1", summary: "reading" } });
  }
  assert.ok(calls.reads <= 1, `${calls.reads} native reads for ${EVENTS} events`);
  assert.equal(calls.away, EVENTS, "the watchdog still follows every event: the turn works beside its helper");
});

test("the watchdog's view of the turn follows its state events and background_tasks diagnostics", async () => {
  const { calls, entry, events, setNative } = harness();
  await events.onEvent(entry, { type: "text", text: "x", messageId: "claude_m_0" });
  assert.equal(calls.away, 1);
  // The reply is written and only the helper owns the turn: JSKIT changes its phase and publishes a state event.
  setNative({ phase: "background" });
  await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
  assert.equal(calls.watch, 1, "the state event's read shows the background wait");
  await events.onEvent(entry, { type: "provider-event", event: { type: "system", subtype: "task_progress", task_id: "h1" } });
  assert.equal(calls.watch, 2);
  // The helper ended: the diagnostic carries no tasks, and the watchdog stops without another read.
  const reads = calls.reads;
  setNative({ backgroundTasks: 0, tasks: [] });
  await events.onEvent(entry, { type: "diagnostic", stage: "background_tasks", nativeEvent: "task_notification",
    active: true, pendingCommands: 0, backgroundTasks: 0, tasks: [] });
  assert.ok(calls.stop >= 1, "no background task left: the watchdog stops");
  assert.ok(calls.reads - reads <= 1, "the diagnostic's own tasks, not a read per event");
});
