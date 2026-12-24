import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceGoalInterruptions } from "../../packages/vibe64-terminals/src/server/serviceGoalInterruptions.js";
import { createServiceGoalRecovery } from "../../packages/vibe64-terminals/src/server/serviceGoalRecovery.js";

// A restart's goal recovery over one open project whose sessions are kept in memory: each session's saved goal intent,
// and the continuation of one (`recoverSessionGoal`), which reads the session afresh and first verifies, as the real
// one does, that the server that ran its goal has stopped (`serverRunning` says whether it still runs).

const goalIntent = (id, active) => ({ version: 1, id, active, daemonId: "earlier-server", actor: { username: "owner" } });

function goalRecovery({ sessionCount = 1, activeSessionIds = ["s-1"], serverRunning = false } = {}) {
  const metadata = new Map(Array.from({ length: sessionCount }, (_, index) => {
    const sessionId = `s-${index + 1}`;
    return [sessionId, { assistant_goal_intent: JSON.stringify(goalIntent(`intent-${sessionId}`, activeSessionIds.includes(sessionId))) }];
  }));
  const counts = { sessionReads: 0, continuations: 0, stops: 0 };
  const state = { lifecycle: { closing: false } };
  const readGoalIntent = session => JSON.parse(session.metadata?.assistant_goal_intent || "null");
  const readSession = sessionId => {
    counts.sessionReads += 1;
    return { session: { sessionId, metadata: { ...metadata.get(sessionId) } } };
  };
  const interruptions = createServiceGoalInterruptions({
    serverRun: { isRunning: async () => serverRunning },
    publishAgentSessionChanged: async () => {},
    updateAgentGoal: async () => ({ ok: true }),
    writeAgentGoal: async () => ({ ok: true })
  });
  const recoverActiveGoals = createServiceGoalRecovery({
    state,
    logger: { info() {}, warn() {}, error() {} },
    project: {
      listProjects: async () => ({ ok: true, projects: [{ slug: "shop", runtime: { open: true } }] }),
      runInProjectContext: async (_slug, operation) => operation()
    },
    sessionAccess: {
      listOpenProjectRuntimeSessions: async () => [...metadata.keys()].map(sessionId => ({ sessionId, metadata: { ...metadata.get(sessionId) } }))
    },
    assistantContext: { assistantSessionOptions: async sessionId => readSession(sessionId) },
    async recoverSessionGoal(sessionId) {
      counts.continuations += 1;
      const intent = readGoalIntent(readSession(sessionId).session);
      if (!intent?.active) return { sessionId, skipped: true, reason: "no-active-goal" };
      await interruptions.requirePreviousServerStopped(intent);
      return { sessionId, resumed: true };
    },
    readGoalIntent,
    async changeGoalIntent(sessionId, _context, change) {
      const next = change(readGoalIntent({ metadata: metadata.get(sessionId) }));
      if (next) metadata.set(sessionId, { ...metadata.get(sessionId), assistant_goal_intent: JSON.stringify(next) });
    },
    async stopUnrecoverableGoal() { counts.stops += 1; },
    waitForAccountAfterRestart: async () => false
  });
  return {
    counts,
    intent: sessionId => readGoalIntent({ metadata: metadata.get(sessionId) }),
    recover: options => recoverActiveGoals(options),
    /** Cancels the pass a failed recovery arms, as shutdown does. */
    stop() {
      state.lifecycle.closing = true;
      clearTimeout(state.lifecycle.goalRecoveryTimer);
    }
  };
}

test("a goal the server before still runs at the last pass is left to it, its error saying what the person can do, never that Vibe64 tries again", async t => {
  const h = goalRecovery({ serverRunning: true });
  t.after(() => h.stop());
  const recovery = await h.recover({ retryDelaysMs: [] });
  assert.equal(recovery.ok, false, JSON.stringify(recovery));
  const [row] = recovery.results;
  assert.equal(row.code, "vibe64_goal_previous_server_running", JSON.stringify(row));
  assert.equal(row.stopped, undefined, "the goal is left to the server that still runs it");
  assert.equal(h.counts.stops, 0, "no red not-resumed entry is written for it");
  const intent = h.intent("s-1");
  assert.equal(intent.active, true, "its intent stays with the server that still runs it");
  assert.doesNotMatch(intent.error, /tries again/u, "no further pass follows the last one");
  assert.match(intent.error, /Choose Continue if the goal does not carry on\.$/u);
});

test("a goal the server before still runs at a pass another follows says once that Vibe64 tries again", async t => {
  const h = goalRecovery({ serverRunning: true });
  t.after(() => h.stop());
  await h.recover({ retryDelaysMs: [60_000] });
  const { error } = h.intent("s-1");
  assert.equal(error.match(/tries again/gu)?.length, 1, error);
  assert.match(error, /^Goal continuation after restart failed: The server that ran this goal is still stopping\. Vibe64 tries again shortly\.$/u);
});

test("goal recovery continues only the sessions whose listed intent is active, reading none of the others again, at 2 open sessions or 20", async t => {
  const work = [];
  for (const sessionCount of [2, 20]) {
    const h = goalRecovery({ sessionCount, activeSessionIds: ["s-2"] });
    t.after(() => h.stop());
    const recovery = await h.recover({ retryDelaysMs: [] });
    assert.equal(recovery.ok, true, JSON.stringify(recovery));
    assert.deepEqual(recovery.results.filter(row => row.resumed).map(row => row.sessionId), ["s-2"]);
    assert.equal(recovery.results.length, sessionCount, "every open session still has its row");
    work.push({ sessionReads: h.counts.sessionReads, continuations: h.counts.continuations });
  }
  assert.deepEqual(work, [{ sessionReads: 1, continuations: 1 }, { sessionReads: 1, continuations: 1 }],
    "the work follows the active goals, not the open sessions");
});
