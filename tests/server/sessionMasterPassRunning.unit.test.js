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
  assert.equal(await sessionMasterPassRunning(inChat.runtime, inChat.session), true, "a temporary chat's Master pass");
  assert.deepEqual(inChat.listed, ["session-1"]);
  const main = records(request("working"));
  assert.equal(await sessionMasterPassRunning(main.runtime, main.session), true, "Main chat's Master pass");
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
    assert.equal(await sessionMasterPassRunning(runtime, session), false, why);
  }
});
