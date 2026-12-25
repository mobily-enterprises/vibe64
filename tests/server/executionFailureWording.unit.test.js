import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64ErrorResponse } from "../../packages/vibe64-core/src/server/serverResponses.js";
import { runWhileGrowing } from "../../packages/vibe64-execution/src/server/archiveProgress.js";
import { createVibe64ConversationExecution } from "../../packages/vibe64-execution/src/server/conversationExecution.js";
import { closeTerminalSessionsForNamespace } from "../../packages/vibe64-execution/src/server/engines/terminalSessionClosing.js";
import { forgetTerminalSession, startedSessionsForNamespace } from "../../packages/vibe64-execution/src/server/engines/terminalSessionRegistry.js";

// What a person reads when the execution engine gives up: an archive that stopped growing, an assistant process that
// never opened its stream, and terminals that would not close.

test("an archive that stopped growing is refused in the person's words, with nothing removed and the path only in the cause, for the logs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-archive-stall-wording-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const watch = path.join(root, "out.tar.gz");
  let now = 0;
  let tick;
  const timers = {
    now: () => now,
    setInterval: (run) => { tick = run; return 1; },
    clearInterval: () => {}
  };
  const running = runWhileGrowing((signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false }))), { watch, timers });
  now = 300_000;
  await tick();
  await assert.rejects(running, (error) => {
    assert.equal(error.code, "vibe64_archive_stalled");
    assert.equal(error.message, "Packing the archive stopped growing for 5 minutes, so it was cancelled and nothing was removed. "
      + "Try again, or ask the workspace owner to check the disk.");
    assert.ok(!error.message.includes(root), "no internal path in what a person reads");
    // A response carries the details (vibe64ErrorResponse), so the path stays out of them; the logs keep the cause.
    assert.equal(error.details, undefined);
    assert.ok(!JSON.stringify(vibe64ErrorResponse(error)).includes(root), "no internal path in the response");
    assert.ok(error.cause instanceof Error);
    assert.ok(error.cause.message.startsWith(`${watch}: `), error.cause.message);
    return true;
  });
});

test("an assistant process that never opens its stream is refused as not ready, with its last output, and the socket's error as the cause", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stream-wording-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = createVibe64ConversationExecution({
    credentialHome: { home: root },
    commandRunner: async (request) => {
      await writeFile(request.logPath, "TypeError: cannot bind the stream\n");
      return { ok: true, pid: process.pid, execution: { id: "never-ready" } };
    },
    inspectExecution: async () => ({ ok: true, running: true }),
    stopExecution: async () => ({ scopeEmpty: true })
  });
  t.after(() => host.stop("never-ready"));
  // Thirty real seconds are never waited: every look at the clock is thirty-one seconds after the one before.
  const base = Date.now();
  let looks = 0;
  t.mock.method(Date, "now", () => base + (looks += 1) * 31_000);
  await assert.rejects(host.start({ command: process.execPath, cwd: root, env: { PATH: process.env.PATH }, stream: true }), (error) => {
    assert.equal(error.message, "The assistant process started but did not become ready within 30 seconds. Its last output: TypeError: cannot bind the stream");
    assert.equal(error.code, "vibe64_native_stream_not_ready");
    assert.ok(["ENOENT", "ECONNREFUSED"].includes(error.cause?.code), "the socket's own error is kept as the cause");
    assert.ok(!error.message.includes("stream.sock"), "no socket path in what a person reads");
    return true;
  });
});

test("closing several terminals at once says which ones failed and why, under the code a single close gives", async (t) => {
  const namespace = `quality-close-${process.pid}-${Date.now()}`;
  const sessions = startedSessionsForNamespace(namespace);
  t.after(() => {
    for (const id of [...sessions.keys()]) forgetTerminalSession(sessions, namespace, id);
  });
  // A session whose close is already under way and fails, as a close that could not stop its process does.
  const failing = (id, code, message) => {
    const error = Object.assign(new Error(message), { code });
    sessions.set(id, { id, closePromise: { then: (_resolve, reject) => reject(error) } });
  };
  failing("one", "terminal_exit_unverified", "the process did not exit");
  failing("two", "terminal_cleanup_failed", "the stop hook failed");
  await assert.rejects(closeTerminalSessionsForNamespace(namespace), (error) => {
    assert.equal(error.code, "terminal_cleanup_failed", "failures that differ are a cleanup failure");
    assert.equal(error.message, `Failed to close 2 of 2 terminal sessions: Failed to close terminal session "one" in namespace "${namespace}": the process did not exit; `
      + `Failed to close terminal session "two" in namespace "${namespace}": the stop hook failed`);
    assert.deepEqual(error.errors.map((one) => one.code), ["terminal_exit_unverified", "terminal_cleanup_failed"]);
    return true;
  });

  sessions.set("two", { id: "two", closePromise: { then: (_resolve, reject) => reject(Object.assign(new Error("again"), { code: "terminal_exit_unverified" })) } });
  await assert.rejects(closeTerminalSessionsForNamespace(namespace), { code: "terminal_exit_unverified" },
    "failures that agree keep their code");
});
