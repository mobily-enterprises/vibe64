import assert from "node:assert/strict";
import test from "node:test";
import {
  HELD_MESSAGES_METADATA,
  HELD_MESSAGE_RESTARTED,
  createHeldMessageRecords
} from "../../packages/vibe64-sessions/src/server/heldMessageRecords.js";

const HOUR_MS = 60 * 60_000;

function recordsWorld(initial = null) {
  const metadata = new Map(initial ? [[HELD_MESSAGES_METADATA, JSON.stringify(initial)]] : []);
  const runtime = {
    store: {
      mutateSession: (_sessionId, operation) => operation(),
      readMetadataValue: async (_sessionId, name) => metadata.get(name) || "",
      writeMetadataValue: async (_sessionId, name, value) => { metadata.set(name, value); }
    }
  };
  const records = createHeldMessageRecords({ createRuntimeWithoutSource: async () => runtime });
  return { metadata, records, saved: () => JSON.parse(metadata.get(HELD_MESSAGES_METADATA)) };
}

test("a held-message record keeps the 50 newest entries and drops one a day old, whatever order they were written", async () => {
  const now = Date.now();
  const entries = Array.from({ length: 60 }, (_, index) => ({
    messageId: `message-${index}`,
    status: "waiting",
    // Oldest first, each a minute apart, all within the day.
    at: new Date(now - (60 - index) * 60_000).toISOString()
  }));
  const aged = { messageId: "aged", status: "not-sent", at: new Date(now - 25 * HOUR_MS).toISOString(), error: "old", code: "" };
  const { records, saved } = recordsWorld({ schemaVersion: 1, entries: [aged, ...entries, { status: "waiting", at: new Date(now).toISOString() }] });

  await records.hold("session-1", "message-new");

  const kept = saved();
  assert.equal(kept.schemaVersion, 1);
  assert.equal(kept.entries.length, 50);
  assert.equal(kept.entries.at(-1).messageId, "message-new");
  assert.deepEqual(kept.entries.slice(0, 49).map((entry) => entry.messageId), entries.slice(-49).map((entry) => entry.messageId));
  assert.equal(kept.entries.some((entry) => entry.messageId === "aged"), false);
  assert.equal(kept.entries.some((entry) => !entry.messageId), false, "an entry with no message id is dropped");
});

test("holding a message again moves it to the end instead of recording it twice", async () => {
  const { records, saved } = recordsWorld();
  await records.hold("session-1", "first");
  await records.hold("session-1", "second");
  await records.hold("session-1", "first");
  assert.deepEqual(saved().entries.map((entry) => entry.messageId), ["second", "first"]);
});

test("a settled message is kept only when it ended unsent, with its refusal", async () => {
  const { records, saved } = recordsWorld();
  await records.hold("session-1", "sent");
  await records.hold("session-1", "refused");
  await records.settle("session-1", "sent", { status: "sent" });
  await records.settle("session-1", "refused", { status: "not-sent", error: " No room. ", code: "no_room" });

  assert.deepEqual(saved().entries.map(({ messageId, status, error, code }) => ({ messageId, status, error, code })), [
    { messageId: "refused", status: "not-sent", error: "No room.", code: "no_room" }
  ]);
  assert.deepEqual(await records.read("session-1", "refused"), {
    status: "not-sent", messageId: "refused", error: "No room.", code: "no_room", recorded: true
  });
  assert.equal(await records.read("session-1", "sent"), null);
});

test("a message still marked waiting after a restart answers with the restart's refusal, and an unreadable record answers nothing", async () => {
  const { records } = recordsWorld();
  await records.hold("session-1", "waiting-message");
  assert.deepEqual(await records.read("session-1", "waiting-message"), {
    status: "not-sent",
    messageId: "waiting-message",
    error: HELD_MESSAGE_RESTARTED.error,
    code: HELD_MESSAGE_RESTARTED.code,
    recorded: true
  });
  assert.equal(await records.read("session-1", "unknown-message"), null);

  const unreadable = recordsWorld();
  unreadable.metadata.set(HELD_MESSAGES_METADATA, "{not json");
  assert.equal(await unreadable.records.read("session-1", "waiting-message"), null);
  await unreadable.records.hold("session-1", "fresh");
  assert.deepEqual(unreadable.saved().entries.map((entry) => entry.messageId), ["fresh"]);
});
