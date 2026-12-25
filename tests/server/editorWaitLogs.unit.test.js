// 25 Dec 2026: on a busy editor plan reads took 9 to 30 s and turn starts 20 s and more, and the editor's log could not
// tell waiting (for a lock, a disk, another process) from queueing behind other work on its one main thread. A slow
// answer and every plan command's line now say how long the event loop was delayed meanwhile, a turn's delivery marks
// each of its waits, and a session record write that waits over a second for its lock is logged with what waited.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import Fastify from "fastify";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { EVENT_LOOP_DELAY_RESOLUTION_MS, startEventLoopDelay } from "@local/vibe64-core/server/logging";
import { registerSlowRequestLog } from "../../server/lib/slowRequestLog.js";
import { createSessionStoreLocks } from "../../packages/vibe64-runtime/src/server/sessionStoreLocks.js";
import { fixture, planCommands } from "../fixtures/assistantRouting.js";

// The main thread busy for this long, as a long synchronous parse or hash keeps it.
const BLOCK_MS = 300;
const blockLoop = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* the loop is blocked */ }
};
// A delay is measured to the monitor's resolution.
const AT_LEAST_BLOCK = BLOCK_MS - EVENT_LOOP_DELAY_RESOLUTION_MS;

function recordingLogger() {
  const lines = [];
  const record = (level) => (fields, message) => { lines.push({ level, message, ...fields }); };
  const logger = { ...silentLogger, info: record("info"), warn: record("warn"), child: () => logger };
  return { lines, logger };
}

test("a slow answer says how long the event loop was delayed while it was prepared", async (t) => {
  t.after(startEventLoopDelay());
  const { lines, logger } = recordingLogger();
  const app = Fastify();
  t.after(() => app.close());
  registerSlowRequestLog(app, { logger, slowMs: 100 });
  app.get("/blocked/:id", async () => {
    blockLoop(BLOCK_MS);
    return { ok: true };
  });
  assert.equal((await app.inject({ method: "GET", url: "/blocked/1" })).statusCode, 200);
  const late = lines.filter(({ event }) => event === "vibe64.server.slow_answer");
  assert.equal(late.length, 1);
  const { max, p99 } = late[0].eventLoopDelayMs;
  assert.ok(max >= AT_LEAST_BLOCK, `the loop was blocked ${BLOCK_MS} ms, the line says ${max}`);
  assert.ok(p99 <= max);
});

test("a plan command's line says how long the event loop was delayed while it ran", async (t) => {
  t.after(startEventLoopDelay());
  const { lines, logger } = recordingLogger();
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  const { store } = f.context.runtime;
  const readMetadataValue = store.readMetadataValue;
  // The command's first read of the session blocks the main thread.
  store.readMetadataValue = async (sessionId, name) => {
    if (name === "assistant_routing_request") blockLoop(BLOCK_MS);
    return readMetadataValue(sessionId, name);
  };
  const { plan } = await planCommands(f, { logger });
  // Its outcome (no turn runs it here) is not what this line is about: a refused command logs its line too.
  await plan({ operation: "read" }).catch(() => null);
  const [line] = lines.filter(({ event }) => event === "vibe64.agent_session_command.plan");
  assert.ok(line, "the command logged its line");
  assert.ok(line.eventLoopDelayMs.max >= AT_LEAST_BLOCK, `the loop was blocked ${BLOCK_MS} ms, the line says ${line.eventLoopDelayMs.max}`);
});

// Every wait a delivery makes between its validation and its saved selection, in order, as Main chat's senior turn
// with no plan makes them; a turn that implements a plan also marks turn-start-read, a follow-up continuation-checked.
const SENIOR_DELIVERY_WAITS = ["deliver-validated", "delivery-goal-read", "delivery-state-read", "plan-state-read", "selection-prepared",
  "sending-saved", "selection-written", "selection-saved"];
const DELIVERY_WAITS = new Set([...SENIOR_DELIVERY_WAITS, "continuation-checked", "execution-plan-read", "plan-review-message",
  "turn-start-read"]);

test("a turn's delivery marks each wait between deliver-validated and selection-saved, so its time is told apart", async (t) => {
  // The routing's clock moves only inside the two waits this test makes slow.
  const realNow = performance.now.bind(performance);
  let moved = 0;
  t.mock.method(performance, "now", () => realNow() + moved);
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  const timings = [];
  f.agent.sessionState = async () => {
    moved += 2000;
    return { turn: { active: false } };
  };
  const routing = f.restart({ onTiming: (timing) => timings.push(timing), prepareSelection: async () => { moved += 1000; } });
  await routing.send("session-1", { messageId: "request-1", message: "Add a contact form", submissionKind: "send" }, f.context);
  assert.equal(f.state().turnId, "turn-1", f.state().error);
  const { stages } = timings.find(({ messageId }) => messageId === "request-1");
  const names = Object.keys(stages);
  const delivery = names.slice(names.indexOf("deliver-validated"), names.indexOf("selection-saved") + 1);
  assert.deepEqual(delivery.filter((name) => SENIOR_DELIVERY_WAITS.includes(name)), SENIOR_DELIVERY_WAITS, JSON.stringify(stages));
  assert.deepEqual(delivery.filter((name) => !DELIVERY_WAITS.has(name)), [], "every mark names a wait");
  const before = (name) => stages[delivery[delivery.indexOf(name) - 1]];
  assert.ok(stages["delivery-state-read"] - before("delivery-state-read") >= 2000, "the native state's read is its own mark");
  assert.ok(stages["selection-prepared"] - before("selection-prepared") >= 1000, "the selection's preparation is its own mark");
  assert.ok(stages["selection-saved"] - before("selection-saved") < 1000, "no other wait is counted in the last mark");
});

test("a session record write that waits over a second for its lock is logged with what waited and what it waited behind", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-wait-logs-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { lines, logger } = recordingLogger();
  const realNow = performance.now.bind(performance);
  let moved = 0;
  t.mock.method(performance, "now", () => realNow() + moved);
  const locks = createSessionStoreLocks({ state: { logger, sessionLockProcessPlatform: process.platform }, storePaths: {} });
  const sessionPaths = { sessionsRoot: path.join(root, "sessions"), sessionId: "session-1", projectContextRoot: root };
  const options = { timeoutMessage: "Timed out waiting to update the session.", timeoutCode: "test_session_lock_timeout" };
  const key = path.join(sessionPaths.sessionsRoot, "session-1");
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  function saveTheTurn() {
    return locks.withQueuedSessionLock(key, sessionPaths, "mutation", options, () => { started.resolve(); return held.promise; });
  }
  function writeTheRecord() {
    return locks.withQueuedSessionLock(key, sessionPaths, "mutation", options, async () => "written");
  }
  const holding = saveTheTurn();
  const waiting = writeTheRecord();
  await started.promise;
  // The holder keeps the lock for 1.2 s.
  moved += 1200;
  held.resolve();
  await holding;
  assert.equal(await waiting, "written");
  // A write that finds the lock free is not logged.
  assert.equal(await writeTheRecord(), "written");
  const slow = lines.filter(({ event }) => event === "vibe64.session_lock.slow_wait");
  assert.equal(slow.length, 1, JSON.stringify(slow));
  const [line] = slow;
  assert.equal(line.level, "warn");
  assert.deepEqual([line.sessionId, line.lockName], ["session-1", "mutation"]);
  assert.ok(line.waitedMs >= 1200, `it waited ${line.waitedMs} ms`);
  assert.match(line.waiting[0], /^writeTheRecord editorWaitLogs\.unit\.test\.js:\d+$/u, "what waited, by its caller");
  assert.match(line.behind[0], /^saveTheTurn editorWaitLogs\.unit\.test\.js:\d+$/u, "what it waited behind");
});
