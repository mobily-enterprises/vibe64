import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { planChecking, readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";

// Whether a session's Main chat plan is Checking is read from the plan's one state record (plans/state.json), beside
// readPlanState: every place that shows a session's state reads it through this predicate, and nothing new is written.
async function sessionPlans(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-checking-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectContextRoot = path.join(root, "source");
  await mkdir(projectContextRoot, { recursive: true });
  const store = createVibe64SessionStore({ projectContextRoot, projectRuntimeRoot: path.join(root, "runtime") });
  const sessionId = "s1";
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const context = { runtime: { store }, session: { sessionId } };
  const plans = path.join(store.paths(sessionId).sessionRoot, "plans");
  await mkdir(plans, { recursive: true });
  return { context, plans };
}

// A plan's record is schemaVersion 2 (15 Dec 2026): the person's on/off flag, its phase, and why it waits for the
// person. Checking is on, in its final check, not waiting.
test("a session's plan is Checking only while its record is on, in its final check and not waiting", async (t) => {
  const { context, plans } = await sessionPlans(t);
  const at = "2026-12-15T08:00:00.000Z";
  assert.equal(await planChecking(context), false, "no record");
  await writePlanState(context, { on: true, phase: "building", at });
  assert.equal(await planChecking(context), false, "building");
  await writePlanState(context, { on: true, phase: "checking", at });
  assert.equal(await planChecking(context), true, "checking");
  await writePlanState(context, { on: true, phase: "checking", at, part: { index: 2, count: 9, label: "database tests" } });
  assert.equal(await planChecking(context), true, "checking, at a part");
  const waiting = planWaiting({ kind: "check-failed", message: "unit tests exited 1" });
  await writePlanState(context, { on: true, phase: "checking", at, waiting });
  assert.equal(await planChecking(context), false, "waiting for the person");
  await writePlanState(context, { on: false, phase: "checking", at });
  assert.equal(await planChecking(context), true, "paused during its check, which still runs to its end");
  // The record is written as schemaVersion 2 and read back without it, every field kept.
  await writePlanState(context, { on: true, phase: "checking", at, waiting, automaticFix: "used" });
  assert.equal(JSON.parse(await readFile(path.join(plans, "state.json"), "utf8")).schemaVersion, 2);
  assert.deepEqual(await readPlanState(context), { on: true, phase: "checking", at, waiting, automaticFix: "used" });
  await writePlanState(context, null);
  assert.equal(await planChecking(context), false, "done");
  assert.equal(await readPlanState(context), null);
  // Anything but a valid schemaVersion 2 record is unreadable here (its state upgrade converts earlier ones): a
  // malformed one, an earlier editor's Stopped or Checking record, one with no flag, and an earlier editor's
  // verification.json, which is neither read nor removed.
  const unreadable = [
    "{ not json",
    JSON.stringify({ schemaVersion: 1, state: "checking", at }),
    JSON.stringify({ schemaVersion: 2, phase: "checking", at }),
    JSON.stringify({ schemaVersion: 2, on: true, phase: "stopped", at }),
    JSON.stringify({ schemaVersion: 2, on: true, phase: "checking", at, waiting: { why: "no kind" } })
  ];
  for (const source of unreadable) {
    await writeFile(path.join(plans, "state.json"), source);
    assert.equal(await readPlanState(context), null, source);
    assert.equal(await planChecking(context), false, source);
  }
  await rm(path.join(plans, "state.json"));
  const verification = JSON.stringify({ schemaVersion: 1, status: "failed", verification: { run: { command: "npm run verify", exit: 1 } } });
  await writeFile(path.join(plans, "verification.json"), verification);
  assert.equal(await readPlanState(context), null, "an earlier failed verification");
  await writePlanState(context, { on: true, phase: "building", at });
  assert.equal(await readFile(path.join(plans, "verification.json"), "utf8"), verification);
});
