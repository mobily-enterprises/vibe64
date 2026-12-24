import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceGoalsAfterAccountSet } from "../../packages/vibe64-terminals/src/server/serviceGoalsAfterAccountSet.js";

// The sweep that follows an AI account being set, over one open project whose open sessions are listed with their
// saved goal intent: one session's goal waits for an account, every other session has a goal that does not.

function accountSetSweep(sessionCount) {
  const waitingIntent = { version: 1, id: "intent-waiting", active: true, interruptions: [{ key: "goal:intent-waiting:sign-in", awaitsAccount: "intent-waiting" }] };
  const runningIntent = id => ({ version: 1, id, active: true, interruptions: [] });
  const sessions = Array.from({ length: sessionCount }, (_, index) => {
    const sessionId = `s-${index + 1}`;
    const intent = sessionId === "s-2" ? waitingIntent : runningIntent(`intent-${sessionId}`);
    return { sessionId, metadata: { assistant_goal_intent: JSON.stringify(intent) } };
  });
  const asked = { sessionReads: 0, continued: [] };
  const continueGoalsAfterAccountSet = createServiceGoalsAfterAccountSet({
    state: { lifecycle: { closing: false }, trackShutdownWork: work => work },
    logger: { info() {}, warn() {}, error() {} },
    project: {
      listProjects: async () => ({ ok: true, projects: [{ slug: "shop", runtime: { open: true } }] }),
      runInProjectContext: async (_slug, operation) => operation()
    },
    sessionAccess: { listOpenProjectRuntimeSessions: async () => sessions.map(session => ({ ...session })) },
    assistantContext: {
      async assistantSessionOptions(sessionId) {
        asked.sessionReads += 1;
        return { session: { ...sessions.find(session => session.sessionId === sessionId) } };
      }
    },
    goals: {
      readGoalIntent: session => JSON.parse(session.metadata?.assistant_goal_intent || "null"),
      async continueGoalAfterAccountSet(sessionId) {
        asked.continued.push(sessionId);
        return { sessionId, resumed: true };
      }
    }
  });
  return { asked, continueGoalsAfterAccountSet };
}

test("an AI account set continues the one goal that waits for an account, and reads no other session again, at 2 open sessions or 20", async () => {
  const work = [];
  for (const sessionCount of [2, 20]) {
    const sweep = accountSetSweep(sessionCount);
    await sweep.continueGoalsAfterAccountSet();
    assert.deepEqual(sweep.asked.continued, ["s-2"], "only the waiting goal continues");
    work.push(sweep.asked.sessionReads);
  }
  assert.equal(work[1], work[0], `session reads at 2 open sessions and at 20: ${JSON.stringify(work)}`);
});
