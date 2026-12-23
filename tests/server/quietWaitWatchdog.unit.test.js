import assert from "node:assert/strict";
import test from "node:test";

import { QUIET_WAIT_MS, createQuietWaitWatchdog } from "../../packages/vibe64-terminals/src/server/quietWaitWatchdog.js";

// A Main turn whose reply is written and that waits only on background tasks wakes its AI once its tasks and the
// chat have been quiet for 10 minutes (quietWaitWatchdog.js): one note per quiet stretch, naming each quiet task, how
// long it has been quiet and its last output line. The clock and timers are the test's own.

const MINUTE = 60_000;
const SESSION = "2026-12-23_10-00-00";
const START = Date.parse("2026-12-23T10:00:00.000Z");

/** A clock and timers that move only when the test says so. */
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
    /** Moves the clock on, a minute at a time, running each timer that falls due. */
    advance(ms, eachMinute = () => {}) {
      const end = nowMs + ms;
      while (nowMs < end) {
        nowMs = Math.min(end, nowMs + MINUTE);
        for (const timer of [...timers].sort((left, right) => left.at - right.at)) {
          if (timer.at > nowMs) continue;
          timers.delete(timer);
          timer.run();
        }
        eachMinute();
      }
    },
    pending: () => timers.size
  };
}

function watchdog() {
  const time = fakeTime();
  const notes = [];
  const quiet = [];
  const dog = createQuietWaitWatchdog({
    note: async (sessionId, message) => { notes.push({ sessionId, message }); },
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer
  });
  const task = { id: "b3x9", label: "Follow the test machine check", status: "running", startedAt: new Date(START).toISOString() };
  const watch = (items = [task]) => dog.watch(SESSION, { turnId: "turn-1", items, onShown: () => quiet.push(SESSION) });
  return { dog, notes, quiet, task, time, watch };
}

test("the quiet stretch is ten minutes", () => {
  assert.equal(QUIET_WAIT_MS, 10 * MINUTE);
});

test("a quiet task wakes the turn exactly once after ten minutes, and not again in the next ten", () => {
  const { dog, notes, quiet, time, watch } = watchdog();
  watch();
  time.advance(9 * MINUTE);
  assert.deepEqual(notes, [], "nine quiet minutes are not the line");
  assert.equal(dog.read(SESSION, "turn-1"), null, "and the page shows no quiet stretch yet");
  time.advance(MINUTE);
  assert.equal(notes.length, 1, "ten quiet minutes wake the turn");
  assert.equal(notes[0].sessionId, SESSION);
  assert.match(notes[0].message, /^Vibe64 noticed this turn has waited 10 min on its background tasks/u);
  assert.match(notes[0].message, /`b3x9` \(Follow the test machine check\): quiet for 10 min, last output no output yet/u);
  assert.match(notes[0].message, /does it wait on something that never started\?/u);
  assert.deepEqual(quiet, [SESSION], "the page is told once the stretch is quiet");
  assert.deepEqual(dog.read(SESSION, "turn-1"), { since: new Date(START).toISOString(), items: 1 });
  // The same items, published again, keep the stretch: nothing new happened.
  watch();
  time.advance(10 * MINUTE);
  assert.equal(notes.length, 1, "once per quiet stretch");
  assert.equal(dog.read(SESSION, "another-turn"), null, "another turn's read shows nothing");
});

test("a task producing output every minute never wakes the turn", () => {
  const { dog, notes, task, time, watch } = watchdog();
  watch();
  let minute = 0;
  time.advance(30 * MINUTE, () => {
    minute += 1;
    watch([{ ...task, lastOutput: `line ${minute}\n`, outputAt: new Date(time.now()).toISOString() }]);
  });
  assert.deepEqual(notes, []);
  assert.equal(dog.read(SESSION, "turn-1"), null);
});

test("a chat event starts a new stretch, which wakes once ten minutes after it, naming the task's last output line", async () => {
  const { dog, notes, task, time, watch } = watchdog();
  watch([{ ...task, lastOutput: "compiling\nwaiting for runner `slot 2`\n", outputAt: new Date(START).toISOString() }]);
  time.advance(8 * MINUTE);
  dog.activity(SESSION);
  time.advance(8 * MINUTE);
  assert.deepEqual(notes, [], "eight minutes after the event are not the line");
  time.advance(2 * MINUTE);
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /has waited 10 min on its background tasks/u);
  // The task itself has said nothing for all 18 minutes.
  assert.match(notes[0].message, /quiet for 18 min, last output "waiting for runner 'slot 2'"/u);
  // Another event after the wake (once its note is delivered) starts another stretch, which wakes once more.
  await new Promise(setImmediate);
  dog.activity(SESSION);
  assert.equal(dog.read(SESSION, "turn-1"), null, "the page's quiet stretch ends with the event");
  time.advance(10 * MINUTE);
  assert.equal(notes.length, 2);
});

test("the timer stops with the turn: a turn that ended or no longer waits is never woken", () => {
  const { dog, notes, time, watch } = watchdog();
  watch();
  time.advance(5 * MINUTE);
  dog.stop(SESSION);
  assert.equal(time.pending(), 0, "no timer is left");
  time.advance(20 * MINUTE);
  assert.deepEqual(notes, []);
  watch([]);
  assert.equal(time.pending(), 0, "a turn with no background item is not watched");
});

test("a note that fails is only logged", async () => {
  const time = fakeTime();
  const warnings = [];
  const dog = createQuietWaitWatchdog({
    note: async () => { throw new Error("the turn ended"); },
    logger: { warn: (fields) => warnings.push(fields.event), info() {}, error() {}, debug() {} },
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer
  });
  assert.equal(await dog.note(SESSION, "hello"), null);
  assert.deepEqual(warnings, ["vibe64.quiet_wait.note_failed"]);
});

// The wake is Vibe64's own note, steered into the turn: its admission (the chat's admit and state events while it is
// delivered) is not the person's or the AI's, so the quiet stretch it reports goes on, the page keeps showing it, and no
// second note comes at 20 minutes. What the AI or the person does after it ends the stretch, and the page hears so.
test("the note's own admission keeps the quiet stretch; an event after it ends the stretch and tells the page", async () => {
  const time = fakeTime();
  const notes = [];
  const shown = [];
  const delivered = [];
  /** @type {ReturnType<typeof createQuietWaitWatchdog>} */
  let dog;
  dog = createQuietWaitWatchdog({
    note: async (sessionId, message) => {
      notes.push(message);
      // The steer's admission arrives while the note is delivered.
      dog.activity(sessionId);
      await null;
      dog.activity(sessionId);
      delivered.push(sessionId);
      return { delivered: true };
    },
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer
  });
  const task = { id: "b3x9", label: "Follow the test machine check", status: "running", startedAt: new Date(START).toISOString() };
  dog.watch(SESSION, { turnId: "turn-1", items: [task], onShown: () => shown.push(dog.read(SESSION, "turn-1")) });
  time.advance(10 * MINUTE);
  await new Promise(setImmediate);
  assert.equal(notes.length, 1);
  assert.deepEqual(delivered, [SESSION], "the note was delivered");
  const quiet = { since: new Date(START).toISOString(), items: 1 };
  assert.deepEqual(dog.read(SESSION, "turn-1"), quiet, "the note's admission did not end the stretch");
  time.advance(10 * MINUTE);
  assert.equal(notes.length, 1, "no second note at 20 minutes");
  assert.deepEqual(dog.read(SESSION, "turn-1"), quiet, "the page still shows the stretch at 20 minutes");
  assert.deepEqual(shown, [quiet], "the page was told once, as the stretch went quiet");
  dog.activity(SESSION);
  assert.equal(dog.read(SESSION, "turn-1"), null, "the AI's event ends the stretch");
  assert.deepEqual(shown, [quiet, null], "and the page is told it ended");
});

// A task's own activity (Claude's progress frames for it) starts a new stretch, and the task is quiet since that activity,
// never since its start; a task seen working is never said to have "no output yet", though its progress carried no line.
test("fifteen minutes of a task's activity then ten quiet ones: quiet for 10 min, and not \"no output yet\"", () => {
  const { dog, notes, time, watch } = watchdog();
  watch();
  time.advance(15 * MINUTE, () => dog.taskActivity(SESSION, "b3x9"));
  assert.deepEqual(notes, [], "a task that works is not woken");
  time.advance(10 * MINUTE);
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /has waited 10 min on its background tasks/u);
  assert.match(notes[0].message, /`b3x9` \(Follow the test machine check\): quiet for 10 min,/u);
  assert.doesNotMatch(notes[0].message, /no output yet/u);
  assert.deepEqual(dog.read(SESSION, "turn-1"), { since: new Date(START + 15 * MINUTE).toISOString(), items: 1 });
  // Another task's activity, one the turn does not wait on, is not this wait's.
  dog.taskActivity(SESSION, "other");
  assert.deepEqual(dog.read(SESSION, "turn-1"), { since: new Date(START + 15 * MINUTE).toISOString(), items: 1 });
});

// While the AI answers the note the turn works, not waits: a message admitted into it, or a task's progress, ends the
// wait without a timer, and the next watch (the turn back in its background wait) starts the stretch fresh. Nothing may
// say the turn waited 10 minutes for a stretch it spent working.
for (const [name, event] of [
  ["a message admitted", (dog) => dog.activity(SESSION, { admitted: true })],
  ["a task's progress", (dog) => dog.taskActivity(SESSION, "b3x9")]
]) {
  test(`${name} while the AI answers the note ends the wait: no second note without the turn waiting again`, async () => {
    const { dog, notes, time, watch } = watchdog();
    watch();
    time.advance(10 * MINUTE);
    assert.equal(notes.length, 1);
    await new Promise(setImmediate);
    dog.away(SESSION);
    event(dog);
    assert.equal(dog.read(SESSION, "turn-1"), null, "the page's quiet stretch ends");
    assert.equal(time.pending(), 0, "no timer runs while the turn works");
    time.advance(10 * MINUTE);
    assert.equal(notes.length, 1, "no note for a stretch the turn spent working");
    // Back in its background wait, the turn starts a fresh stretch.
    watch();
    time.advance(9 * MINUTE);
    assert.equal(notes.length, 1);
    time.advance(MINUTE);
    assert.equal(notes.length, 2);
    assert.match(notes[1].message, /has waited 10 min on its background tasks/u);
  });
}
