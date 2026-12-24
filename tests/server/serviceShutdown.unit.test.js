import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configurePlannedRestart, plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { PLANNED_RESTART_NOTICE_FILE_SETTING, readBootId } from "@local/vibe64-core/server/plannedRestartNotice";
import { createServiceShutdown } from "../../packages/vibe64-terminals/src/server/serviceShutdown.js";
import { createServicePlannedRestart } from "../../packages/vibe64-terminals/src/server/servicePlannedRestart.js";

// A service whose AI engines record when they learn that shutdown has begun and
// when their runtimes stop, and whose main conversation runtime records its close.
// Routing closes, or fails, when the test lets it.
function fixture({ begun = { ok: true, failed: [] }, plannedRestart: restart } = {}) {
  const calls = [];
  const routing = Promise.withResolvers();
  const state = {
    lifecycle: { closing: false, goalRecovery: null },
    shutdownSignal: new AbortController(),
    shutdownWork: new Set()
  };
  const shutdown = createServiceShutdown({
    state,
    assistantRouting: { async close() { calls.push("routing-close"); await routing.promise; } },
    mainConversations: { async close() { calls.push("conversations-close"); } },
    outputTarget: { async close() {} },
    projectServices: { async closeAll() {} },
    sessionAgent: {
      beginShutdown() { calls.push("begin"); return begun; },
      async invalidateRuntimes(input) { calls.push(`stop:${input.reason}`); return { ok: true }; }
    },
    sessionConversations: { async close() {} },
    sessionNaming: { async close() {} },
    ...(restart ? { plannedRestart: restart } : {})
  });
  return { calls, routing, shutdown, state };
}

test("beginning the server's shutdown tells the engines at once and stops nothing; the stop that follows does not begin it again", async () => {
  const f = fixture();
  assert.deepEqual(f.shutdown.beginShutdown(), { ok: true, failed: [] });
  assert.deepEqual(f.calls, ["begin"]);
  assert.equal(f.state.lifecycle.closing, false, "only the engines learn of it");
  f.routing.resolve();
  await f.shutdown.close();
  assert.deepEqual(f.calls, ["begin", "routing-close", "stop:server-shutdown", "conversations-close"]);
});

test("the server-shutdown stop, and the server's close, tell the engines before they wait for anything", async () => {
  const stopping = fixture();
  const stop = stopping.shutdown.invalidateAgentRuntimes({ reason: "server-shutdown" });
  assert.deepEqual(stopping.calls, ["begin", "routing-close"]);
  stopping.routing.resolve();
  await stop;

  const closing = fixture();
  const followUp = Promise.withResolvers();
  closing.state.shutdownWork.add(followUp.promise);
  const close = closing.shutdown.close();
  // Every step close could take without that wait has run by the next turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closing.calls, ["begin"], "the turns' follow-up work is still running");
  followUp.resolve();
  closing.routing.resolve();
  await close;
  assert.deepEqual(closing.calls, ["begin", "routing-close", "stop:server-shutdown", "conversations-close"]);
});

test("an engine that could not begin its shutdown is reported by the stop, which still stops every runtime", async () => {
  const begun = { ok: false, failed: [{ providerId: "claude", ok: false, error: "Claude could not begin." }] };
  const f = fixture({ begun });
  f.routing.resolve();
  await assert.rejects(f.shutdown.invalidateAgentRuntimes({ reason: "server-shutdown" }), (error) =>
    error.errors.length === 1 && error.errors[0].code === "vibe64_agent_runtime_shutdown_begin_failed" &&
    error.errors[0].details === begun);
  assert.deepEqual(f.calls, ["begin", "routing-close", "stop:server-shutdown", "conversations-close"]);
});

test("a routing close that fails is reported by the stop, which still stops the native runtimes and the main conversations", async () => {
  const f = fixture();
  const failure = new Error("Routing could not close.");
  f.routing.reject(failure);
  await assert.rejects(f.shutdown.invalidateAgentRuntimes({ reason: "server-shutdown" }), (error) =>
    error.errors.length === 1 && error.errors[0] === failure);
  assert.deepEqual(f.calls, ["begin", "routing-close", "stop:server-shutdown", "conversations-close"]);
});

test("an account change's invalidation does not begin the server's shutdown", async () => {
  const f = fixture();
  await f.shutdown.invalidateAgentRuntimes({ reason: "provider-key-change", provider: "codex" });
  assert.deepEqual(f.calls, ["stop:provider-key-change"]);
});

// Whether every record write the reader started has landed: settled() is already resolved then, and still waits otherwise.
async function recordWritesLanded(reader) {
  const waiting = Symbol("waiting");
  return await Promise.race([reader.settled(), Promise.resolve(waiting)]) !== waiting;
}

test("the server's close ends only once the planned restart's close has written its record", async () => {
  const written = Promise.withResolvers();
  const f = fixture({ plannedRestart: { recordStop() {}, close: () => written.promise } });
  f.routing.resolve();
  let closed = false;
  const close = f.shutdown.close().then(() => { closed = true; });
  // Every step close could take without that wait has run by the next turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, "the record is still being written");
  written.resolve();
  await close;
  assert.equal(closed, true);
});

test("the planned restart's close waits for the stop's record, written again after a write that was under way", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-service-planned-restart-"));
  t.after(async () => {
    await plannedRestart().stop();
    configurePlannedRestart({});
    await rm(root, { force: true, recursive: true });
  });
  const noticeFile = path.join(root, "notice.json");
  const restartAt = Date.now() + 5 * 60_000;
  await writeFile(noticeFile, JSON.stringify({ schema: "vibe64.planned-restart.v1", id: "rollout-1", reason: "Platform update",
    restartAt: new Date(restartAt).toISOString(), expiresAt: new Date(restartAt + 2 * 60_000).toISOString(), bootId: readBootId() }));
  const service = createServicePlannedRestart(
    { env: { [PLANNED_RESTART_NOTICE_FILE_SETTING]: noticeFile }, logger: silentLogger, state: { lifecycle: { closing: false } },
      project: {}, sessionAccess: {}, systemRoot: root },
    { assistantContext: {}, sessionAgent: {}, assistant: {} }
  );
  await service.reader.ready;
  await service.reader.settled();
  assert.ok(service.reader.current(), "the notice is in force");
  // A told chat's record write is under way as the editor stops, so the stop's record is written again after it.
  service.reader.noteTold({ sessionId: "s-working", steered: true });
  service.recordStop();
  assert.equal(await recordWritesLanded(service.reader), false, "a record write is under way");
  await service.close();
  assert.equal(await recordWritesLanded(service.reader), true, "close ends after every record write");
});
