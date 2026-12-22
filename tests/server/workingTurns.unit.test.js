import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore, VIBE64_AGENT_RUN_STATE } from "@local/vibe64-runtime/server/sessionStore";
import { vibe64AgentRunStateIsActive } from "@local/vibe64-runtime/server/sessionRecordRules";
import { resolveVibe64SessionPaths } from "@local/vibe64-runtime/server/sessionStoreLayout";
import {
  AGENT_RUNS_DIR,
  MAX_AGENT_RUN_BYTES,
  MAX_PLAN_BYTES,
  PROJECTS_DIR,
  readVibe64ActivePlans,
  readVibe64WorkingTurns,
  runStateIsActive
} from "@local/vibe64-runtime/server/workingTurns";
import { EXTERNAL_PROJECT_LOCAL_ROOTS_DIR } from "../../packages/vibe64-core/src/server/projectState.js";
import { manageWorkPlan, readWorkPlan, readWorkPlanPage, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PLAN_LIMIT } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";
import { coverItems } from "../fixtures/planItemCoverage.js";

// The working-turns reader (workingTurns.js) reads, from outside the editor, what the session list shows: the same
// run states are working, the runs are where the session store writes them, and a session's runs as the store
// writes them read as working exactly when the store's own reader says so.

const SECRET = "the-words-of-the-turn";

async function systemRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-working-turns-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A project's session store, its runtime root where a system root keeps it. */
async function projectStore(root, projectSlug) {
  const projectRuntimeRoot = path.join(root, PROJECTS_DIR, projectSlug);
  const projectContextRoot = path.join(root, "sources", projectSlug);
  await mkdir(projectContextRoot, { recursive: true });
  const store = createVibe64SessionStore({ projectContextRoot, projectRuntimeRoot });
  const run = (sessionId, state, at, message = "") => store.writeAgentRunEvent(sessionId, "claude_stream_json", {
    event: { kind: `claude-${state}`, state, message, at },
    patch: { engineId: "claude", state, error: message, startedAt: at, updatedAt: at }
  });
  return { store, projectRuntimeRoot, run };
}

test("the reader's working run states are the session store's, a run with no state starting", () => {
  const states = [...Object.values(VIBE64_AGENT_RUN_STATE), "", "  "];
  assert.ok(states.length > 8);
  for (const state of states) assert.equal(runStateIsActive(state), vibe64AgentRunStateIsActive(state), JSON.stringify(state));
});

test("the reader finds a session's runs where the session store writes them", async (t) => {
  const root = await systemRoot(t);
  assert.equal(PROJECTS_DIR, EXTERNAL_PROJECT_LOCAL_ROOTS_DIR);
  const projectRuntimeRoot = path.join(root, PROJECTS_DIR, "demo");
  assert.equal(resolveVibe64SessionPaths({ projectRuntimeRoot, sessionId: "s1" }).agentRunsRoot,
    path.join(projectRuntimeRoot, "sessions", "active", "s1", AGENT_RUNS_DIR));
});

test("a session's Main chat reads as working exactly when the session store says, from its turn's start", async (t) => {
  const root = await systemRoot(t);
  const { store, run } = await projectStore(root, "demo");
  const sessionId = "2026-11-18_14-51-33";
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const agree = async (expected, label) => {
    assert.equal((await store.readAgentRunActivity(sessionId)).active, expected !== null, `store: ${label}`);
    const turns = await readVibe64WorkingTurns({ systemRoot: root });
    assert.deepEqual(turns, expected === null ? [] : [{ projectSlug: "demo", sessionId, startedAt: expected }], `reader: ${label}`);
    assert.equal(JSON.stringify(turns).includes(SECRET), false);
  };
  await agree(null, "no run yet");
  await run(sessionId, "starting", "2026-11-18T14:51:33.000Z");
  await agree("2026-11-18T14:51:33.000Z", "a turn starting");
  await run(sessionId, "active", "2026-11-18T14:51:35.000Z", SECRET);
  await agree("2026-11-18T14:51:33.000Z", "a turn working");
  await run(sessionId, "completed", "2026-11-18T14:53:00.000Z", SECRET);
  await agree(null, "the assistant at its prompt after the turn");
  await run(sessionId, "starting", "2026-11-18T23:10:00.000Z");
  await run(sessionId, "active", "2026-11-18T23:10:01.000Z");
  await run(sessionId, "finalizing", "2026-11-18T23:12:00.000Z");
  await agree("2026-11-18T23:10:00.000Z", "the next turn finalizing, from its own start, not the run's first");
  for (const [index, state] of ["cancelled", "failed", "interrupted", "timed_out"].entries()) {
    await run(sessionId, state, `2026-11-19T0${index}:00:00.000Z`, SECRET);
    await agree(null, state);
    await run(sessionId, "starting", `2026-11-19T0${index}:30:00.000Z`);
    await agree(`2026-11-19T0${index}:30:00.000Z`, `starting after ${state}`);
  }
});

test("each project's working sessions are listed, through no link, and a run too large to read counts as working", async (t) => {
  const root = await systemRoot(t);
  const demo = await projectStore(root, "demo");
  const other = await projectStore(root, "other");
  for (const sessionId of ["s1", "s2"]) await demo.store.createSession({ sessionId, runtimeKind: "genesis" });
  await other.store.createSession({ sessionId: "s3", runtimeKind: "genesis" });
  await demo.run("s1", "active", "2026-11-19T08:00:00.000Z");
  await demo.run("s2", "completed", "2026-11-19T08:01:00.000Z");
  await other.run("s3", "starting", "2026-11-19T08:02:00.000Z");
  const working = [
    { projectSlug: "demo", sessionId: "s1", startedAt: "2026-11-19T08:00:00.000Z" },
    { projectSlug: "other", sessionId: "s3", startedAt: "2026-11-19T08:02:00.000Z" }
  ];
  assert.deepEqual(await readVibe64WorkingTurns({ systemRoot: root }), working);
  // A linked project or session folder is not one of the system root's, and its runs are not read.
  await symlink(demo.projectRuntimeRoot, path.join(root, PROJECTS_DIR, "linked"));
  await symlink(path.join(demo.projectRuntimeRoot, "sessions/active/s1"), path.join(other.projectRuntimeRoot, "sessions/active/s9"));
  assert.deepEqual(await readVibe64WorkingTurns({ systemRoot: root }), working);
  // A run past the bound is not read; it may hold a turn, so it is not taken for ended.
  await demo.run("s2", "completed", "2026-11-19T08:03:00.000Z", "x".repeat(MAX_AGENT_RUN_BYTES));
  assert.equal((await demo.store.readAgentRunActivity("s2")).active, false);
  assert.deepEqual((await readVibe64WorkingTurns({ systemRoot: root }))[1], { projectSlug: "demo", sessionId: "s2", startedAt: null });
  await assert.rejects(readVibe64WorkingTurns({ systemRoot: "relative" }), /absolute system root/u);
});

// The active-plans reader (workingTurns.js) reads, from outside the editor, what each session's plan view shows: a
// current plan whose Status is active, and when it was last brought up to date, as the plan's own reader says.

/** A session's Main chat plan, as the editor keeps it, and the plan view's own answer. */
async function sessionPlan(store, sessionId) {
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const context = { runtime: { store }, session: { sessionId, metadata: {} } };
  const revisions = async () => {
    const current = await readWorkPlan(context);
    return { expectedRevision: current.revision, expectedProgressRevision: current.progressRevision || "" };
  };
  const view = async () => (await readWorkPlanPage(context)).current;
  return { context, revisions, view, manage: (input, role, options) => manageWorkPlan(context, input, role, options) };
}

test("a session's active plan is listed exactly when its plan view shows one, with the view's last update", async (t) => {
  const root = await systemRoot(t);
  const { store } = await projectStore(root, "demo");
  const sessionId = "2026-12-07_06-51-35";
  const plan = await sessionPlan(store, sessionId);
  const agree = async (label) => {
    const current = await plan.view().catch(() => null);
    const expected = current?.status === "active" ? [{ projectSlug: "demo", sessionId, updatedAt: current.updatedAt, state: null }] : [];
    const plans = await readVibe64ActivePlans({ systemRoot: root });
    assert.deepEqual(plans, expected, label);
    assert.equal(JSON.stringify(plans).includes(SECRET), false, "no plan's words");
    return plans;
  };
  assert.deepEqual(await agree("no plan yet"), []);
  await plan.manage({ operation: "new", text: `# ${SECRET}\n\n- [ ] Store contact threads\n- [ ] List them\n` }, "senior");
  const saved = await agree("a new plan, when it was saved");
  assert.equal(saved.length, 1);
  assert.ok(Number.isFinite(Date.parse(saved[0].updatedAt)));
  // The AI writes where it is in Progress: the plan was brought up to date then.
  const at = "2026-12-07T07:11:00.000Z";
  await plan.manage({ operation: "progress-write", progressText: `# Progress\n\n${SECRET}: item 7's check runs next.\n`,
    ...await plan.revisions() }, "junior", { sourceState: async () => ({ at, repositories: [] }) });
  assert.deepEqual(await agree("Progress written"), [{ projectSlug: "demo", sessionId, updatedAt: at, state: null }]);
  await plan.manage({ operation: "archive", ...await plan.revisions() }, "senior");
  assert.deepEqual(await agree("the plan archived"), []);
});

test("active plans are read through no link and within their bound: a plan larger than any the editor uses is none", async (t) => {
  const root = await systemRoot(t);
  assert.equal(MAX_PLAN_BYTES, PLAN_LIMIT, "the editor's own limit");
  const demo = await projectStore(root, "demo");
  const other = await projectStore(root, "other");
  const first = await sessionPlan(demo.store, "s1");
  const second = await sessionPlan(other.store, "s2");
  await first.manage({ operation: "new", text: "# One\n\n- [ ] Store\n" }, "senior");
  await second.manage({ operation: "new", text: "# Two\n\n- [ ] List\n" }, "senior");
  await demo.store.createSession({ sessionId: "s0", runtimeKind: "genesis" });
  const active = [
    { projectSlug: "demo", sessionId: "s1", updatedAt: (await first.view()).updatedAt, state: null },
    { projectSlug: "other", sessionId: "s2", updatedAt: (await second.view()).updatedAt, state: null }
  ];
  assert.deepEqual(await readVibe64ActivePlans({ systemRoot: root }), active);
  // A linked project, session or plans folder is not the system root's, and its plan is not read.
  await symlink(demo.projectRuntimeRoot, path.join(root, PROJECTS_DIR, "linked"));
  await symlink(path.join(demo.projectRuntimeRoot, "sessions/active/s1"), path.join(other.projectRuntimeRoot, "sessions/active/s9"));
  await symlink(path.join(demo.projectRuntimeRoot, "sessions/active/s1/plans"), path.join(demo.projectRuntimeRoot, "sessions/active/s0/plans"));
  assert.deepEqual(await readVibe64ActivePlans({ systemRoot: root }), active);
  // A plan document past the bound is not read: the editor uses no such plan.
  const plans = path.join(other.projectRuntimeRoot, "sessions/active/s2/plans");
  const revision = "f".repeat(64);
  await writeFile(path.join(plans, "plan", `${revision}.md`), `# Big\n\nStatus: active\n\n${"x".repeat(MAX_PLAN_BYTES)}\n`);
  await writeFile(path.join(plans, "current.json"), JSON.stringify({ schemaVersion: 1, planRevision: revision, progressRevision: null }) + "\n");
  assert.deepEqual(await readVibe64ActivePlans({ systemRoot: root }), active.slice(0, 1));
  await assert.rejects(readVibe64ActivePlans({ systemRoot: "relative" }), /absolute system root/u);
});

// A host's report of its active plans (work.plans[].state): each plan's state as that report names it, from the
// plan's record (schemaVersion 2, shared/planState.js), whose contract keeps building, checking and
// stopped (15 Dec 2026): a plan waiting for the person, or paused, is reported "stopped". A plan its Review and Deslop
// completed is still listed while its final check runs, while it waits for the person, or while it is paused.
test("each active plan says its state: building, checking or stopped (waiting or paused), or null when it isn't running", async (t) => {
  const root = await systemRoot(t);
  const { store } = await projectStore(root, "demo");
  const plan = await sessionPlan(store, "s1");
  await plan.manage({ operation: "new", text: "# One\n\n- [~] Store\n" }, "senior");
  const states = async () => (await readVibe64ActivePlans({ systemRoot: root })).map((entry) => entry.state);
  const record = (fields) => writePlanState(plan.context, { on: true, phase: "building", at: "2026-12-15T08:00:00.000Z", ...fields });
  assert.deepEqual(await states(), [null], "a plan not running");
  await record({});
  assert.deepEqual(await states(), ["building"]);
  await record({ waiting: { kind: "question", why: "the AI asked you something", message: "" } });
  assert.deepEqual(await states(), ["stopped"], "waiting while building");
  await record({ on: false });
  assert.deepEqual(await states(), ["stopped"], "paused while building");
  // Its Review and Deslop completed it: the final check runs, then the plan waits at a failing part, or is paused.
  await plan.manage({ operation: "write", text: "Status: active\n# One\n\n- [x] Store\n", ...await plan.revisions() }, "review");
  await coverItems(plan.context);
  await plan.manage({ operation: "complete", ...await plan.revisions() }, "review");
  await record({ phase: "checking" });
  assert.deepEqual(await states(), ["checking"]);
  await record({ phase: "checking", waiting: { kind: "check-failed", why: "the final check failed", message: "" } });
  assert.deepEqual(await states(), ["stopped"], "waiting while checking");
  await record({ on: false, phase: "checking" });
  assert.deepEqual(await states(), ["stopped"], "paused while checking");
  // Done: a completed plan with no record is not listed.
  await writePlanState(plan.context, null);
  assert.deepEqual(await states(), []);
});

// Only a schemaVersion 2 record is read: its state upgrade converts earlier ones (a Stopped record, an earlier editor's
// verification.json) before this release reads plans, so neither says anything here.
test("an earlier record says nothing: an active plan with one reads as not running, a completed one is not listed", async (t) => {
  const root = await systemRoot(t);
  const { store, projectRuntimeRoot } = await projectStore(root, "demo");
  const plan = await sessionPlan(store, "s1");
  await plan.manage({ operation: "new", text: "# One\n\n- [~] Store\n" }, "senior");
  const plans = path.join(projectRuntimeRoot, "sessions/active/s1/plans");
  await writeFile(path.join(plans, "verification.json"),
    JSON.stringify({ schemaVersion: 1, status: "failed", verification: { status: "failed" } }) + "\n");
  await writeFile(path.join(plans, "state.json"), JSON.stringify({ schemaVersion: 1, state: "stopped", stopped: { reason: "stop" } }) + "\n");
  assert.deepEqual((await readVibe64ActivePlans({ systemRoot: root })).map((entry) => entry.state), [null]);
  await plan.manage({ operation: "write", text: "Status: active\n# One\n\n- [x] Store\n", ...await plan.revisions() }, "review");
  await coverItems(plan.context);
  await plan.manage({ operation: "complete", ...await plan.revisions() }, "review");
  assert.deepEqual(await readVibe64ActivePlans({ systemRoot: root }), []);
});
