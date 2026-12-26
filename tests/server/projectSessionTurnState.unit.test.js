import assert from "node:assert/strict";
import test from "node:test";

import {
  currentProjectRequestContext,
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { QUIET_WAIT_MS, createQuietWaitWatchdog } from "../../packages/vibe64-terminals/src/server/quietWaitWatchdog.js";
import { createWritesWhileAssistantWorks } from "../../packages/vibe64-terminals/src/server/writesWhileAssistantWorks.js";
import { createAgentCommandRepeats } from "../../packages/vibe64-terminals/src/server/agentCommandRepeats.js";
import { createPassRunPages } from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// No pass run is open: Genesis's pass status (genesisPassRun.js) answers none, and the real Genesis is never run here.
const NO_PASS_RUN = Object.freeze({ status: async () => ({ run: null, queue: null }) });

// 24 Dec 2026 (security pass, G24): one editor serves every project, and a session's id (its start time) is unique only
// within its project. Editor-wide maps kept by session id alone let one project's session wait for, interrupt or lose
// the state of another project's session of the same id. Each test acts in project-a's session and expects project-b's
// session of the same id to be left alone.
const SAME_ID = "2026-12-24_10-00-00";
const inA = (operation) => runWithProjectRequestContext({ slug: "project-a" }, operation);
const inB = (operation) => runWithProjectRequestContext({ slug: "project-b" }, operation);

test("one project's turn never ends or hides the quiet wait of another project's session of the same id", async () => {
  let nowMs = 0;
  const timers = new Set();
  const notes = [];
  const watchdog = createQuietWaitWatchdog({
    note: async (sessionId, message) => notes.push([currentProjectRequestContext()?.slug, sessionId, message]),
    now: () => nowMs,
    setTimer: (run, ms) => {
      const timer = { at: nowMs + ms, run };
      timers.add(timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer)
  });
  await inA(() => watchdog.watch(SAME_ID, { turnId: "turn-a", items: [{ id: "task-1" }] }));
  await inB(() => watchdog.stop(SAME_ID));
  await inB(() => watchdog.activity(SAME_ID));
  nowMs += QUIET_WAIT_MS;
  for (const timer of [...timers]) if (timer.at <= nowMs) {
    timers.delete(timer);
    timer.run();
  }
  await new Promise(setImmediate);
  assert.equal(notes.length, 1, "project-a's quiet wait still wakes its turn");
  assert.ok(await inA(() => watchdog.read(SAME_ID, "turn-a")));
  assert.equal(await inB(() => watchdog.read(SAME_ID, "turn-a")), null, "project-b's page never shows project-a's wait");
});

test("a write holding one project's session never holds another project's session of the same id", async () => {
  const writes = createWritesWhileAssistantWorks();
  let release;
  const holding = inA(() => writes.hold(SAME_ID, () => new Promise((resolve) => { release = resolve; })));
  assert.equal(await inA(() => writes.holds(SAME_ID)), true);
  assert.equal(await inB(() => writes.holds(SAME_ID)), false, "project-b's routing never waits for project-a's Save");
  assert.equal(await inB(() => writes.started(SAME_ID)), 0);
  assert.equal(await inB(() => writes.withoutLock(SAME_ID, async () => "ran")), null);
  release();
  await holding;
});

test("one project's turn never restarts, ends or forgets the command count of another project's session of the same id", async () => {
  const repeats = createAgentCommandRepeats();
  await inA(() => repeats.record(SAME_ID, "turn-a", "npm test", 1_000));
  await inB(() => repeats.record(SAME_ID, "turn-b", "npm test", 1_000));
  await inB(() => repeats.endTurn(SAME_ID));
  repeats.forget(SAME_ID, "project-b");
  assert.deepEqual(await inA(() => repeats.read(SAME_ID)), {
    turnId: "turn-a", runs: 1, totalMs: 1_000, repeatedMs: 0, crossed: false, commands: 1
  });
  repeats.forget(SAME_ID, "project-a");
  assert.equal(await inA(() => repeats.read(SAME_ID)), null);
});

test("one project's pass-run page update never holds back another project's session of the same id", async () => {
  const scheduled = [];
  const stores = new Map();
  const storeOf = (slug) => {
    if (!stores.has(slug)) {
      const metadata = new Map();
      stores.set(slug, {
        readMetadataValue: async (_sessionId, key) => metadata.get(key) || "",
        writeMetadataValue: async (_sessionId, key, value) => metadata.set(key, value)
      });
    }
    return stores.get(slug);
  };
  const pages = createPassRunPages({
    passRun: NO_PASS_RUN,
    readPages: () => ({
      publishPage: async (input) => ({ ok: true, page: { id: "page-1", title: input.title, version: 1 } }),
      readPage: async () => ({ ok: true, page: { id: "page-1", version: 1, archived: false } })
    }),
    inspectRun: async () => ({
      schema: "genesis.pass-run.v1",
      run: "master-pass",
      request: "Master pass the whole app.",
      state: "running",
      step: { pass: "review", kind: "pass", round: 1 },
      passes: [{ id: "review", title: "Review", state: "running", runs: [], questions: [] }],
      catchUps: [],
      bounces: [],
      changes: []
    }),
    listPasses: async () => ({ passes: [] }),
    storeFor: async () => storeOf(currentProjectRequestContext()?.slug),
    pageAuthor: async () => ({ id: "alice", name: "Alice" }),
    logger: { warn() {} },
    now: () => 0,
    schedule: (run, ms) => scheduled.push({ run, ms })
  });
  await inA(() => pages.publish({ sessionId: SAME_ID, sourceRoot: "/source" }));
  await inB(() => pages.refreshSoon({ sessionId: SAME_ID, sourceRoot: "/source" }));
  assert.equal(scheduled.length, 0, "project-b's session has no update of its own in the last 30 seconds to wait for");
  await inA(() => pages.refreshSoon({ sessionId: SAME_ID, sourceRoot: "/source" }));
  assert.equal(scheduled.length, 1, "project-a's update still waits for its own window");
});
