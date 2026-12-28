// The editor load test's measure of a plan "complete" (editorLoadBar.js): its wait for the plan's real lock apart from
// its own work, on the test's own clock, and the owner's bar for each (the work fails past the bar; the wait warns past
// it and fails past three times it), without forcing the long load test.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { manageWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { judgeLocked, timeLocked } from "../fixtures/editorLoadBar.js";

const BAR_MS = 1000;
let root;
let clock = 0;
const now = () => clock;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vibe64-editor-load-bar-"));
});
after(() => rm(root, { recursive: true, force: true }));

/** A session of its own for each test, so no test waits on another's lock. */
function sessionContext(name) {
  const sessionRoot = path.join(root, name);
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  return { runtime: { store, stateRoot: root }, session: { sessionId: name, metadata: {} } };
}

/** The editor's Review completing the plan, as editorLoadWorker.js does, with the stages that time its lock. */
const complete = (context, stages) => manageWorkPlan(context, { operation: "complete", expectedRevision: "", expectedProgressRevision: "" },
  "review", { stages });

/** The stages, with `inside` run once the plan's lock is held, before the plan's work: a test's hook into the lock. */
const holdingInside = (stages, inside) => ({ ...stages, time: (name, operation) => stages.time(name, name === "plan"
  ? async () => { await inside(); return operation(); }
  : operation) });

/** A "complete" measured while another holds the plan's lock for `heldMs` of the clock. */
async function behindHeldLock(name, heldMs) {
  const context = sessionContext(name);
  const released = Promise.withResolvers();
  const holder = complete(context, holdingInside({ time: (_name, operation) => operation(), add: () => {} }, () => released.promise))
    .catch(() => null);
  const measured = timeLocked((stages) => complete(context, stages), now);
  clock += heldMs;
  released.resolve();
  await holder;
  return measured;
}

test("a complete's work slowed inside the lock fails the own-work bar, and its wait is apart", async () => {
  const context = sessionContext("slow-work");
  const times = await timeLocked((stages) => complete(context, holdingInside(stages, async () => { clock += 1200; })), now);
  assert.equal(times.lockWaitMs, 0);
  assert.equal(times.workMs, 1200);
  assert.deepEqual(judgeLocked("complete", { workP95: times.workMs, lockWaitP95: times.lockWaitMs }, BAR_MS),
    { failures: ["complete own work p95 1200 ms, bar 1000"], warnings: [] });
});

test("a complete that waits over three times the bar for a held lock fails on its wait, not its work", async () => {
  const times = await behindHeldLock("held-lock", 3100);
  assert.equal(times.lockWaitMs, 3100);
  assert.equal(times.workMs, 0);
  assert.deepEqual(judgeLocked("complete", { workP95: times.workMs, lockWaitP95: times.lockWaitMs }, BAR_MS),
    { failures: ["complete lock wait p95 3100 ms, over 3x the bar 1000"], warnings: [] });
});

test("a complete that waits between the bar and three times it only warns", async () => {
  const times = await behindHeldLock("warned-lock", 1500);
  assert.equal(times.lockWaitMs, 1500);
  const judged = judgeLocked("complete", { workP95: times.workMs, lockWaitP95: times.lockWaitMs }, BAR_MS);
  assert.deepEqual(judged.failures, []);
  assert.equal(judged.warnings.length, 1);
  assert.match(judged.warnings[0], /^complete lock wait p95 1500 ms, over the bar 1000 \(fails past 3000\)/u);
});

test("a complete within the bar neither warns nor fails, and one with no samples fails", () => {
  assert.deepEqual(judgeLocked("complete", { workP95: 3, lockWaitP95: 1000 }, BAR_MS), { failures: [], warnings: [] });
  assert.deepEqual(judgeLocked("complete", { workP95: 1000, lockWaitP95: 3000 }, BAR_MS).failures, []);
  assert.deepEqual(judgeLocked("complete", { workP95: null, lockWaitP95: null }, BAR_MS).failures,
    ["complete own work p95 null ms, bar 1000", "complete lock wait p95 null ms, over 3x the bar 1000"]);
});
