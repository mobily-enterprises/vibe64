// 17 Dec 2026: one long plan turn full of reviewer agents grew a conversation to 25 GB, because its 2 GB limit was
// checked only before each message. A working turn is now measured while it works, and stopped at 2 GB.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { measureNothing } from "../../packages/vibe64-sessions/src/server/conversationSize.js";
import { createConversationSizeWatch } from "../../packages/vibe64-sessions/src/server/conversationSizeWatch.js";

const GB = 1024 ** 3;
const SESSION_ID = "main";
const CONVERSATION_ID = "0f6c2a8e-1111-4222-8333-444455556666";
const STOPPED = "Stopped by Vibe64: this AI conversation reached 2 GB. Your files and chat are kept; press **Zap context** " +
  "to continue in a fresh conversation.";
const TURN = { projectSlug: "shop", sessionId: SESSION_ID };

async function world(t, { measure = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-conversation-size-watch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state/projects/shop") });
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION_ID, metadata: {
    source_path: "/source/main",
    claude_conversation_id: CONVERSATION_ID,
    agent_identity_provider: "claude",
    agent_identity_conversation_id: CONVERSATION_ID
  } });
  const state = { bytes: 0, time: 0, items: [], intervals: [] };
  const calls = [];
  const published = [];
  const watch = createConversationSizeWatch({
    measure: measure ? async (binding, options) => {
      calls.push(["measure", binding.conversationId, options]);
      return state.bytes;
    } : measureNothing,
    project: { runInProjectContext: async (slug, run) => { assert.equal(slug, "shop"); return run(); },
      createRuntimeWithoutSource: async () => ({ store }) },
    terminals: {
      agentSessionState: async () => ({ turn: { active: true, backgroundItems: state.items } }),
      stopAgentBackgroundItem: async (_sessionId, { itemId }) => {
        calls.push(["stop-item", itemId]);
        state.items = state.items.filter((item) => item.id !== itemId);
        return { ok: true, stopped: true };
      },
      interruptAgentTurn: async (_sessionId, input) => { calls.push(["interrupt", input.reason]); return { ok: true }; }
    },
    publishSessionChanged: async (_sessionId, event) => { published.push(event.reason); },
    logger: { warn: (fields) => assert.fail(`no check fails: ${JSON.stringify(fields)}`) },
    now: () => state.time,
    timers: {
      setInterval: (callback, ms) => { const timer = { callback, ms, cleared: false }; state.intervals.push(timer); return timer; },
      clearInterval: (timer) => { timer.cleared = true; }
    }
  });
  t.after(() => watch.close());
  const notices = async () => (await store.readConversationLog(SESSION_ID)).map((turn) => turn.system?.text).filter(Boolean);
  return { state, calls, published, watch, notices };
}

test("a working turn reaching 2 GB stops with its helper agents, once, and the chat says why", async (t) => {
  const w = await world(t);
  // The turn starts: measured at once, fresh, and every minute while it works.
  w.state.bytes = 1.5 * GB;
  await w.watch.turnActive(TURN);
  assert.deepEqual(w.calls, [["measure", CONVERSATION_ID, { fresh: true }]]);
  assert.equal(w.state.intervals.length, 1);
  assert.equal(w.state.intervals[0].ms, 60_000);
  // A helper starting within ten seconds of a check waits for the next one; the minute's check measures again.
  await w.watch.turnActive(TURN);
  assert.equal(w.calls.length, 1);
  w.state.bytes = 2.1 * GB;
  w.state.items = [{ id: "agent-1" }, { id: "agent-2" }];
  w.state.time = 60_000;
  await w.state.intervals[0].callback();
  assert.deepEqual(w.calls.slice(1), [
    ["measure", CONVERSATION_ID, { fresh: true }],
    ["stop-item", "agent-1"], ["stop-item", "agent-2"],
    ["interrupt", "conversation-size"]
  ]);
  assert.deepEqual(await w.notices(), [STOPPED]);
  assert.deepEqual(w.published, ["conversation-size"]);
  assert.equal(w.state.intervals[0].cleared, true);
  // The stop's own turn changes are not measured or stopped again.
  w.state.time = 120_000;
  await w.watch.turnActive(TURN);
  assert.equal(w.calls.length, 5);
  // The next turn, after its end, is watched again.
  w.watch.turnIdle(TURN);
  w.state.bytes = 0.1 * GB;
  await w.watch.turnActive(TURN);
  assert.deepEqual(w.calls.at(-1), ["measure", CONVERSATION_ID, { fresh: true }]);
  assert.deepEqual(await w.notices(), [STOPPED]);
});

test("below 2 GB, or without a host measure, a working turn is never stopped", async (t) => {
  const below = await world(t);
  below.state.bytes = 2 * GB - 1;
  below.state.items = [{ id: "agent-1" }];
  await below.watch.turnActive(TURN);
  assert.deepEqual(below.calls, [["measure", CONVERSATION_ID, { fresh: true }]]);
  const unmeasured = await world(t, { measure: false });
  assert.equal(unmeasured.watch.turnActive(TURN), null);
  assert.deepEqual(unmeasured.state.intervals, []);
  assert.deepEqual(await below.notices(), []);
});
