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
const STOP_FAILED = "This AI conversation reached 2 GB, but Vibe64 could not stop its turn yet. " +
  "It tries again within a minute; you can also press **Stop**.";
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
  const state = {
    bytes: 0, time: 0, items: [], intervals: [], failInterrupts: 0, warningsExpected: false, warnings: [],
    // When set, the fake terminals publish a turn change while they stop, as the event bus does (it awaits each
    // listener's answer); it is called with the turn and must settle.
    publishTurnChange: null
  };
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
        if (state.publishTurnChange) await state.publishTurnChange(TURN);
        return { ok: true, stopped: true };
      },
      interruptAgentTurn: async (_sessionId, input) => {
        calls.push(["interrupt", input.reason]);
        if (state.publishTurnChange) await state.publishTurnChange(TURN);
        if (state.failInterrupts > 0) {
          state.failInterrupts -= 1;
          throw new Error("The turn could not be interrupted.");
        }
        return { ok: true };
      }
    },
    publishSessionChanged: async (_sessionId, event) => { published.push(event.reason); },
    logger: { warn: (fields, message) => {
      if (!state.warningsExpected) assert.fail(`no check fails: ${JSON.stringify(fields)}`);
      state.warnings.push(message);
    } },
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

test("a stop that fails at 2 GB leaves the turn watched, and the next check stops it", async (t) => {
  const w = await world(t);
  w.state.bytes = 2.1 * GB;
  w.state.failInterrupts = 1;
  w.state.warningsExpected = true;
  await w.watch.turnActive(TURN);
  assert.deepEqual(w.calls, [["measure", CONVERSATION_ID, { fresh: true }], ["interrupt", "conversation-size"]]);
  assert.equal(w.state.warnings.length, 1);
  assert.equal(w.state.intervals[0].cleared, false, "the minute's check still runs");
  // The chat says the stop did not go through, once, while it is tried again.
  assert.deepEqual(await w.notices(), [STOP_FAILED]);
  assert.deepEqual(w.published, ["conversation-size"]);
  // The next check, the minute's or a turn change past ten seconds, measures again and stops the turn.
  w.state.time = 60_000;
  await w.state.intervals[0].callback();
  assert.deepEqual(w.calls.slice(2), [["measure", CONVERSATION_ID, { fresh: true }], ["interrupt", "conversation-size"]]);
  assert.deepEqual(await w.notices(), [STOP_FAILED, STOPPED]);
  assert.deepEqual(w.published, ["conversation-size", "conversation-size"]);
  assert.equal(w.state.intervals[0].cleared, true);
  w.state.time = 120_000;
  assert.equal(w.watch.turnActive(TURN), null, "once stopped, the turn is not measured again");
  assert.equal(w.state.warnings.length, 1);
});

test("a turn change the stop itself publishes never waits on the stop, so the stop ends", async (t) => {
  const w = await world(t);
  w.state.bytes = 2.1 * GB;
  w.state.items = [{ id: "agent-1" }];
  // The stop's item stop and interrupt each publish a turn change inside the stop's own call chain (an unconfirmed
  // Claude stop does, 23 Dec 2026), and the event bus awaits the watch's answer. An answer that is the stop's own check
  // would never settle: the interrupt hung, and the watch never measured again.
  let check = null;
  const answers = [];
  w.state.publishTurnChange = async (turn) => {
    const answer = w.watch.turnActive(turn);
    answers.push(answer === null ? "none" : answer === check ? "the stop's own check" : "another check");
    if (answer === check) throw new Error("the stop would wait on itself");
    await answer;
  };
  check = w.watch.turnActive(TURN);
  await check;
  assert.deepEqual(answers, ["none", "none"]);
  assert.deepEqual(w.calls, [
    ["measure", CONVERSATION_ID, { fresh: true }], ["stop-item", "agent-1"], ["interrupt", "conversation-size"]
  ]);
  assert.deepEqual(await w.notices(), [STOPPED]);
  assert.equal(w.state.intervals[0].cleared, true);
});

test("a stop that fails while it publishes turn changes still lets the next check stop the turn", async (t) => {
  const w = await world(t);
  w.state.bytes = 2.1 * GB;
  w.state.failInterrupts = 1;
  w.state.warningsExpected = true;
  let check = null;
  const answers = [];
  w.state.publishTurnChange = async (turn) => {
    const answer = w.watch.turnActive(turn);
    answers.push(answer === null ? "none" : answer === check ? "the stop's own check" : "another check");
    if (answer === check) throw new Error("the stop would wait on itself");
    await answer;
  };
  check = w.watch.turnActive(TURN);
  await check;
  assert.deepEqual(w.state.warnings, ["A working turn's AI conversation size could not be checked; the next check tries again."]);
  // The failed stop is no longer stopping: a turn change past ten seconds measures again and stops the turn.
  w.state.time = 20_000;
  check = w.watch.turnActive(TURN);
  await check;
  assert.deepEqual(answers, ["none", "none"]);
  assert.equal(w.state.warnings.length, 1);
  assert.deepEqual(w.calls, [
    ["measure", CONVERSATION_ID, { fresh: true }], ["interrupt", "conversation-size"],
    ["measure", CONVERSATION_ID, { fresh: true }], ["interrupt", "conversation-size"]
  ]);
  assert.deepEqual(await w.notices(), [STOP_FAILED, STOPPED]);
});

test("a stop that fails again and again tells the chat once", async (t) => {
  const w = await world(t);
  w.state.bytes = 2.1 * GB;
  w.state.failInterrupts = 2;
  w.state.warningsExpected = true;
  await w.watch.turnActive(TURN);
  w.state.time = 60_000;
  await w.state.intervals[0].callback();
  assert.equal(w.state.warnings.length, 2, "each failed stop is still logged");
  assert.deepEqual(await w.notices(), [STOP_FAILED], "the chat is told once per conversation");
  assert.deepEqual(w.published, ["conversation-size"]);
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
