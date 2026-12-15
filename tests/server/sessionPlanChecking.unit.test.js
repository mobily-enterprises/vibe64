import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionTool } from "../../packages/vibe64-sessions/src/server/assistantContracts.js";
import { readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { sessionWaitsForPerson } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";

// The session list and one session's detail carry `planChecking`, whether the session's Main chat plan is Checking
// (on, its final check runs), `planWaiting`, why it waits for the person (its kind and why), and `planPaused` while the
// person paused it, read from the plan's one record. An archived session carries none.
const REFUSED = "The plan's final check couldn't run (jskit check): the test machine refused the check.";
const STATES = Object.freeze({
  checking: { on: true, phase: "checking", at: "2026-12-08T08:10:00.000Z", part: { index: 2, count: 9, label: "database tests" } },
  building: { on: true, phase: "building", at: "2026-12-08T08:00:00.000Z" },
  none: null,
  stopped: { on: true, phase: "checking", at: "2026-12-09T08:20:00.000Z", waiting: planWaiting({ kind: "check-not-run",
    message: REFUSED, checkId: "c-9" }) },
  paused: { on: false, phase: "building", at: "2026-12-15T08:20:00.000Z", waiting: planWaiting({ kind: "question" }) },
  // Paused during its final check, which still runs to its end.
  pausedChecking: { on: false, phase: "checking", at: "2026-12-15T08:25:00.000Z" },
  archived: { on: true, phase: "checking", at: "2026-12-08T08:10:00.000Z" }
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
      planState: (sessionId, { runtime: sessionRuntime }) => readPlanState({ runtime: { store: sessionRuntime.store }, session: { sessionId } })
    }
  });
}

test("the session list and detail carry planChecking for checking, building, no plan and archived", async (t) => {
  const service = await sessionsWithPlans(t);
  const listed = await service.listSessions({});
  assert.equal(listed.ok, true);
  const byId = Object.fromEntries(listed.sessions.map((session) => [session.sessionId, session.planChecking]));
  assert.deepEqual(
    { checking: byId.checking, building: byId.building, none: byId.none, stopped: byId.stopped, paused: byId.paused,
      pausedChecking: byId.pausedChecking },
    { checking: true, building: false, none: false, stopped: false, paused: false, pausedChecking: true }
  );

  const detail = {};
  for (const sessionId of Object.keys(STATES)) {
    const inspected = await service.inspectSession(sessionId);
    assert.equal(inspected.ok, true, sessionId);
    detail[sessionId] = inspected.planChecking;
  }
  assert.deepEqual(detail, { checking: true, building: false, none: false, stopped: false, paused: false, pausedChecking: true,
    archived: false });

  // Colleague's AI reads the detail through the inspect tool, which declares the field.
  const tool = sessionTool("inspect");
  const shown = tool.transformResult(await service.inspectSession("checking"), { input: {} });
  assert.equal(shown.planChecking, true);
  assert.deepEqual((await tool.output.schema.create(shown)).errors, {});
  const listedShown = tool.transformResult(listed, { input: {} });
  assert.deepEqual(listedShown.sessions.map((session) => session.planChecking), listed.sessions.map((session) => session.planChecking));
  assert.deepEqual((await tool.output.schema.create(listedShown)).errors, {});
});

// 9 Dec 2026: a session whose plan stopped at its final check, waiting for the person, read as finished everywhere a
// session's state shows. The list and the detail carry why the plan waits, and every reader takes the session's wait for
// the person from it through one rule (sessionWaitsForPerson). A paused plan (15 Dec 2026) needs no one: only the
// person's Resume turns it back on.
test("a waiting plan needs the person, a paused one does not", async (t) => {
  const service = await sessionsWithPlans(t);
  const expected = { kind: "check-not-run", why: "the final check couldn't run" };
  const listed = await service.listSessions({});
  const byId = Object.fromEntries(listed.sessions.map((session) => [session.sessionId, session]));
  assert.deepEqual([byId.stopped.planWaiting, byId.stopped.planPaused], [expected, undefined]);
  for (const sessionId of ["checking", "building", "none"]) {
    assert.deepEqual([byId[sessionId].planWaiting, byId[sessionId].planPaused], [undefined, undefined], sessionId);
  }
  assert.deepEqual([byId.paused.planWaiting, byId.paused.planPaused], [{ kind: "question", why: "the AI asked you something" }, true]);
  const inspected = await service.inspectSession("stopped");
  assert.deepEqual(inspected.planWaiting, expected);
  assert.equal((await service.inspectSession("archived")).planWaiting, undefined);
  // Its short headline: why it couldn't run is the AI's report turn's to say, in the chat (the owner, 9 Dec 2026).
  const waits = { needsPerson: true, waitsFor: "Waiting for you: the final check couldn't run" };
  assert.deepEqual(sessionWaitsForPerson(byId.stopped), waits);
  assert.deepEqual(sessionWaitsForPerson(inspected), waits);
  assert.deepEqual(sessionWaitsForPerson(byId.building), { needsPerson: false, waitsFor: "" });
  assert.deepEqual(sessionWaitsForPerson(byId.paused), { needsPerson: false, waitsFor: "" });
  assert.deepEqual(sessionWaitsForPerson((await service.inspectSession("paused"))), { needsPerson: false, waitsFor: "" });
  // A request that ended asking the person something needs them too, as does one whose step waits for Check delivery;
  // a request that just ended doesn't (a request never waits, 10 Dec 2026); an archived session never does.
  const ended = (fields) => ({ status: "active", metadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 8, status: "complete",
    delivery: "accepted", stage: "implementation", ...fields }) } });
  assert.deepEqual(sessionWaitsForPerson(ended({ awaitingAnswer: true })), { needsPerson: true, waitsFor: "" });
  assert.deepEqual(sessionWaitsForPerson(ended({ delivery: "uncertain" })), { needsPerson: true, waitsFor: "" });
  assert.deepEqual(sessionWaitsForPerson(ended({ error: "The implementation turn ended without reporting how far it got." })),
    { needsPerson: false, waitsFor: "" });
  assert.deepEqual(sessionWaitsForPerson({ ...inspected, status: "archived" }), { needsPerson: false, waitsFor: "" });
  // Colleague's AI reads it through the inspect and list tools, which declare both fields.
  const tool = sessionTool("inspect");
  const shown = tool.transformResult(inspected, { input: {} });
  assert.deepEqual([shown.needsUserInput, shown.waitsFor], [true, waits.waitsFor]);
  assert.deepEqual((await tool.output.schema.create(shown)).errors, {});
  const listedShown = tool.transformResult(listed, { input: {} });
  assert.deepEqual(listedShown.sessions.find((session) => session.sessionId === "stopped").waitsFor, waits.waitsFor);
  assert.deepEqual((await tool.output.schema.create(listedShown)).errors, {});
});

test("a plan read that fails reads as not Checking, in the list and the detail", async (t) => {
  const service = await sessionsWithPlans(t, {
    terminals: {
      planState: async () => { throw new Error("unreadable"); }
    }
  });
  const listed = await service.listSessions({});
  assert.equal(listed.ok, true);
  assert.equal(listed.sessions.every((session) => session.planChecking === false), true);
  assert.equal(listed.sessions.every((session) => session.planWaiting === undefined && session.planPaused === undefined), true);
  const inspected = await service.inspectSession("checking");
  assert.equal(inspected.ok, true);
  assert.equal(inspected.planChecking, false);
});
