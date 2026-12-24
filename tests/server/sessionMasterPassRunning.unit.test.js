import assert from "node:assert/strict";
import test from "node:test";
import { sessionMasterPassRunning } from "../../packages/vibe64-terminals/src/server/serviceSessionRecords.js";

// The plan's review (23 Dec 2026): Save and Update wait while a Master pass runs, but they read only Main chat's request;
// a temporary chat keeps its own in its conversation record (temporaryConversationTurns.js routingContext), so a Master
// pass there let Save and Update rewrite the commit ids its passes keep.

const request = (status, task = "master-pass") => ({ assistant_routing_request: JSON.stringify({ messageId: "m1", status, task }) });
/** A session's records as Save and Update read them: Main chat's metadata and its conversations, as its store lists them. */
function records(metadata = {}, conversations = []) {
  const listed = [];
  const runtime = { store: { listSessionConversations: async (sessionId) => { listed.push(sessionId); return conversations; } } };
  return { runtime, session: { sessionId: "session-1", metadata }, listed };
}
const chat = (routingMetadata, fields = {}) => ({ conversationId: "chat-1", state: "open", routingMetadata, ...fields });

test("a Master pass running in a temporary chat holds Save and Update, as Main chat's does", async () => {
  const inChat = records({}, [chat({}, { conversationId: "chat-0" }), chat(request("working"))]);
  assert.deepEqual(await sessionMasterPassRunning(inChat.runtime, inChat.session), { autoSave: false }, "a temporary chat's Master pass");
  assert.deepEqual(inChat.listed, ["session-1"]);
  const main = records(request("working"));
  assert.deepEqual(await sessionMasterPassRunning(main.runtime, main.session), { autoSave: false }, "Main chat's Master pass");
});

// The catch-up review (23 Dec 2026): the hold said "Vibe64 saves its work then" with Automatically save changes off, when
// the end of the Master pass saves nothing. The hold names the switch of the chat that runs it: Main chat's preferences
// are the session's, a temporary chat's are its own record's.
test("the hold says whether the chat running the Master pass saves automatically: Main chat's switch, or the temporary chat's own", async () => {
  const routing = (autoSave) => ({ assistant_routing: JSON.stringify({ mode: "senior", autoSave }) });
  const main = records({ ...request("working"), ...routing(true) });
  assert.deepEqual(await sessionMasterPassRunning(main.runtime, main.session), { autoSave: true }, "Main chat's, on");
  const mainOff = records({ ...request("working"), ...routing(false) });
  assert.deepEqual(await sessionMasterPassRunning(mainOff.runtime, mainOff.session), { autoSave: false }, "Main chat's, off");
  // A temporary chat's Master pass follows that chat's switch, not Main chat's.
  const inChat = records(routing(true), [chat({ ...request("working"), ...routing(false) })]);
  assert.deepEqual(await sessionMasterPassRunning(inChat.runtime, inChat.session), { autoSave: false }, "a temporary chat's, off");
  const inChatOn = records(routing(false), [chat({ ...request("working"), ...routing(true) })]);
  assert.deepEqual(await sessionMasterPassRunning(inChatOn.runtime, inChatOn.session), { autoSave: true }, "a temporary chat's, on");
});

test("nothing holds Save and Update once each Master pass has ended, for other requests, or for a closing chat", async () => {
  for (const [why, metadata, conversations] of [
    ["no request anywhere", {}, []],
    ["Main chat's ended", request("complete"), []],
    ["a temporary chat's ended", {}, [chat(request("complete"))]],
    ["a temporary chat's other request", {}, [chat(request("working", "review"))]],
    ["a temporary chat that is closing", {}, [chat(request("working"), { state: "closing" })]]
  ]) {
    const { runtime, session } = records(metadata, conversations);
    assert.equal(await sessionMasterPassRunning(runtime, session), null, why);
  }
});
