import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMIT_RESET_MARGIN_MS } from "../../packages/vibe64-terminals/src/server/serviceGoalLimitReset.js";
import { goalHarness } from "./claudeGoalTestHelpers.js";

// Each test starts the real terminals service and synthetic Claude processes. Measured on a 2-CPU test machine on 24 Dec 2026:
// 0.9 to 4.7 s each, and up to 9.1 s when other checks shared the machine, so a test that hangs fails at 20 s, not 60 or 90.
const GOAL_TEST_MS = 20_000;

// A Main chat Claude goal whose turn ended at its AI account's usage limit
// continues by itself, once, once the limit has reset, in the same server and
// across restarts, unless the person paused it; out of credit it waits for them.

/**
 * Claude's own message when the AI account reaches its usage limit, which
 * resets this long from when Claude meets it (negative: already reset).
 * @param {number} resetsInMs
 */
const usageLimit = resetsInMs => ({ error: "rate_limit", apiError: "usage_limit_reached", resetsInMs,
  text: "You've hit your session limit" });
// Claude's own message when the AI account is out of credit.
const OUT_OF_CREDIT = Object.freeze({ error: "billing_error", text: "Credit balance is too low" });
// The goal continues about this long after the test's goal command meets the limit.
const CONTINUES_IN_MS = 3_000;

/**
 * Holds the limit-reset timer's work, the next work the server runs through the project's context, until the test
 * releases it, and gives when it began and what it returned. The test's limit resets CONTINUES_IN_MS after Claude meets
 * it, where an AI account's limit resets hours later, so on a busy host the timer can fire before the server has
 * handled the end of the turn that met the limit (the continuation then leaves the goal to that turn, whose end
 * schedules it again at the retry spacing); held, it runs after what a real limit's hours would put first.
 * @param {Awaited<ReturnType<typeof goalHarness>>} h
 */
function holdLimitResetWork(h) {
  const began = Promise.withResolvers();
  const released = Promise.withResolvers();
  const result = Promise.withResolvers();
  result.promise.catch(() => {});
  const runInProjectContext = h.project.runInProjectContext;
  h.project.runInProjectContext = async (projectSlug, operation) => {
    h.project.runInProjectContext = runInProjectContext;
    began.resolve();
    await released.promise;
    const work = runInProjectContext(projectSlug, operation);
    work.then(result.resolve, result.reject);
    return work;
  };
  return { began: began.promise, release: () => released.resolve(), result: result.promise };
}

test("a Claude goal whose turn ended at its AI account's usage limit continues by itself, once, once the limit has reset", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    const continuation = holdLimitResetWork(h);
    try {
      await h.startRunningGoal("Until the usage limit: every check succeeds",
        { limit: usageLimit(CONTINUES_IN_MS - LIMIT_RESET_MARGIN_MS) });
      const commandsBefore = await h.goalCommands();
      assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.status, "usageLimited");
      // The limit has reset (the server's timer for it fired), and nothing was sent into it.
      await continuation.began;
      assert.equal(await h.goalCommands(), commandsBefore, "nothing is sent into the limit");
      continuation.release();
      assert.deepEqual(await continuation.result, { sessionId: "test", resumed: true });
      await h.waitFor(async () => await h.goalCommands() === commandsBefore + 1, "the goal continues once the limit has reset");
      await h.waitFor(() => h.turnActive(), "Claude works on the goal again");
      const read = await h.service.readCanonicalAgentGoal("test", h.options);
      assert.equal(read.goal.status, "active");
      assert.equal(read.goal.resumesAt, undefined);
      assert.equal(read.error, undefined);
      assert.equal((await h.intent()).active, true, "a restart would continue it too");
      // jskit-test: fixed-wait - the window in which the goal, continued once after its limit reset, must not be sent again: the continuation's follow-ups, fire()'s work in serviceGoalLimitReset.js and the continueWhenLimitResets that serviceGoals.js runs once the goal command is accepted, go to state.trackShutdownWork and end with no event (only a failure is logged), so only an event for their end would let a test wait for them
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.equal(await h.goalCommands(), commandsBefore + 1, "it is never sent twice");
    } finally {
      continuation.release();
    }
  });
});

test("a goal waiting at its usage limit that the person pauses stays paused when the limit resets", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    // The person pauses the goal before its limit resets, as during a real limit's hours.
    const continuation = holdLimitResetWork(h);
    try {
      await h.startRunningGoal("Until the usage limit: every check succeeds", { limit: usageLimit(CONTINUES_IN_MS - LIMIT_RESET_MARGIN_MS) });
      const waiting = await h.service.readCanonicalAgentGoal("test", h.options);
      assert.equal(waiting.goal.status, "usageLimited");
      const paused = await h.service.updateCanonicalAgentGoal("test", { ...h.options, action: "pause",
        expectedSegmentId: waiting.target.segmentId, expectedGoalId: waiting.goal.id });
      assert.equal(paused.status, "paused", JSON.stringify(paused));
      const commandsBefore = await h.goalCommands();
      // The limit resets: its continuation leaves the paused goal as it is.
      continuation.release();
      assert.deepEqual(await continuation.result, { sessionId: "test", skipped: true });
      assert.equal(await h.goalCommands(), commandsBefore, "a paused goal is not continued");
      const read = await h.service.readCanonicalAgentGoal("test", h.options);
      assert.equal(read.goal.status, "paused");
      assert.equal(read.goal.resumesAt, undefined);
    } finally {
      continuation.release();
    }
  });
});

// The owner, 1 Dec 2026: "if I STOP a pass, it should only be started if I PRESS a button." Stop pauses a goal that
// waits at its usage limit as Pause goal does: neither the reset nor the person's next message continues it.
test("a goal waiting at its usage limit that the person stops is paused, held for their Continue, and the reset leaves it alone", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    const continuation = holdLimitResetWork(h);
    try {
      await h.startRunningGoal("Until the usage limit: every check succeeds", { limit: usageLimit(CONTINUES_IN_MS - LIMIT_RESET_MARGIN_MS) });
      assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.status, "usageLimited");
      await h.service.interruptAgentTurn("test", {}, h.options);
      const stopped = await h.service.readCanonicalAgentGoal("test", h.options);
      assert.equal(stopped.goal.status, "paused", JSON.stringify(stopped));
      assert.deepEqual([(await h.intent()).active, (await h.intent()).heldByPerson], [false, true]);
      const commandsBefore = await h.goalCommands();
      continuation.release();
      assert.deepEqual(await continuation.result, { sessionId: "test", skipped: true });
      assert.equal(await h.goalCommands(), commandsBefore, "the stopped goal is not continued at the reset");
    } finally {
      continuation.release();
    }
  });
});

test("a goal waiting at its usage limit across restarts continues once the limit has reset, and out of credit waits for the person", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    const limited = await h.startRunningGoal("Until the usage limit: every check succeeds", { limit: usageLimit(60 * 60_000) });
    const commandsBefore = await h.goalCommands();
    const resumesAt = limited.goal.resetsAt + LIMIT_RESET_MARGIN_MS / 1000;
    // The goal says when it continues: shortly after the limit resets.
    const scheduled = await h.waitFor(async () => {
      const read = await h.service.readCanonicalAgentGoal("test", h.options);
      return read.goal?.resumesAt ? read : null;
    }, "the waiting goal says when it continues");
    assert.equal(scheduled.goal.status, "usageLimited");
    assert.equal(scheduled.goal.resumesAt, resumesAt);
    // The limit resets in an hour: a restart sends nothing now, and says when the goal continues.
    await h.restart();
    const waiting = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(waiting.results.at(-1).waiting, true, JSON.stringify(waiting));
    assert.equal(waiting.results.at(-1).resumesAt, resumesAt, JSON.stringify(waiting));
    assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.resumesAt, resumesAt);
    assert.equal(await h.goalCommands(), commandsBefore, "a restart sends nothing into the limit");
    // Out of credit, the goal waits for the person, after a restart too.
    await h.restart();
    await h.appendLimit(OUT_OF_CREDIT);
    const credit = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(credit.results.at(-1).waiting, true, JSON.stringify(credit));
    assert.equal(credit.results.at(-1).resumesAt, undefined, JSON.stringify(credit));
    const creditRead = await h.service.readCanonicalAgentGoal("test", h.options);
    assert.equal(creditRead.goal.outOfCredit, true);
    assert.equal(creditRead.goal.resumesAt, undefined);
    // The limit reset while the server was stopped: the next server continues the goal at once, once.
    await h.restart();
    await h.appendLimit(usageLimit(-2 * LIMIT_RESET_MARGIN_MS));
    await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    await h.waitFor(async () => await h.goalCommands() === commandsBefore + 1,
      async () => `the goal continues: ${JSON.stringify({ intent: await h.intent(), warnings: h.warnings })}`);
    await h.waitFor(() => h.turnActive(), "Claude works on the goal again");
    assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.status, "active");
    // jskit-test: fixed-wait - the window in which the goal, continued once by the next server, must not be sent again: the recovery pass has returned, but it left the continuation to the limit-reset timer, whose work (fire() in serviceGoalLimitReset.js) and the continueWhenLimitResets after its accepted command go to state.trackShutdownWork and end with no event (only a failure is logged), so only an event for their end would let a test wait for them
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await h.goalCommands(), commandsBefore + 1, "it is never sent twice");
  });
});
