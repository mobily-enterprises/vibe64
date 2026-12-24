import assert from "node:assert/strict";
import test from "node:test";

import {
  createCodexContextCompactionRecorder,
  recordCodexContextUsageSignal
} from "../../packages/vibe64-terminals/src/server/codexContextRenewalSignals.js";
import { codexContextUsageFromNotification } from "@jskit-ai/assistant-core/server/codex-events";

function memoryStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = new Set();
  return {
    async mutateSession(_sessionId, operation) {
      return operation();
    },
    async readMetadataValue(_sessionId, name) {
      return values.get(name) || "";
    },
    async writeMetadataValue(_sessionId, name, value) {
      writes.add(name);
      values.set(name, String(value));
    },
    value(name) {
      return values.get(name) || "";
    },
    /** The distinct names written since the store was made, in the order each was first written (a repeat is not seen). */
    written() {
      return [...writes];
    }
  };
}

/** The recorder Codex registration calls when a native event asks for a context refresh: it counts the compaction. */
function compactionRecorder(store) {
  return createCodexContextCompactionRecorder({
    project: { createSessionStore: async () => store },
    runOwner: { readAgentRunForSession: async () => null }
  });
}

function compactionItem(itemId, turnId) {
  return { method: "item/completed", params: { item: { id: itemId, type: "contextCompaction" }, turnId } };
}

function compactionEvidence(store) {
  return {
    count: store.value("agent_context_compaction_count"),
    key: store.value("agent_context_compaction_last_key")
  };
}

test("context compaction signals accumulate once per stable provider event", async () => {
  const store = memoryStore({ agent_briefing_delivered: "yes" });
  const recordCompaction = compactionRecorder(store);
  const compacted = { reason: "context_compacted" };

  await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted);
  assert.deepEqual(compactionEvidence(store), { count: "1", key: "context_compacted:thread-1:turn-1:item-1" });
  assert.ok(!Number.isNaN(Date.parse(store.value("agent_context_compaction_last_at"))));
  await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted);
  assert.deepEqual(compactionEvidence(store), { count: "1", key: "context_compacted:thread-1:turn-1:item-1" });
  await recordCompaction("session-1", "thread-1", compactionItem("item-2", "turn-2"), compacted);
  assert.deepEqual(compactionEvidence(store), { count: "2", key: "context_compacted:thread-1:turn-2:item-2" });
});

// An older compaction event that arrives again, after a newer one, is still the same compaction: counting it twice
// would push renewal advice to "consider" or "soon" early.
test("an older context compaction that arrives again after a newer one is not counted again", async () => {
  const store = memoryStore({ agent_briefing_delivered: "yes" });
  const recordCompaction = compactionRecorder(store);
  const compacted = { reason: "context_compacted" };

  await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted);
  await recordCompaction("session-1", "thread-1", compactionItem("item-2", "turn-2"), compacted);
  const redelivered = await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted);
  assert.equal(redelivered.duplicate, true);
  assert.equal(store.value("agent_context_compaction_count"), "2");
  await recordCompaction("session-1", "thread-1", compactionItem("item-3", "turn-3"), compacted);
  assert.deepEqual(compactionEvidence(store), { count: "3", key: "context_compacted:thread-1:turn-3:item-3" });

  // A session counted before the list of counted keys existed still knows its last one.
  const counted = memoryStore({ agent_briefing_delivered: "yes", agent_context_compaction_count: "1",
    agent_context_compaction_last_key: "context_compacted:thread-1:turn-1:item-1" });
  await compactionRecorder(counted)("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted);
  assert.equal(counted.value("agent_context_compaction_count"), "1");
});

test("non-compaction and unidentifiable signals do not affect renewal evidence", async () => {
  const store = memoryStore({ agent_briefing_delivered: "yes" });
  const recordCompaction = compactionRecorder(store);
  await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), { reason: "context_refresh_required" });
  assert.deepEqual(compactionEvidence(store), { count: "", key: "" });
  assert.equal(await recordCompaction("session-1", "", compactionItem("item-2", "turn-2"), { reason: "context_compacted" }), null);
  assert.deepEqual(compactionEvidence(store), { count: "", key: "" });
});

// A notification for a thread the session no longer runs, or one that arrives before the session's briefing reached
// the AI, is no evidence for this conversation's renewal.
test("a context refresh for another thread, or before the briefing was delivered, records nothing", async () => {
  const compacted = { reason: "context_compacted" };
  const stale = memoryStore({ agent_briefing_delivered: "yes", agent_identity_conversation_id: "thread-2" });
  assert.equal(await compactionRecorder(stale)("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted), null);
  assert.deepEqual(stale.written(), []);
  const unbriefed = memoryStore({ agent_identity_conversation_id: "thread-1" });
  assert.equal(await compactionRecorder(unbriefed)("session-1", "thread-1", compactionItem("item-1", "turn-1"), compacted), null);
  assert.deepEqual(unbriefed.written(), []);
});

// Review, 23 Dec 2026: each compaction also wrote a "refresh pending" state, and the next message cleared it with a
// receipt saying a refresh went with its prompt, though nothing read the state and no prompt carried a refresh.
test("a context refresh writes only the compaction evidence renewal advice reads", async () => {
  const store = memoryStore({ agent_briefing_delivered: "yes", agent_identity_conversation_id: "thread-1" });
  const recordCompaction = compactionRecorder(store);
  await recordCompaction("session-1", "thread-1", compactionItem("item-1", "turn-1"), { reason: "context_compacted" });
  assert.deepEqual(compactionEvidence(store), { count: "1", key: "context_compacted:thread-1:turn-1:item-1" });
  assert.deepEqual(store.written().sort(), [
    "agent_context_compaction_count", "agent_context_compaction_keys", "agent_context_compaction_last_at",
    "agent_context_compaction_last_key"
  ]);
  const other = memoryStore({ agent_briefing_delivered: "yes", agent_identity_conversation_id: "thread-1" });
  await compactionRecorder(other)("session-1", "thread-1", compactionItem("item-2", "turn-2"), { reason: "context_refresh_required" });
  assert.deepEqual(other.written(), []);
});

test("Codex main-thread token usage persists last-turn context pressure, not cumulative spend", async () => {
  const store = memoryStore({ agent_identity_conversation_id: "thread-1" });
  const notification = {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-1",
      tokenUsage: {
        last: {
          inputTokens: 16805,
          outputTokens: 5,
          totalTokens: 16810
        },
        modelContextWindow: 258400,
        total: {
          inputTokens: 33587,
          outputTokens: 10,
          totalTokens: 33597
        }
      },
      turnId: "turn-2"
    }
  };

  assert.deepEqual(codexContextUsageFromNotification(notification), {
    cumulativeTokens: 33597,
    inputTokens: 16805,
    threadId: "thread-1",
    turnId: "turn-2",
    usedTokens: 16810,
    windowTokens: 258400
  });
  assert.deepEqual(await recordCodexContextUsageSignal(store, "session-1", notification, {
    at: "2026-08-24T02:00:00.000Z",
    expectedThreadId: "thread-1"
  }), {
    at: "2026-08-24T02:00:00.000Z",
    cumulativeTokens: 33597,
    exact: true,
    inputTokens: 16805,
    providerId: "codex",
    threadId: "thread-1",
    turnId: "turn-2",
    usedTokens: 16810,
    windowTokens: 258400
  });
  assert.equal(await recordCodexContextUsageSignal(store, "session-1", notification, {
    expectedThreadId: "other-thread"
  }), null);
});

test("Codex context usage rejects malformed evidence and stale or replayed thread events", async () => {
  const notification = {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-1",
      tokenUsage: {
        last: { inputTokens: 80, totalTokens: 90 },
        modelContextWindow: 100,
        total: { totalTokens: 120 }
      },
      turnId: "turn-2"
    }
  };
  assert.equal(codexContextUsageFromNotification({
    ...notification,
    params: {
      ...notification.params,
      tokenUsage: {
        ...notification.params.tokenUsage,
        last: { inputTokens: -1, totalTokens: 90 }
      }
    }
  }), null);
  assert.equal(codexContextUsageFromNotification({
    ...notification,
    params: {
      ...notification.params,
      tokenUsage: {
        ...notification.params.tokenUsage,
        modelContextWindow: null
      }
    }
  }), null);

  const store = memoryStore({ agent_identity_conversation_id: "thread-1" });
  assert.ok(await recordCodexContextUsageSignal(store, "session-1", notification, {
    expectedThreadId: "thread-1"
  }));
  const replay = structuredClone(notification);
  replay.params.turnId = "turn-1";
  replay.params.tokenUsage.total.totalTokens = 110;
  assert.equal(await recordCodexContextUsageSignal(store, "session-1", replay, {
    expectedThreadId: "thread-1"
  }), null);

  await store.writeMetadataValue("session-1", "agent_identity_conversation_id", "thread-2");
  notification.params.tokenUsage.total.totalTokens = 130;
  assert.equal(await recordCodexContextUsageSignal(store, "session-1", notification, {
    expectedThreadId: "thread-1"
  }), null);
});
