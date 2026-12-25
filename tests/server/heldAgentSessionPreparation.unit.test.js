// The page prepares a session's assistant with POST .../agent-session, which answers "preparing" after two seconds
// while the preparation goes on, and the page repeats it every few seconds until it answers with the assistant. On
// 25 Dec 2026, under load, preparations of assistants already prepared took 2 to 3 seconds: each answered "preparing",
// ended a moment later, and each repeat, a few seconds after, found it ended and started a new one, also answered
// "preparing", 50 in 45 minutes, while the page showed "Loading assistant…". A preparation that ends after its
// "preparing" answer is now handed to the next repeat of the same session and person, once.
import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { HELD_ANSWER_MS } from "@local/vibe64-core/server/heldWork";
import { createHeldAgentSessionPreparation } from "../../packages/vibe64-terminals/src/server/heldAgentSessionPreparation.js";

// A little longer than the request's real hold, as the live preparations were.
const SLOW_PREPARATION_MS = HELD_ANSWER_MS + 500;

const asPerson = username => ({ vibe64User: { username } });

/**
 * A stand-in for `ensureAgentSession` whose first preparation of each `slow` session and person ("s1/ana") takes
 * `firstMs` (as one under load did) and whose other ones answer at once, as an assistant already prepared does. Each
 * result names its run. `ended(key)` resolves when that key's first preparation has ended.
 */
function preparations({ slow, firstMs = SLOW_PREPARATION_MS, fails = null }) {
  const runs = new Map();
  const endings = new Map();
  const ended = key => {
    if (!endings.has(key)) endings.set(key, Promise.withResolvers());
    return endings.get(key).promise;
  };
  async function ensureAgentSession(sessionId, options) {
    const key = `${sessionId}/${options.vibe64User.username}`;
    const run = (runs.get(key) || 0) + 1;
    runs.set(key, run);
    if (run === 1 && key === slow) {
      ended(key);
      await new Promise(resolve => setTimeout(resolve, firstMs));
      endings.get(key).resolve();
      if (fails) throw fails;
    }
    return { ok: true, sessionId, username: options.vibe64User.username, run };
  }
  return { ensureAgentSession, ended, runsOf: key => runs.get(key) || 0 };
}

test("a preparation that ends after its preparing answer is the page's next repeat's answer, for its session and person only",
  async () => {
    const fake = preparations({ slow: "s1/ana" });
    const prepare = createHeldAgentSessionPreparation({
      ensureAgentSession: fake.ensureAgentSession,
      putFirst: () => {},
      logger: silentLogger
    });

    const first = await prepare("s1", asPerson("ana"));
    assert.deepEqual(first, { ok: true, preparing: true, sessionId: "s1", waitingFor: "preparing" });
    // The page waits between its repeats; the preparation ends meanwhile.
    await fake.ended("s1/ana");
    await new Promise(resolve => setImmediate(resolve));

    // Another person on the same session, and the same person on another session, prepare their own.
    assert.deepEqual(await prepare("s1", asPerson("bea")), { ok: true, sessionId: "s1", username: "bea", run: 1 });
    assert.equal(fake.runsOf("s1/bea"), 1);
    assert.deepEqual(await prepare("s3", asPerson("ana")), { ok: true, sessionId: "s3", username: "ana", run: 1 });

    const repeat = await prepare("s1", asPerson("ana"));
    assert.deepEqual(repeat, { ok: true, sessionId: "s1", username: "ana", run: 1 },
      "the repeat answers with the preparation that ended, not preparing again");
    assert.equal(fake.runsOf("s1/ana"), 1, "ensureAgentSession ran once");

    // Handed over once: the repeat after it prepares again, which a prepared assistant answers at once.
    assert.deepEqual(await prepare("s1", asPerson("ana")), { ok: true, sessionId: "s1", username: "ana", run: 2 });
    assert.equal(fake.runsOf("s1/ana"), 2);
  });

test("a preparation that fails after its preparing answer gives its error to the next repeat once, then prepares again",
  async () => {
    const fake = preparations({
      slow: "s2/ana",
      fails: Object.assign(new Error("Claude could not start."), { code: "vibe64_test_start_failed" })
    });
    const prepare = createHeldAgentSessionPreparation({
      ensureAgentSession: fake.ensureAgentSession,
      putFirst: () => {},
      logger: silentLogger
    });
    assert.equal((await prepare("s2", asPerson("ana"))).preparing, true);
    await fake.ended("s2/ana");
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(prepare("s2", asPerson("ana")), { code: "vibe64_test_start_failed" });
    assert.equal(fake.runsOf("s2/ana"), 1);
    assert.deepEqual(await prepare("s2", asPerson("ana")), { ok: true, sessionId: "s2", username: "ana", run: 2 });
  });
