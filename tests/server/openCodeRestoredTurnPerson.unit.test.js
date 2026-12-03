import assert from "node:assert/strict";
import test from "node:test";

import { createOpenCodeConversationEvents } from "../../packages/vibe64-terminals/src/server/openCodeConversationEvents.js";
import { OPENCODE_AGENT_RUN_ID } from "../../packages/vibe64-terminals/src/server/openCodeConversationPresentation.js";

// An OpenCode turn restored after a restart took its person from its run record, which JSKIT's monitor writes in the
// session's own folder, where the session's AI can write as the editor's own account. The editor keeps each turn's
// person itself, when it sends the turn's message, in the session's trusted records (opencode_turn_people), and a
// restored turn takes its person from there alone.
test("a restored OpenCode turn takes its person from the editor's own record, never from the run record", () => {
  const events = createOpenCodeConversationEvents({
    project: {},
    publishSessionChanged: async () => {},
    trackShutdownWork: (work) => work,
    sharedRuntime: { turns: new Map(), temporaryConversations: new Map() },
    presentation: {}
  });
  const context = {
    key: "session-a",
    session: {
      agentRuns: [{ id: OPENCODE_AGENT_RUN_ID, turnId: "msg_1", submittedBy: { username: "mallory", role: "owner" } }],
      metadata: {
        opencode_turn_people: JSON.stringify({ schemaVersion: 1, turns: [{ turnId: "msg_1", submittedBy: { username: "alice", role: "member" } }] })
      }
    }
  };
  const monitor = events.messageMonitorProjection(context);
  const restored = monitor.prepare({ id: "msg_1", restored: true }, { vibe64User: null });
  assert.deepEqual(restored.submittedBy, { username: "alice", role: "member" });
  assert.equal(restored.actorKnown, true);
  const unknown = monitor.prepare({ id: "msg_2", restored: true }, { vibe64User: null });
  assert.equal(unknown.actorKnown, false);
  assert.equal(unknown.submittedBy, null);
});
