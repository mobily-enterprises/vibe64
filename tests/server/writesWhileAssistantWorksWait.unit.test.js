import assert from "node:assert/strict";
import test from "node:test";
import { createWritesWhileAssistantWorks } from "../../packages/vibe64-terminals/src/server/writesWhileAssistantWorks.js";

// A Save or Update holding a session's agent-write lock waits for the Stops and steers running without the lock, but
// never for more than 30 s: a lock-free operation that never settles must not keep the lock forever.

const settled = () => new Promise(resolve => setImmediate(resolve));

test("a write lets the session's lock go 30 s after it ends when lock-free work never settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = createWritesWhileAssistantWorks();
  let released = false;
  const held = writes.hold("session-1", async () => {
    assert.equal(writes.holds("session-1"), true);
    writes.withoutLock("session-1", () => new Promise(() => {}));
    return "saved";
  }).then(value => { released = true; return value; });
  await settled();
  assert.equal(writes.holds("session-1"), false, "the write no longer holds the lock once it ended");
  t.mock.timers.tick(29_999);
  await settled();
  assert.equal(released, false, "the lock is kept while the lock-free work may still settle");
  t.mock.timers.tick(1);
  assert.equal(await held, "saved");
});

test("a write lets the lock go as soon as the lock-free work it waits for settles, whether it succeeds or fails", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = createWritesWhileAssistantWorks();
  const stop = Promise.withResolvers();
  const steer = Promise.withResolvers();
  const held = writes.hold("session-1", async () => {
    writes.withoutLock("session-1", () => stop.promise).catch(() => {});
    writes.withoutLock("session-1", () => steer.promise);
    return "saved";
  });
  let released = false;
  held.then(() => { released = true; });
  await settled();
  assert.equal(released, false);
  stop.reject(new Error("stop failed"));
  await settled();
  assert.equal(released, false, "the other lock-free work is still running");
  steer.resolve();
  assert.equal(await held, "saved", "released with no timer ticked");
});

test("lock-free work starts only while a write holds the lock, and a write's start wakes a Stop waiting for it", async () => {
  const writes = createWritesWhileAssistantWorks();
  assert.equal(writes.withoutLock("session-1", async () => "never started"), null);
  assert.equal(writes.started("session-1"), 0);
  const waiting = writes.nextHold("session-1", new AbortController().signal);
  const abort = new AbortController();
  const aborted = writes.nextHold("session-1", abort.signal);
  abort.abort();
  let woke = false;
  waiting.then(() => { woke = true; });
  await settled();
  assert.equal(woke, false);
  const result = await writes.hold("session-1", async () => {
    await settled();
    assert.equal(woke, true, "the write taking the lock woke the waiting Stop");
    return writes.withoutLock("session-1", async () => "ran");
  });
  assert.equal(result, "ran");
  assert.equal(writes.started("session-1"), 1);
  assert.equal(writes.started("session-2"), 0);
  void aborted;
});
