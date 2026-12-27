// The open-sessions list asks each session whether an agent run is active, on
// every refresh. Agent-run files are never pruned while a session lives, so a
// list that read them all would cost more with every session and every run.
// It also asks whether each session's plan is Checking, from the plan's one
// small state record: never the plan text or its archived history.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createSessionsService as createService } from "./vibe64SessionsTestHelpers.js";
import { projectRuntimeRoot, withTemporaryRoot } from "./vibe64TestHelpers.js";

const RUNS_PER_SESSION = 4;
const AGENT_RUNS = `${path.sep}agent-runs`;
const PLANS = `${path.sep}plans${path.sep}`;

/** A plan with archived history beside it, Building. */
async function writePlanHistory(store, sessionId, historyCount) {
  const plans = path.join(store.paths(sessionId).sessionRoot, "plans");
  await fs.mkdir(path.join(plans, "archive"), { recursive: true });
  await fs.writeFile(path.join(plans, "current.md"), "# A plan\n\nStatus: active\n\n- [ ] One item\n");
  for (let index = 0; index < historyCount; index += 1) {
    await fs.writeFile(path.join(plans, "archive", `${String(index).padStart(64, "0")}.json`), "{}\n");
  }
  await writePlanState({ runtime: { store }, session: { sessionId } }, { on: true, phase: "building", at: "2026-12-08T08:00:00.000Z" });
}

async function listCounts(t, sessionCount, { historyCount = 1 } = {}) {
  return withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    const sessionIds = Array.from({ length: sessionCount }, (_value, index) => `listed-${index}`);
    for (const sessionId of sessionIds) {
      await store.createSession({ runtimeKind: "genesis", sessionId });
      for (let run = 0; run < RUNS_PER_SESSION; run += 1) {
        await store.writeAgentRunEvent(sessionId, `run_${run}`, { patch: { state: "completed" } });
      }
      await writePlanHistory(store, sessionId, historyCount);
    }
    const service = createService({
      project: {
        async createRuntimeWithoutSource() {
          return { listSessionSummaries: store.listSessionSummaries, store };
        },
        async developmentDatabasePolicy() { return { creation: {}, limits: {} }; }
      },
      terminals: {
        planState: (sessionId, { runtime }) => readPlanState({ runtime: { store: runtime.store }, session: { sessionId } })
      },
      setupRunner: { isRunning: () => false, wait: () => null }
    });

    let runFileReads = 0;
    let planFileReads = 0;
    const count = (file) => {
      if (String(file).includes(AGENT_RUNS)) runFileReads += 1;
      if (String(file).includes(PLANS)) planFileReads += 1;
    };
    const originalOpen = fs.open;
    const originalReadFile = fs.readFile;
    t.mock.method(fs, "open", async (...args) => {
      count(args[0]);
      return originalOpen(...args);
    });
    t.mock.method(fs, "readFile", async (...args) => {
      count(args[0]);
      return originalReadFile(...args);
    });
    syncBuiltinESMExports();
    const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
    t.after(restore);
    try {
      const activity = async () => Object.fromEntries((await service.listSessions({})).sessions
        .map((session) => [session.sessionId, session.agentActivity.active]));
      const first = await activity();
      const firstReads = runFileReads;
      const firstPlanReads = planFileReads;
      const second = await activity();
      const secondReads = runFileReads - firstReads;
      const secondPlanReads = planFileReads - firstPlanReads;
      assert.deepEqual(first, Object.fromEntries(sessionIds.map((sessionId) => [sessionId, false])));
      assert.deepEqual(second, first);

      // A run written through the store shows at the next refresh.
      await store.writeAgentRunEvent(sessionIds[0], "run_active", { patch: { state: "active" } });
      const afterWrite = runFileReads;
      const third = await activity();
      assert.equal(third[sessionIds[0]], true);
      assert.equal(sessionIds.slice(1).every((sessionId) => third[sessionId] === false), true);
      return { firstPlanReads, firstReads, secondPlanReads, secondReads, writtenSessionReads: runFileReads - afterWrite };
    } finally {
      restore();
    }
  });
}

// Each fixture is built and measured once for the file (the first test to ask pays), because both tests read the same
// 2- and 20-session measurements. The tests run one after the other, so their fs mocks never overlap.
const measured = new Map();
function countsOnce(t, sessionCount, { historyCount = 1 } = {}) {
  const key = `${sessionCount}/${historyCount}`;
  if (!measured.has(key)) measured.set(key, listCounts(t, sessionCount, { historyCount }));
  return measured.get(key);
}

test("the open-sessions list reads each session's runs once, and a refresh reads none at 2 and at 20 sessions", async (t) => {
  const small = await countsOnce(t, 2);
  const large = await countsOnce(t, 20);
  assert.equal(small.firstReads, 2 * RUNS_PER_SESSION, "the first list reads each run file once");
  assert.equal(large.firstReads, 20 * RUNS_PER_SESSION, "the first list reads each run file once");
  assert.deepEqual([small.secondReads, large.secondReads], [0, 0], "a refresh must not read run files again");
  assert.deepEqual(
    [small.writtenSessionReads, large.writtenSessionReads],
    [RUNS_PER_SESSION + 1, RUNS_PER_SESSION + 1],
    "a run write rereads only its own session's runs"
  );
});

test("the open-sessions list reads one plan record per session, at 2 and at 20 sessions, however long the plan history", async (t) => {
  const small = await countsOnce(t, 2);
  const large = await countsOnce(t, 20);
  const longHistory = await countsOnce(t, 20, { historyCount: 12 });
  assert.deepEqual([small.firstPlanReads, small.secondPlanReads], [2, 2], "each list reads each session's plan state once");
  assert.deepEqual([large.firstPlanReads, large.secondPlanReads], [20, 20], "each list reads each session's plan state once");
  assert.deepEqual(
    [longHistory.firstPlanReads, longHistory.secondPlanReads],
    [20, 20],
    "plan history and agent runs add no plan reads"
  );
});

// A list that includes History first publishes any archived session left unpublished, from the same status read the
// list makes: reading every session's status twice would double its cost with every open session.
async function historyListStatusReads(t, sessionCount) {
  return withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    for (let index = 0; index < sessionCount; index += 1) {
      await store.createSession({ runtimeKind: "genesis", sessionId: `history-${index}` });
    }
    // A session's files open through its held folder (/proc/self/fd/<n>/status), so a status read is named by its file.
    let statusReads = 0;
    const count = (file) => {
      if (path.basename(String(file)) === "status") statusReads += 1;
    };
    const originalOpen = fs.open;
    const originalReadFile = fs.readFile;
    t.mock.method(fs, "open", async (...args) => {
      count(args[0]);
      return originalOpen(...args);
    });
    t.mock.method(fs, "readFile", async (...args) => {
      count(args[0]);
      return originalReadFile(...args);
    });
    syncBuiltinESMExports();
    try {
      const listed = await store.listSessionSummaries({});
      assert.equal(listed.length, sessionCount);
      return statusReads;
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("a list that includes History reads each session's status once for the list and once for its summary, at 2 and at 20 sessions", async (t) => {
  const small = await historyListStatusReads(t, 2);
  const large = await historyListStatusReads(t, 20);
  assert.deepEqual([small / 2, large / 20], [2, 2], "status reads per session do not grow with the archived-list step");
});
