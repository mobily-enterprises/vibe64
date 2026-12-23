import assert from "node:assert/strict";
import test from "node:test";
import { backgroundItemsFrom, backgroundItemsKey } from "../../packages/vibe64-terminals/src/server/backgroundItems.js";

// A Claude turn's open tasks as JSKIT lists them (read().tasks and the background_tasks diagnostic), oldest first.
const task = (id, fields = {}) => ({ id, kind: "local_bash", description: `Runs ${id}`, startedAt: "2026-12-11T10:00:00.000Z",
  status: "running", ...fields });

test("each open background task is an item on the working line: its id, kind, Claude's own words, start and status", () => {
  assert.deepEqual(backgroundItemsFrom([task("watch"), task("agent", { kind: "local_agent", status: "stopping" })]), [
    { id: "watch", kind: "local_bash", label: "Runs watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" },
    { id: "agent", kind: "local_agent", label: "Runs agent", startedAt: "2026-12-11T10:00:00.000Z", status: "stopping" }
  ]);
  // Nothing listed, or nothing an engine could name, shows nothing.
  assert.deepEqual(backgroundItemsFrom(undefined), []);
  assert.deepEqual(backgroundItemsFrom([null, { description: "no id" }, task("  ")]), []);
});

test("an item's label is at most 200 characters, whole characters, and the line shows at most 50 items, oldest first", () => {
  const [item] = backgroundItemsFrom([task("long", { description: "🙂".repeat(250) })]);
  assert.equal(Array.from(item.label).length, 200);
  assert.equal(item.label, "🙂".repeat(200));
  const many = backgroundItemsFrom(Array.from({ length: 60 }, (_, index) => task(`task-${index}`)));
  assert.equal(many.length, 50);
  assert.deepEqual([many[0].id, many.at(-1).id], ["task-0", "task-49"]);
});

test("the working line republishes when its items' ids or statuses change, not when they stay the same", () => {
  const shown = backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build")]));
  assert.equal(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build", { description: "Other words" })])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build", { status: "stopping" })])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("test")])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch")])), shown);
});

// A restart cuts a turn off without its last write, so the run keeps the helpers its turn has running, which the resume
// note names (turnInterruptions.js); a turn that ends keeps none.
test("the Claude run record keeps its turn's running background items, and none once the turn ends", async () => {
  const { createClaudeConversationEvents } = await import("../../packages/vibe64-terminals/src/server/claudeConversationEvents.js");
  const patches = [];
  const runtime = {
    store: {
      mutateSession: async (_id, operation) => ({ ...await operation(), revision: 1 }),
      clearConversationStream: () => null,
      readConversationStream: () => null,
      writeAgentRunEvent: async (_id, _transport, { patch }) => { patches.push(patch); return { ...patch, events: [] }; }
    }
  };
  const events = createClaudeConversationEvents({
    project: {}, storage: { save: async () => {} }, messagePolicy: { skipAdmission: () => false },
    owner: { snapshot: () => ({}) }, accountQueries: {}, publishSessionChanged: async () => {},
    trackShutdownWork: () => {}, logger: { info() {}, warn() {} }
  });
  const tasks = [task("helper-1", { kind: "local_agent", description: "Item 2" })];
  const entry = {
    id: "thread-1", main: true, context: { runtime, sessionId: "s1", selection: { modelId: "m", modelProviderId: "p" } },
    turn: { id: "turn-1", phase: "", startedAt: "2026-12-23T04:00:00.000Z", active: true, state: "working" },
    nativeTurn: { read: () => ({ backgroundTasks: tasks.length, tasks }) }
  };
  await events.onEvent(entry, { type: "state", state: "working", active: true, message: "" });
  assert.deepEqual(patches.at(-1).backgroundItems, backgroundItemsFrom(tasks));
  await events.onEvent(entry, { type: "state", state: "completed", active: false, message: "" });
  assert.deepEqual(patches.at(-1).backgroundItems, []);
  // A turn cut off keeps, in its run, the items it was running: its end writes none over them.
  for (const state of ["interrupted", "failed"]) {
    await events.onEvent(entry, { type: "state", state: "working", active: true, message: "" });
    tasks.length = 0;
    await events.onEvent(entry, { type: "state", state, active: false, message: "" });
    assert.equal(Object.hasOwn(patches.at(-1), "backgroundItems"), false, `the end of a turn ${state} keeps the run's items`);
    tasks.push(task("helper-1", { kind: "local_agent", description: "Item 2" }));
  }
});

const MINUTE = 60_000;
const START = Date.parse("2026-12-23T10:00:00.000Z");

/** A clock and timers that move only when the test says so, a minute at a time. */
function fakeTime() {
  let nowMs = START;
  const timers = new Set();
  return {
    now: () => nowMs,
    setTimer(run, ms) {
      const timer = { at: nowMs + ms, run };
      timers.add(timer);
      return timer;
    },
    clearTimer(timer) {
      timers.delete(timer);
    },
    async advance(ms, eachMinute = async () => {}) {
      const end = nowMs + ms;
      while (nowMs < end) {
        nowMs = Math.min(end, nowMs + MINUTE);
        for (const timer of [...timers].sort((left, right) => left.at - right.at)) {
          if (timer.at > nowMs) continue;
          timers.delete(timer);
          timer.run();
        }
        await eachMinute();
        await new Promise(setImmediate);
      }
    },
    pending: () => timers.size
  };
}

/**
 * Claude's conversation events for one Main turn whose reply is written and that waits on one helper (the background
 * phase), with a quiet-wait watchdog on the test's clock: what each publish showed of the turn, and the notes sent.
 * @param {(dependencies: { time: ReturnType<typeof fakeTime>, deliver: (sessionId: string) => Promise<void> }) => object} quietWaitsFor
 */
async function backgroundTurn(quietWaitsFor, { noteTurn = false } = {}) {
  const { createClaudeConversationEvents } = await import("../../packages/vibe64-terminals/src/server/claudeConversationEvents.js");
  const time = fakeTime();
  const turns = [];
  const runtime = {
    store: {
      mutateSession: async (_id, operation) => ({ ...await operation(), revision: turns.length + 1 }),
      clearConversationStream: () => null,
      readConversationStream: () => null,
      completeConversationStreamMessage: () => null,
      writeConversationAssistantMessage: async (_id, message) => ({ id: message.messageId }),
      writeAgentRunEvent: async (_id, _transport, { patch }) => ({ ...patch, events: [] })
    }
  };
  const tasks = [task("helper-1", { kind: "local_agent", description: "Item 2" })];
  const entry = {
    id: "thread-1", main: true, context: { runtime, sessionId: "s1", selection: { modelId: "m", modelProviderId: "p" } },
    turn: { id: "turn-1", phase: "background", startedAt: "2026-12-23T10:00:00.000Z", active: true, state: "active" },
    nativeTurn: { read: () => ({ phase: entry.turn.active ? phase : "", backgroundTasks: tasks.length, tasks }) }
  };
  let phase = "background";
  let events;
  // Vibe64's note, steered into the turn: Claude admits it (the turn's state is written again, and the steer is
  // acknowledged) before the delivery answers. With `noteTurn`, Claude also answers it, once delivered: the turn leaves its
  // background phase (JSKIT's phase event), writes its reply and comes back to it.
  const answer = async () => {
    phase = "";
    await events.onEvent(entry, { type: "phase", phase });
    await events.onEvent(entry, { type: "text", text: "Item 2's helper still reads the schema.", messageId: "reply-1" });
    await events.onEvent(entry, { type: "message", message: { id: "reply-1", role: "assistant", text: "Item 2's helper still reads the schema.", complete: true } });
    phase = "background";
    await events.onEvent(entry, { type: "phase", phase });
  };
  const deliver = async () => {
    await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
    await events.onEvent(entry, { type: "admitted", messageId: "note-1", userEcho: true });
    if (noteTurn) setImmediate(answer);
  };
  const quietWaits = quietWaitsFor({ time, deliver });
  events = createClaudeConversationEvents({
    project: {}, storage: { save: async () => {} }, messagePolicy: { skipAdmission: () => false },
    owner: { snapshot: () => ({}) }, accountQueries: {},
    publishSessionChanged: async (_id, { payload }) => { if (payload?.agentSession) turns.push(payload.agentSession.turn); },
    trackShutdownWork: () => {}, logger: { info() {}, warn() {} }, quietWaits
  });
  const lastTurn = () => turns.at(-1);
  return { entry, events, lastTurn, tasks, time, turns };
}

// JSKIT passes a background task's own change (Claude's task frames) as a background_tasks diagnostic; it gives no task
// output, so those frames are the task activity a stretch can see.
test("a helper whose task frames come every minute never wakes its turn; one quiet for 10 minutes wakes it once, not again at 20", async () => {
  const { createQuietWaitWatchdog } = await import("../../packages/vibe64-terminals/src/server/quietWaitWatchdog.js");
  const notes = [];
  const { entry, events, lastTurn, tasks, time } = await backgroundTurn(({ time: clock, deliver }) => createQuietWaitWatchdog({
    note: async (sessionId, message) => { notes.push(message); await deliver(sessionId); return { delivered: true }; },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  }));
  const frame = { type: "diagnostic", stage: "background_tasks", nativeEvent: "task_updated", backgroundTasks: 1 };
  await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
  await time.advance(15 * MINUTE, () => events.onEvent(entry, { ...frame, tasks }));
  assert.deepEqual(notes, [], "a helper that works is not woken");

  await time.advance(10 * MINUTE);
  assert.equal(notes.length, 1, "ten quiet minutes wake the turn");
  const quietWait = { since: new Date(START + 15 * MINUTE).toISOString(), items: 1 };
  assert.deepEqual(lastTurn().quietWait, quietWait, "the working line shows the quiet stretch");
  await time.advance(10 * MINUTE);
  assert.equal(notes.length, 1, "the note's own admission does not start a new stretch: no second note at 20 minutes");
  assert.deepEqual(lastTurn().quietWait, quietWait, "and the stretch stays on the working line");

  // The AI's words end the stretch: the working line is published again without it.
  await events.onEvent(entry, { type: "text", text: "Still waiting on item 2.", messageId: "m1" });
  await new Promise(setImmediate);
  assert.equal(lastTurn().quietWait, null, "an ended stretch leaves no old label behind");
});

// JSKIT forwards each of Claude's native frames as a provider-event, among them a helper's progress (`task_progress`,
// which carries no output of its own but may carry a summary): that is the helper's activity, so a working helper is not
// woken, and a helper that then goes quiet is quiet since its last progress, not since it started.
test("a helper whose progress frames come every minute is not woken; ten quiet minutes after them wake it once, quiet for 10 min", async () => {
  const { createQuietWaitWatchdog } = await import("../../packages/vibe64-terminals/src/server/quietWaitWatchdog.js");
  const notes = [];
  const { entry, events, lastTurn, time } = await backgroundTurn(({ time: clock, deliver }) => createQuietWaitWatchdog({
    note: async (sessionId, message) => { notes.push(message); await deliver(sessionId); return { delivered: true }; },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  }));
  await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
  let minute = 0;
  await time.advance(15 * MINUTE, () => events.onEvent(entry, { type: "provider-event", event: { type: "system",
    subtype: "task_progress", task_id: "helper-1", description: "Item 2", summary: `Reading file ${++minute}`,
    usage: { total_tokens: minute * 100, tool_uses: minute, duration_ms: minute * MINUTE }, last_tool_name: "Read" } }));
  assert.deepEqual(notes, [], "a helper that reports progress is working, and is not woken");

  await time.advance(10 * MINUTE);
  assert.equal(notes.length, 1, "ten minutes after its last progress wake the turn");
  assert.match(notes[0], /`helper-1` \(Item 2\): quiet for 10 min, last output "Reading file 15"/u);
  assert.deepEqual(lastTurn().quietWait, { since: new Date(START + 15 * MINUTE).toISOString(), items: 1 });
});

// The watchdog's note is answered in the turn: the turn leaves its background phase for the reply and comes back to it.
// That reply is the note's own, so the quiet stretch it reports goes on, shown on the working line, and wakes no more.
test("the note's own reply, out of the background phase and back, keeps the quiet stretch and its label: one note in 20 minutes", async () => {
  const { createQuietWaitWatchdog } = await import("../../packages/vibe64-terminals/src/server/quietWaitWatchdog.js");
  const notes = [];
  const { entry, events, lastTurn, time } = await backgroundTurn(({ time: clock, deliver }) => createQuietWaitWatchdog({
    note: async (sessionId, message) => { notes.push(message); await deliver(sessionId); return { delivered: true }; },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  }), { noteTurn: true });
  await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
  await time.advance(20 * MINUTE);
  assert.equal(notes.length, 1, "one note in 20 minutes");
  assert.deepEqual(lastTurn().quietWait, { since: new Date(START).toISOString(), items: 1 }, "the quiet stretch is still shown");
});

// The wiring as the terminals compose it (serviceCommandServices.js createRoutedTurnWakes): a Main turn in its background
// phase is watched, its quiet stretch wakes it through the routed turn's note for the person whose request it runs, and
// the turn's end stops the watch, its working line keeping no quiet stretch.
test("a quiet background stretch wakes the turn through the routed turn's note, and the turn's end stops the watch", async () => {
  const { createRoutedTurnWakes } = await import("../../packages/vibe64-terminals/src/server/serviceCommandServices.js");
  const noted = [];
  const { entry, events, lastTurn, time } = await backgroundTurn(({ time: clock, deliver }) => createRoutedTurnWakes({
    logger: null,
    sessionAccess: {
      sessionContext: async () => ({ session: { metadata: { assistant_routing_request: JSON.stringify({ submittedBy: { id: "person-1" } }) } } }),
      projectRuntimeContext: () => ({ projectSlug: "shop" })
    },
    authorize: async (actor) => actor,
    noteMainChat: async (sessionId, input, options) => {
      noted.push({ sessionId, message: input.message, options });
      await deliver(sessionId);
      return { delivered: true };
    },
    clock: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }
  }).quietWaits);
  await events.onEvent(entry, { type: "state", state: "active", active: true, message: "" });
  assert.equal(time.pending(), 1, "the background phase is watched");
  await time.advance(10 * MINUTE);
  assert.equal(noted.length, 1, "the quiet stretch wakes the turn");
  assert.equal(noted[0].sessionId, "s1");
  assert.match(noted[0].message, /^Vibe64 noticed this turn has waited 10 min on its background tasks/u);
  assert.deepEqual(noted[0].options, { vibe64User: { id: "person-1" } });
  assert.deepEqual(lastTurn().quietWait, { since: new Date(START).toISOString(), items: 1 });

  entry.turn = { ...entry.turn, active: false, state: "completed" };
  await events.onEvent(entry, { type: "state", state: "completed", active: false, message: "" });
  assert.equal(lastTurn().quietWait, null, "the ended turn shows no quiet stretch");
  assert.equal(time.pending(), 0, "and its watch stopped");
});
