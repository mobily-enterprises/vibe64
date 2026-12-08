import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { planChecking, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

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

test("a session's plan is Checking only while its state record says checking", async (t) => {
  const { context, plans } = await sessionPlans(t);
  assert.equal(await planChecking(context), false, "no record");
  await writePlanState(context, { state: "building", at: "2026-12-08T08:00:00.000Z" });
  assert.equal(await planChecking(context), false, "building");
  await writePlanState(context, { state: "checking", at: "2026-12-08T08:10:00.000Z" });
  assert.equal(await planChecking(context), true, "checking");
  await writePlanState(context, { state: "checking", at: "2026-12-08T08:11:00.000Z", part: { index: 2, count: 9, label: "database tests" } });
  assert.equal(await planChecking(context), true, "checking, at a part");
  await writePlanState(context, { state: "stopped", at: "2026-12-08T08:20:00.000Z", stopped: { reason: "stop", message: "" } });
  assert.equal(await planChecking(context), false, "stopped");
  await writePlanState(context, null);
  assert.equal(await planChecking(context), false, "done");
  await writeFile(path.join(plans, "state.json"), "{ not json");
  assert.equal(await planChecking(context), false, "a malformed record");
  await rm(path.join(plans, "state.json"));
  // An earlier editor's failed Verification reads as Stopped in Checking: not Checking.
  await writeFile(path.join(plans, "verification.json"), JSON.stringify({
    schemaVersion: 1, status: "failed", verification: { run: { command: "npm run verify", exit: 1 }, failed: [] }
  }));
  assert.equal(await planChecking(context), false, "an earlier failed verification");
});
