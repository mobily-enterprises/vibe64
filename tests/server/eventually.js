import assert from "node:assert/strict";

/**
 * Waits for a condition that a test cannot await as an event or a promise: reads `check` (sync or async) again every
 * `intervalMs` until it answers truthy, and returns that answer; fails with `message` once `timeoutMs` has passed
 * without one. The interval is a poll's, so the test takes as long as the condition does, never a guessed time.
 */
async function eventually(check, message, { timeoutMs = 10_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await check();
    if (answer) return answer;
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export { eventually };
