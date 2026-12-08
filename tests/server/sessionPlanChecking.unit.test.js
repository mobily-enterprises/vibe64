import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionTool } from "../../packages/vibe64-sessions/src/server/assistantContracts.js";
import { planChecking, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";

// The session list and one session's detail carry `planChecking`, whether the session's Main chat plan is Checking
// (its final check runs), read from the plan's one state record. An archived session is never Checking.
const STATES = Object.freeze({
  checking: { state: "checking", at: "2026-12-08T08:10:00.000Z", part: { index: 2, count: 9, label: "database tests" } },
  building: { state: "building", at: "2026-12-08T08:00:00.000Z" },
  none: null,
  archived: { state: "checking", at: "2026-12-08T08:10:00.000Z" }
});

async function sessionsWithPlans(t, { terminals } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-plan-checking-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectContextRoot = path.join(root, "source");
  await mkdir(projectContextRoot, { recursive: true });
  const store = createVibe64SessionStore({ projectContextRoot, projectRuntimeRoot: path.join(root, "runtime") });
  for (const [sessionId, planState] of Object.entries(STATES)) {
    await store.createSession({ runtimeKind: "genesis", sessionId });
    await mkdir(path.join(store.paths(sessionId).sessionRoot, "plans"), { recursive: true });
    if (planState) await writePlanState({ runtime: { store }, session: { sessionId } }, planState);
  }
  const runtime = {
    store,
    listSessionSummaries: store.listSessionSummaries,
    async getSessionWithoutSource(sessionId) {
      const session = await store.readSession(sessionId);
      return sessionId === "archived" ? { ...session, status: "archived" } : session;
    },
    async readConversationLogPage() { return { conversationLog: [], pagination: { totalTurnCount: 0 } }; }
  };
  return createSessionsService({
    project: {
      async createRuntimeWithoutSource() { return runtime; },
      async developmentDatabasePolicy() { return { creation: {}, limits: {} }; }
    },
    terminals: terminals || {
      // As the terminals service exposes it: the session's Main chat plan.
      planChecking: (sessionId, { runtime: sessionRuntime }) => planChecking({ runtime: { store: sessionRuntime.store }, session: { sessionId } })
    }
  });
}

test("the session list and detail carry planChecking for checking, building, no plan and archived", async (t) => {
  const service = await sessionsWithPlans(t);
  const listed = await service.listSessions({});
  assert.equal(listed.ok, true);
  const byId = Object.fromEntries(listed.sessions.map((session) => [session.sessionId, session.planChecking]));
  assert.deepEqual(
    { checking: byId.checking, building: byId.building, none: byId.none },
    { checking: true, building: false, none: false }
  );

  const detail = {};
  for (const sessionId of Object.keys(STATES)) {
    const inspected = await service.inspectSession(sessionId);
    assert.equal(inspected.ok, true, sessionId);
    detail[sessionId] = inspected.planChecking;
  }
  assert.deepEqual(detail, { checking: true, building: false, none: false, archived: false });

  // Colleague's AI reads the detail through the inspect tool, which declares the field.
  const tool = sessionTool("inspect");
  const shown = tool.transformResult(await service.inspectSession("checking"), { input: {} });
  assert.equal(shown.planChecking, true);
  assert.deepEqual((await tool.output.schema.create(shown)).errors, {});
  const listedShown = tool.transformResult(listed, { input: {} });
  assert.deepEqual(listedShown.sessions.map((session) => session.planChecking), listed.sessions.map((session) => session.planChecking));
  assert.deepEqual((await tool.output.schema.create(listedShown)).errors, {});
});

test("a plan read that fails reads as not Checking, in the list and the detail", async (t) => {
  const service = await sessionsWithPlans(t, {
    terminals: { planChecking: async () => { throw new Error("unreadable"); } }
  });
  const listed = await service.listSessions({});
  assert.equal(listed.ok, true);
  assert.equal(listed.sessions.every((session) => session.planChecking === false), true);
  const inspected = await service.inspectSession("checking");
  assert.equal(inspected.ok, true);
  assert.equal(inspected.planChecking, false);
});
