import assert from "node:assert/strict";
import { test } from "node:test";
import { GOAL_RECOVERY_RETRY_DELAYS_MS } from "../../packages/vibe64-terminals/src/server/serviceGoalRecovery.js";
import { LIMIT_RESET_MARGIN_MS, createServiceGoalLimitReset } from "../../packages/vibe64-terminals/src/server/serviceGoalLimitReset.js";

// A Main chat goal waiting at its AI account's usage limit, on a fake clock: the goal service answers each continuation
// in turn from `answers` ("ok" continues it, "fails" is refused), and the native goal keeps reading usage-limited at
// the same reset, as when each continuation meets the limit again.

function limitedGoal(t, answers) {
  const startedAt = Date.UTC(2026, 11, 23, 9, 0, 0);
  // The timers and the wall clock are mocked apart, as they are apart in Node: a timer can fire with the wall clock a
  // little before its due time (advance's firesEarlyMs).
  let now = startedAt;
  let earlyMs = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Date, "now", () => now - earlyMs);
  const resetsAt = Math.floor(startedAt / 1000) + 600;
  const goal = { status: "usageLimited", objective: "All checks pass", resetsAt };
  let intent = { version: 1, id: "intent-1", active: true, actor: { username: "owner" }, native: { threadId: "thread-1", objective: goal.objective } };
  const session = { sessionId: "s-1", status: "active", metadata: {} };
  const continuations = [];
  const failures = [];
  const work = [];
  const limitReset = createServiceGoalLimitReset({
    state: { lifecycle: { closing: false }, assistantRuntime: { authorizeProjectMessage: async actor => actor },
      trackShutdownWork: promise => work.push(promise) },
    logger: { info() {}, error() {}, warn: record => { if (record?.event === "vibe64.agent_goal.limit_reset_continue_failed") failures.push(record); } },
    project: { runInProjectContext: async (_slug, operation) => operation() },
    sessionAccess: { projectRuntimeContext: () => ({ projectSlug: "shop" }) },
    assistantContext: { assistantSessionOptions: async () => ({ session }) },
    sessionAgent: {
      readGoal: async () => ({ status: "available", threadId: "thread-1", goal }),
      sessionState: async () => ({ turn: { active: false } }),
      readPlanUsage: async () => null
    },
    publishAgentSessionChanged: async () => {},
    retryDelaysMs: GOAL_RECOVERY_RETRY_DELAYS_MS,
    readGoalIntent: () => intent,
    async changeGoalIntent(_sessionId, _context, change) { intent = change(intent) ?? intent; },
    readCanonicalAgentGoal: async () => ({ goal: { ...goal, id: "goal-1" }, target: { segmentId: "segment-1" } }),
    async writeAgentGoal() {
      const answer = answers[continuations.length];
      continuations.push(Date.now() - startedAt);
      return answer === "ok" ? { ok: true } : { ok: false, code: "vibe64_test_busy", error: "The AI is still busy." };
    }
  });
  return {
    continuations,
    failures,
    limitReset,
    resetAtMs: resetsAt * 1000,
    error: () => intent.error,
    continuesAt: () => limitReset.continuesAt("s-1", session),
    startedAt,
    /**
     * Moves the clock on, then waits for the continuation it fired, if any, to settle; with firesEarlyMs the wall clock
     * reads that much less meanwhile.
     */
    async advance(ms, { firesEarlyMs = 0 } = {}) {
      const before = work.length;
      now += ms;
      earlyMs = firesEarlyMs;
      try {
        t.mock.timers.tick(ms);
        await Promise.all(work.slice(before));
      } finally {
        earlyMs = 0;
      }
    }
  };
}

test("a goal continued at its usage limit's reset that fails, or meets the limit again, is tried again after each retry delay, then waits for the person's Continue", async t => {
  const h = limitedGoal(t, ["ok", "fails", "fails", "fails"]);
  const [firstDelay, secondDelay, lastDelay] = GOAL_RECOVERY_RETRY_DELAYS_MS;
  const firstAt = h.resetAtMs + LIMIT_RESET_MARGIN_MS;
  assert.equal(await h.limitReset.continueWhenLimitResets("s-1"), firstAt, "it continues a minute after the reset");
  await h.advance(firstAt - h.startedAt);
  assert.deepEqual(h.continuations, [firstAt - h.startedAt], "it continues once at that time");

  // That continuation met the same limit again: its turn's end schedules the first retry.
  const retryAt = firstAt + firstDelay;
  assert.equal(await h.limitReset.continueWhenLimitResets("s-1"), retryAt);
  await h.advance(firstDelay);
  assert.equal(h.continuations.length, 2);
  assert.match(h.error(), /^Goal continuation after the usage limit reset failed: The AI is still busy\. Vibe64 tries again shortly\.$/u);
  assert.equal(h.continuesAt(), retryAt + secondDelay, "the next waits the second retry delay");

  await h.advance(secondDelay);
  assert.equal(h.continuations.length, 3);
  assert.match(h.error(), /Vibe64 tries again shortly\.$/u, "a later try still follows");
  assert.equal(h.continuesAt(), retryAt + secondDelay + lastDelay, "the next waits the last retry delay");

  await h.advance(lastDelay);
  assert.deepEqual(h.continuations, [0, firstDelay, firstDelay + secondDelay, firstDelay + secondDelay + lastDelay]
    .map(offset => firstAt - h.startedAt + offset), "one continuation at the reset and one after each retry delay");
  assert.equal(h.failures.length, 3, "each failed continuation is logged");
  assert.equal(h.continuesAt(), null, "after the last retry the goal waits for the person");
  assert.doesNotMatch(h.error(), /tries again/u, "no try follows the last");
  assert.match(h.error(), /^Goal continuation after the usage limit reset failed: The AI is still busy\. Choose Continue to try again\.$/u);

  await h.advance(24 * 60 * 60_000);
  assert.equal(h.continuations.length, 4, "nothing continues it by itself any more");
  assert.equal(await h.limitReset.continueWhenLimitResets("s-1"), null, "the same reset schedules nothing again");
});

// 23 Dec 2026 review: whether a continuation was already made at this reset was read from the wall clock at the timer
// (made at or after the time it was due), and Node's timers may fire with the wall clock a millisecond before it, as
// after a clock step back. That continuation then counted as never made: the goal was continued again at once, without
// the retry delay, and every later attempt's count was one off.
test("a continuation whose timer fires a millisecond early still counts as made at that reset, so the next waits the retry delay", async t => {
  const h = limitedGoal(t, ["ok", "fails", "fails", "fails"]);
  const [firstDelay, secondDelay] = GOAL_RECOVERY_RETRY_DELAYS_MS;
  const firstAt = h.resetAtMs + LIMIT_RESET_MARGIN_MS;
  assert.equal(await h.limitReset.continueWhenLimitResets("s-1"), firstAt);
  await h.advance(firstAt - h.startedAt, { firesEarlyMs: 1 });
  assert.equal(h.continuations.length, 1, "it continues once at the reset");

  // That continuation met the same limit again: its turn's end waits the first retry delay from when it continued.
  const retryAt = firstAt - 1 + firstDelay;
  assert.equal(await h.limitReset.continueWhenLimitResets("s-1"), retryAt, "the first retry waits its delay");
  await h.advance(0);
  assert.equal(h.continuations.length, 1, "nothing continues it again at once");
  await h.advance(firstDelay - 1, { firesEarlyMs: 1 });
  assert.equal(h.continuations.length, 2, "the first retry");
  assert.match(h.error(), /Vibe64 tries again shortly\.$/u);
  assert.equal(h.continuesAt(), retryAt - 1 + secondDelay, "the next waits the second retry delay");
});
