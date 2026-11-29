// After a release restarts the editor, every session whose Main chat was at work is resumed. Restart recovery goes
// through them one at a time, but a browser that reconnects prepares each session it has open (the page's
// POST .../agent-session) all at once, so with many such sessions open every one of their AIs started in the same
// second, beside recovery's own. Measured on a test host with the real terminals service and a synthetic Claude, a
// browser with every session open started 5 of 5, 20 of 20 and 50 of 50 resumes within one second. Each preparation of
// a session an earlier server left at work, recovery's and the page's alike, now waits its turn in one queue: the
// count at once no longer grows with the sessions, and every session is still resumed.
import assert from "node:assert/strict";
import test from "node:test";
import { createRestartResumeQueue } from "../../packages/vibe64-terminals/src/server/restartResumeQueue.js";

const EARLIER_RUN = "00000000-0000-4000-8000-000000000001";
const THIS_RUN = "00000000-0000-4000-8000-000000000002";

/** One event-loop turn: every preparation that can start has started. */
const settle = () => new Promise(resolve => setImmediate(resolve));

/** A Main chat request at work, sent by the server run named. */
const workingRequest = (sessionId, serverRunId) => JSON.stringify({
  status: "working", delivery: "accepted", messageId: `keep-working-${sessionId}`, serverRunId
});

/**
 * Sessions whose Main chat the earlier server left at work, and a stand-in for `ensureAgentSession` whose every
 * preparation waits until the test finishes it, as a resume waits for its AI to start. Finishing one resumes its turn
 * in this server run, as the resume's delivery records it.
 * @param {string[]} sessionIds
 */
function restartedSessions(sessionIds) {
  const sessions = new Map(sessionIds.map(sessionId => [sessionId, {
    sessionId,
    agentRuns: [],
    metadata: { assistant_routing_request: workingRequest(sessionId, EARLIER_RUN) }
  }]));
  const running = [];
  const prepared = [];
  let mostAtOnce = 0;
  const ensureAgentSession = sessionId => new Promise((resolve, reject) => {
    running.push({
      sessionId,
      finish() {
        sessions.get(sessionId).metadata.assistant_routing_request = workingRequest(sessionId, THIS_RUN);
        prepared.push(sessionId);
        resolve({ ok: true, sessionId });
      },
      /** The preparation fails, as one whose AI cannot start does. */
      fail: reject
    });
    mostAtOnce = Math.max(mostAtOnce, running.length);
  });
  const queued = createRestartResumeQueue({
    assistant: { ensureAgentSession },
    sessionAccess: { sessionContext: async sessionId => ({ runtime: {}, session: structuredClone(sessions.get(sessionId)) }) },
    serverRun: { id: THIS_RUN }
  });
  return {
    sessions,
    running,
    prepared,
    get mostAtOnce() { return mostAtOnce; },
    ensureAgentSession: queued,
    /** Finishes the oldest preparation still running. */
    finishOne() {
      running.shift().finish();
    }
  };
}

/**
 * The restart: recovery prepares each session in turn while a browser that has every one of them open reconnects
 * and prepares them all at once. Preparations are finished one by one, as their AIs start, until all are done.
 */
async function restartWith(count) {
  const sessionIds = Array.from({ length: count }, (_, index) => `s${String(index + 1).padStart(3, "0")}`);
  const restart = restartedSessions(sessionIds);
  const recovery = (async () => {
    for (const sessionId of sessionIds) await restart.ensureAgentSession(sessionId, {});
  })();
  const page = Promise.all(sessionIds.map(sessionId => restart.ensureAgentSession(sessionId, { vibe64User: { username: "owner" } })));
  let done = false;
  const all = Promise.all([recovery, page]).then(([, answers]) => {
    done = true;
    return answers;
  });
  for (let idle = 0; !done; await settle()) {
    if (restart.running.length) {
      restart.finishOne();
      idle = 0;
    } else {
      assert.ok((idle += 1) < 10, "a preparation waits for nothing that is running");
    }
  }
  const answers = await all;
  return {
    mostAtOnce: restart.mostAtOnce,
    // Each preparation answered its caller, and every session's turn now runs on this server.
    answered: answers.every(answer => answer?.ok === true),
    resumed: sessionIds.every(sessionId => JSON.parse(restart.sessions.get(sessionId).metadata.assistant_routing_request).serverRunId === THIS_RUN),
    preparations: restart.prepared.length
  };
}

test("after a restart, the sessions left at work are prepared one at a time whatever their number, and every one is resumed", async () => {
  const small = await restartWith(3);
  const large = await restartWith(12);
  assert.deepEqual(
    { small: small.mostAtOnce, large: large.mostAtOnce },
    { small: 1, large: 1 },
    "the resumes starting at once do not grow with the sessions"
  );
  for (const [size, result] of [[3, small], [12, large]]) {
    assert.equal(result.answered, true, `every caller is answered (${size} sessions)`);
    assert.equal(result.resumed, true, `every session is resumed (${size} sessions)`);
    // Recovery's and the page's preparation of each session both ran: nothing was dropped.
    assert.equal(result.preparations, 2 * size, `every preparation ran (${size} sessions)`);
  }
});

test("a session this server has sent since prepares at once, while the sessions left at work wait their turn", async () => {
  const restart = restartedSessions(["left", "also-left", "current"]);
  restart.sessions.get("current").metadata.assistant_routing_request = workingRequest("current", THIS_RUN);
  const left = restart.ensureAgentSession("left", {});
  const alsoLeft = restart.ensureAgentSession("also-left", {});
  await settle();
  assert.deepEqual(restart.running.map(run => run.sessionId), ["left"], "the second one left at work waits its turn");
  const current = restart.ensureAgentSession("current", {});
  await settle();
  assert.deepEqual(restart.running.map(run => run.sessionId), ["left", "current"], "the current one does not wait");
  restart.running.splice(1, 1)[0].finish();
  await current;
  restart.finishOne();
  await left;
  await settle();
  assert.deepEqual(restart.running.map(run => run.sessionId), ["also-left"], "the next one left at work goes once the first ends");
  restart.finishOne();
  await alsoLeft;
});

test("a preparation that fails ends its turn in the queue, and the next session's goes on", async () => {
  const restart = restartedSessions(["fails", "next"]);
  const failing = restart.ensureAgentSession("fails", {});
  const next = restart.ensureAgentSession("next", {});
  await settle();
  assert.deepEqual(restart.running.map(run => run.sessionId), ["fails"]);
  restart.running.shift().fail(Object.assign(new Error("Claude could not start."), { code: "vibe64_test_start_failed" }));
  await assert.rejects(failing, { code: "vibe64_test_start_failed" }, "its caller gets the failure");
  await settle();
  assert.deepEqual(restart.running.map(run => run.sessionId), ["next"]);
  restart.finishOne();
  assert.deepEqual(await next, { ok: true, sessionId: "next" });
});
