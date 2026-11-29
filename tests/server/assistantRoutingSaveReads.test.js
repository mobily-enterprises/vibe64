import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../fixtures/assistantRouting.js";

const request = { messageId: "request-1", message: "Yes, implement it.", submissionKind: "send" };
const completion = () => ({ payload: { agentRun: { active: false, state: "completed", providerTurnId: "turn-1" } } });

// The changes one main-chat message publishes, with each metadata write the session store answers with the session
// revision that holds it, as the real store does (vibe64SessionStore.unit.test.js).
async function sentMessage(t, mode) {
  const f = await fixture(t, { mode });
  let revision = 10;
  const write = f.context.runtime.store.writeMetadataValue;
  f.context.runtime.store.writeMetadataValue = async (id, name, value) => {
    await write(id, name, value);
    revision += 1;
    if (name === "assistant_selection") f.events.push({ write: "assistant_selection" });
    return { sessionId: id, revision };
  };
  await f.service.send("session-1", request, f.context);
  await f.service.afterTurn("session-1", completion(), f.context);
  return f.events;
}

// A routing save changes only the request, which its change carries with the revision that holds it: the main chat
// shows it from the change, and nothing else its viewers read (the session, its renewal, AI access) changes. The
// delivery's switch of the session's assistant is the one change to them, and announces itself once, after the write,
// asking for the session and AI access; a delivery that keeps the assistant announces nothing more.
for (const [mode, switched] of [["senior", false], ["junior", true], ["auto", true]]) {
  test(`a ${mode} message's routing saves carry their request and revision, and ${switched ? "its" : "no"} assistant switch reads the session`, async (t) => {
    const events = await sentMessage(t, mode);
    // A chat notice adds a turn to the conversation, which its change still reads (assistantRoutingRecords.js).
    const saves = events.filter((event) => event.payload?.assistantRoutingRequest && !event.payload.conversationLogPatch);
    assert.ok(saves.length >= 5, `${saves.length} saves`);
    for (const save of saves) {
      assert.equal(save.reason, "assistant-routing-changed");
      assert.equal(Number.isSafeInteger(save.session?.revision), true);
      assert.deepEqual(save.payload.clientRefresh, { includeAccess: false, includeList: false });
    }
    const written = events.findIndex((event) => event.write);
    const switches = events.filter((event) => event.reason === "assistant-routing-changed" && !event.payload?.assistantRoutingRequest);
    assert.deepEqual(switches.map((event) => event.payload.clientRefresh), switched ? [{ includeList: false }] : []);
    if (switched) assert.equal(events.indexOf(switches[0]), written + 1);
  });
}
