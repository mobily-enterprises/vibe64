import assert from "node:assert/strict";
import test from "node:test";
import { createSessionCommandRuns } from "../../packages/vibe64-terminals/src/server/sessionCommandRuns.js";

// The commands a session's AI runs are cancelled by their caller's signal or by the session closing, and only those.

test("closing a session aborts every command it runs and no other session's", () => {
  const runs = createSessionCommandRuns();
  const first = runs.track("session-1");
  const second = runs.track("session-1");
  const other = runs.track("session-2");
  runs.cancelSession("session-1");
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  // Ending a cancelled run, or cancelling the session again, changes nothing.
  first.end();
  runs.cancelSession("session-1");
  assert.equal(other.signal.aborted, false);
  runs.cancelSession("session-2");
  assert.equal(other.signal.aborted, true);
});

test("a command that ended is no longer aborted by its session's close", () => {
  const runs = createSessionCommandRuns();
  const ended = runs.track("session-1");
  const running = runs.track("session-1");
  ended.end();
  runs.cancelSession("session-1");
  assert.equal(ended.signal.aborted, false);
  assert.equal(running.signal.aborted, true);
});

test("the caller's abort reaches a running command with its reason, and stops reaching it once it ended", () => {
  const runs = createSessionCommandRuns();
  const caller = new AbortController();
  const running = runs.track("session-1", caller.signal);
  const reason = new Error("caller gave up");
  caller.abort(reason);
  assert.equal(running.signal.aborted, true);
  assert.equal(running.signal.reason, reason);

  const second = new AbortController();
  const finished = runs.track("session-1", second.signal);
  finished.end();
  second.abort(new Error("too late"));
  assert.equal(finished.signal.aborted, false);
});

test("a command tracked with a signal already aborted starts aborted", () => {
  const runs = createSessionCommandRuns();
  const caller = new AbortController();
  caller.abort(new Error("already"));
  assert.equal(runs.track("session-1", caller.signal).signal.aborted, true);
});
