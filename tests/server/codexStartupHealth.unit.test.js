import assert from "node:assert/strict";
import test from "node:test";

import {
  codexAppServerTaskFinishedAfterRun,
  createCodexStartupHealth,
  errorMessage
} from "../../packages/vibe64-terminals/src/server/codexStartupHealth.js";

const SESSION_ID = "session-1";

// A session's background tasks as the session store keeps them (writeBackgroundTaskEvent): a write its shouldWrite
// declines leaves the task as it was and returns it.
function sessionRuntime() {
  const tasks = new Map();
  const writes = [];
  const runtime = {
    store: {
      async writeBackgroundTaskEvent(_sessionId, taskId, { patch = {}, shouldWrite = () => true } = {}) {
        const previous = tasks.get(taskId) || { id: taskId };
        if (!shouldWrite({ previous })) return previous;
        const record = { ...previous, ...patch, id: taskId };
        tasks.set(taskId, record);
        writes.push(record);
        return record;
      }
    },
    getSession: async () => ({ backgroundTasks: [...tasks.values()] })
  };
  return { runtime, writes, task: () => tasks.get("codex_app_server") };
}

function startupHealth() {
  const published = [];
  const health = createCodexStartupHealth(async (sessionId, event) => published.push([sessionId, event.reason]));
  return { health, published };
}

// Review, part 072: a blocked session clone with no error text showed "Codex could not be prepared.", which reads like a
// retryable preparation failure, and a result object with neither error nor message was written as "[object Object]".
test("a blocked session clone without error text says Codex cannot start for it, never a preparation failure", async () => {
  const { runtime, task } = sessionRuntime();
  const { health, published } = startupHealth();
  await health.blocked(runtime, SESSION_ID, {});
  assert.deepEqual(
    [task().status, task().message, task().error, task().retryable],
    ["ready", "Codex cannot start for this session clone.", "Codex cannot start for this session clone.", false]
  );
  assert.deepEqual(published, [[SESSION_ID, "codex-app-server-blocked"]]);
  await health.blocked(runtime, SESSION_ID, { error: "The session's source is gone." });
  assert.deepEqual([task().message, task().error], ["The session's source is gone.", "The session's source is gone."]);
  // A failure without text keeps its own fallback; text is read from a string, an error's message or a result's error.
  await health.failure(runtime, SESSION_ID, {});
  assert.deepEqual([task().status, task().error, task().retryable], ["failed", "Codex could not be prepared.", true]);
  assert.equal(errorMessage({}), "Codex could not be prepared.");
  assert.equal(errorMessage({ ok: false }, "Fallback."), "Fallback.");
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage(" plain text "), "plain text");
  assert.equal(errorMessage({ error: "From the result." }), "From the result.");
});

// The Terminals subsystem's attempt guard: a result of an older attempt never overwrites a newer running attempt.
test("a failure or ready of an older attempt leaves the newer running attempt; the newer one's own result is written", async () => {
  const { runtime, task } = sessionRuntime();
  const { health, published } = startupHealth();
  const first = await health.running(runtime, SESSION_ID, { terminalSessionId: "terminal-a" });
  const second = await health.running(runtime, SESSION_ID, { terminalSessionId: "terminal-b" });
  assert.notEqual(first.healthAttempt.id, second.healthAttempt.id);
  assert.deepEqual([task().status, task().healthAttemptId, task().healthAttemptStartedAt],
    ["running", second.healthAttempt.id, second.healthAttempt.startedAt]);
  await health.failure(runtime, SESSION_ID, { error: "The first attempt failed." }, { healthAttempt: first.healthAttempt });
  await health.ready(runtime, SESSION_ID, "terminal-a", { healthAttempt: first.healthAttempt });
  assert.deepEqual([task().status, task().healthAttemptId, task().terminalSessionId, task().error],
    ["running", second.healthAttempt.id, "terminal-b", ""]);
  assert.deepEqual(published.map(([, reason]) => reason).slice(-2), ["codex-app-server-running", "codex-app-server-running"]);
  await health.failure(runtime, SESSION_ID, { error: "The second attempt failed.", retryable: true },
    { healthAttempt: second.healthAttempt, terminalSessionId: "terminal-b" });
  assert.deepEqual([task().status, task().error, task().retryable], ["failed", "The second attempt failed.", true]);
  // A finished attempt takes no second result.
  await health.ready(runtime, SESSION_ID, "terminal-b", { healthAttempt: second.healthAttempt });
  assert.equal(task().status, "failed");
  assert.equal(published.at(-1)[1], "codex-app-server-failed");
});

test("a ready without an attempt writes nothing when the task already says Codex is ready for that terminal", async () => {
  const { runtime, writes, task } = sessionRuntime();
  const { health } = startupHealth();
  await health.ready(runtime, SESSION_ID, "terminal-a");
  await health.ready(runtime, SESSION_ID, "terminal-a");
  assert.equal(writes.length, 1);
  await health.ready(runtime, SESSION_ID, "terminal-b");
  assert.deepEqual([writes.length, task().terminalSessionId, task().message], [2, "terminal-b", "Codex is ready."]);
});

test("the app-server task finished after a run only when it is ready or failed and updated after the run", () => {
  const run = { updatedAt: "2026-12-23T10:00:00.000Z" };
  const session = (status, updatedAt, id = "codex_app_server") => ({ backgroundTasks: [{ id, status, updatedAt }] });
  const after = "2026-12-23T10:00:01.000Z";
  assert.equal(codexAppServerTaskFinishedAfterRun(session("ready", after), run), true);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("failed", after), run), true);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("running", after), run), false);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("ready", run.updatedAt), run), false);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("ready", "2026-12-23T09:59:59.000Z"), run), false);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("ready", after, "another_task"), run), false);
  assert.equal(codexAppServerTaskFinishedAfterRun(session("ready", after), {}), false);
  assert.equal(codexAppServerTaskFinishedAfterRun({}, run), false);
  // A run's start time stands in when it has no update time.
  assert.equal(codexAppServerTaskFinishedAfterRun(session("failed", after), { startedAt: run.updatedAt }), true);
});
