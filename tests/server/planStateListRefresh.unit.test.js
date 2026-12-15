import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createSessionChangedPublisher, vibe64ProjectSessionsRoom } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { manageWorkPlan, readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { fixture, planCommands } from "../fixtures/assistantRouting.js";
import { completePlan, finish, implement, tickItems } from "../fixtures/assistantPlanFlow.js";

configureStudioProjectContext({ env: process.env });

// Whether a session's plan is Checking shows in the session list (its tab, Colleague, MCP), and the list reads it only
// when a change asks it to. Every change of the plan's state (entering Checking, Waiting for you, Paused, Resume, Done,
// archived or replaced)
// publishes one `plan-state-changed` change that reaches the project's pages and refreshes their list; a running
// check's part updates are the plan view's alone (`work-plan-changed`, viewer-only).

const REASON = "plan-state-changed";
const reasons = (published) => published.filter((reason) => reason === REASON).length;

/** The client's list rule (useVibe64SessionData.js sessionListRealtimeShouldRefresh), for project "shop". */
const listRefreshes = (payload) => payload.projectSlug === "shop" && payload.clientRefresh?.includeList !== false;

test("a plan state change reaches the project's pages and refreshes their session list", async () => {
  const events = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { events.push(event); } } });
  await publish("s1", { projectSlug: "shop", reason: REASON });
  const summary = events.find((event) => event.realtime.audience?.room === vibe64ProjectSessionsRoom("shop"));
  assert.ok(summary, "the project's pages receive it");
  assert.equal(summary.realtime.payload.reason, REASON);
  assert.deepEqual(summary.realtime.payload.clientRefresh, { includeAccess: false, includeDetail: false, includeList: true });
  assert.equal(listRefreshes(summary.realtime.payload), true);
  // The plan view's own reason stays the viewers': no project page hears it.
  events.length = 0;
  await publish("s1", { projectSlug: "shop", reason: "work-plan-changed" });
  assert.equal(events.some((event) => event.realtime.audience?.room === vibe64ProjectSessionsRoom("shop")), false);
});

test("entering Checking, Waiting for you, Paused, Resume and Done each publish one plan state change; a part update publishes none", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-state-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "source"), { recursive: true });
  const store = createVibe64SessionStore({ projectContextRoot: path.join(root, "source"), projectRuntimeRoot: path.join(root, "runtime") });
  await store.createSession({ sessionId: "s1", runtimeKind: "genesis" });
  const published = [];
  const records = createAssistantRoutingRecords({
    routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: {},
    publish: async (_sessionId, { reason }) => { published.push(reason); },
    listPasses: async () => []
  });
  const context = { runtime: { store, stateRoot: root }, session: { sessionId: "s1" } };
  await records.recordPlanState(context, { on: true, phase: "building" });
  assert.equal(reasons(published), 1, "Building");
  await records.recordPhase(context, "checking");
  assert.equal(reasons(published), 2, "entering Checking");
  await records.recordPhase(context, "checking", { part: { index: 2, count: 9, label: "database tests" } });
  assert.equal(reasons(published), 2, "a part update");
  assert.equal(published.at(-1), "work-plan-changed", "the plan view reads the part");
  assert.equal(await records.waitForPerson(context, planWaiting({ kind: "check-stopped" })), true);
  assert.equal(reasons(published), 3, "Waiting for you");
  assert.equal(await records.setPlanOn(context, false), true);
  assert.equal(reasons(published), 4, "Paused");
  assert.equal(await records.setPlanOn(context, true), true);
  assert.equal(reasons(published), 5, "Resume");
  assert.deepEqual(await readPlanState(context).then(({ on, phase, waiting }) => [on, phase, waiting?.kind]), [true, "checking", "check-stopped"],
    "Resume shows why it waits again");
  await records.recordPlanState(context, null);
  assert.equal(reasons(published), 6, "Done");
  assert.equal(await readPlanState(context), null);
});

test("a plan the person archives publishes one plan state change", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-state-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  const sessionId = "plan-session";
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(id) { return this.getSession(id); } };
  const published = [];
  const unused = () => assert.fail("Archiving a plan must not change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: { createRuntime: async () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); }, createSessionStore: async () => store,
    readCurrentProject: unused, readEnv: unused, runInProjectContext: unused, saveEnvUserValues: unused },
  publishSessionChanged: { agentTerminal: async (_id, { reason }) => { published.push(reason); } },
  codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Archiving a plan must not start AI."); } } }));
  const context = { runtime, session: await store.readSession(sessionId) };
  const plan = await manageWorkPlan(context, { operation: "new", text: "# One\n\nStatus: active\n\n- [ ] Store\n" }, "senior");
  const { writePlanState } = await import("../../packages/vibe64-terminals/src/server/assistantWorkPlan.js");
  await writePlanState(context, { on: true, phase: "checking", at: "2026-12-08T08:00:00.000Z" });
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.equal(await readPlanState(context), null);
  assert.equal(reasons(published), 1);
});

test("a plan its final check passes is Done: entering Checking and its archive each publish one plan state change", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const before = f.events.length;
  await finish(f, "complete");
  assert.equal(await readPlanState(f.context), null, "the plan is Done");
  assert.equal(reasons(f.events.slice(before).map((event) => event.reason)), 2);
});

test("a plan the AI archives publishes one plan state change", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f);
  const published = [];
  const { plan, revisions } = await planCommands(f, { publishSessionChanged: async (_id, { reason }) => { published.push(reason); } });
  await plan({ operation: "progress-write", progressText: "# Progress\n\nStore built.\n", ...await revisions() });
  assert.equal(reasons(published), 0, "a Progress write keeps the plan's state");
  await plan({ operation: "archive", ...await revisions() });
  assert.equal(reasons(published), 1);
});
