// After a release restarts the editor, every session whose Main chat was at work is resumed. Restart recovery goes
// through them one at a time, but a browser that reconnects prepares each session it has open (the page's
// POST .../agent-session) all at once, so with many such sessions open every one of their AIs started in the same
// second, beside recovery's own. Measured on a test host with the real terminals service and a synthetic Claude, a
// browser with every session open started 5 of 5, 20 of 20 and 50 of 50 resumes within one second. Each preparation of
// a session an earlier server left at work, recovery's and the page's alike, now waits its turn, two at a time, with
// the session the person has on screen first: the count at once no longer grows with the sessions, the person's own
// session does not wait behind the others, and every session is still resumed.
import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createHeldAgentSessionPreparation } from "../../packages/vibe64-terminals/src/server/heldAgentSessionPreparation.js";
import { createRestartResumeQueue } from "../../packages/vibe64-terminals/src/server/restartResumeQueue.js";

const EARLIER_RUN = "00000000-0000-4000-8000-000000000001";
const THIS_RUN = "00000000-0000-4000-8000-000000000002";
const PAGE = { vibe64User: { username: "owner" } };

/** One event-loop turn: every preparation that can start has started. */
const settle = () => new Promise(resolve => setImmediate(resolve));

/** A Main chat request at work, sent by the server run named. */
const workingRequest = (sessionId, serverRunId) => JSON.stringify({
  status: "working", delivery: "accepted", messageId: `keep-working-${sessionId}`, serverRunId
});

/** `count` session ids, s001 onwards. */
const sessionIdsOf = count => Array.from({ length: count }, (_, index) => `s${String(index + 1).padStart(3, "0")}`);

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
  const started = [];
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
    started.push(sessionId);
    mostAtOnce = Math.max(mostAtOnce, running.length);
  });
  const queue = createRestartResumeQueue({
    assistant: { ensureAgentSession },
    sessionAccess: { sessionContext: async sessionId => ({ runtime: {}, session: structuredClone(sessions.get(sessionId)) }) },
    serverRun: { id: THIS_RUN }
  });
  return {
    sessions,
    running,
    started,
    prepared,
    get mostAtOnce() { return mostAtOnce; },
    ensureAgentSession: queue.ensureAgentSession,
    putFirst: queue.putFirst,
    /** The sessions whose preparation is running now. */
    runningIds: () => running.map(run => run.sessionId),
    /** Finishes the oldest preparation still running. */
    finishOne() {
      running.shift().finish();
    }
  };
}

/**
 * The restart: recovery prepares each session in turn while a browser that has every one of them open reconnects
 * and prepares them all at once, the last of them the one on screen. Preparations are finished one by one, as their
 * AIs start, until all are done.
 */
async function restartWith(count) {
  const sessionIds = sessionIdsOf(count);
  const onScreen = sessionIds.at(-1);
  const restart = restartedSessions(sessionIds);
  const recovery = (async () => {
    for (const sessionId of sessionIds) await restart.ensureAgentSession(sessionId, {});
  })();
  const page = Promise.all(sessionIds.map(sessionId => restart.ensureAgentSession(
    sessionId,
    sessionId === onScreen ? { ...PAGE, onScreen: true } : PAGE
  )));
  let done = false;
  const all = Promise.all([recovery, page]).then(([, answers]) => {
    done = true;
    return answers;
  });
  await settle();
  // What started before a turn came free: recovery's first session and the page's, which came before the one on screen.
  const startedAtOnce = restart.started.length;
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
    firstInTurn: restart.started[startedAtOnce] === onScreen,
    // Each preparation answered its caller, and every session's turn now runs on this server.
    answered: answers.every(answer => answer?.ok === true),
    resumed: sessionIds.every(sessionId => JSON.parse(restart.sessions.get(sessionId).metadata.assistant_routing_request).serverRunId === THIS_RUN),
    preparations: restart.prepared.length
  };
}

test("after a restart, two of the sessions left at work are prepared at once whatever their number, the one on screen first, and every one is resumed", async () => {
  const small = await restartWith(3);
  const large = await restartWith(12);
  // The resumes running at once do not grow with the sessions, and the session on screen is the first to start once
  // a turn is free, though the page asked for it last.
  assert.deepEqual(
    { small: { atOnce: small.mostAtOnce, onScreenFirst: small.firstInTurn }, large: { atOnce: large.mostAtOnce, onScreenFirst: large.firstInTurn } },
    { small: { atOnce: 2, onScreenFirst: true }, large: { atOnce: 2, onScreenFirst: true } }
  );
  for (const [size, result] of [[3, small], [12, large]]) {
    assert.equal(result.answered, true, `every caller is answered (${size} sessions)`);
    assert.equal(result.resumed, true, `every session is resumed (${size} sessions)`);
    // Recovery's and the page's preparation of each session both ran: nothing was dropped.
    assert.equal(result.preparations, 2 * size, `every preparation ran (${size} sessions)`);
  }
});

test("a session this server has sent since prepares at once, while the sessions left at work wait their turn", async () => {
  const restart = restartedSessions(["left", "also-left", "third-left", "current"]);
  restart.sessions.get("current").metadata.assistant_routing_request = workingRequest("current", THIS_RUN);
  const left = ["left", "also-left", "third-left"].map(sessionId => restart.ensureAgentSession(sessionId, {}));
  await settle();
  assert.deepEqual(restart.runningIds(), ["left", "also-left"], "the third one left at work waits its turn");
  const current = restart.ensureAgentSession("current", {});
  await settle();
  assert.deepEqual(restart.runningIds(), ["left", "also-left", "current"], "the current one does not wait");
  restart.running.splice(2, 1)[0].finish();
  await current;
  await settle();
  assert.deepEqual(restart.runningIds(), ["left", "also-left"], "the current one took no turn");
  restart.finishOne();
  await left[0];
  await settle();
  assert.deepEqual(restart.runningIds(), ["also-left", "third-left"], "the next one left at work goes once one ends");
  restart.finishOne();
  restart.finishOne();
  await Promise.all(left);
});

test("a session the person switches to while it waits its turn goes next", async () => {
  const restart = restartedSessions(sessionIdsOf(4));
  const preparations = sessionIdsOf(4).map(sessionId => restart.ensureAgentSession(sessionId, PAGE));
  await settle();
  assert.deepEqual(restart.runningIds(), ["s001", "s002"]);
  restart.putFirst("s004");
  restart.finishOne();
  await settle();
  assert.deepEqual(restart.runningIds(), ["s002", "s004"], "the session now on screen goes before the one asked earlier");
  while (restart.running.length) {
    restart.finishOne();
    await settle();
  }
  await Promise.all(preparations);
});

test("the page's preparation of the session on screen puts it first, also when it joins one already under way", async () => {
  const putFirst = [];
  const prepare = createHeldAgentSessionPreparation({
    ensureAgentSession: async sessionId => ({ ok: true, sessionId }),
    putFirst: sessionId => putFirst.push(sessionId),
    logger: silentLogger
  });
  assert.deepEqual(await prepare("hidden", PAGE), { ok: true, sessionId: "hidden" });
  assert.deepEqual(await prepare("shown", { ...PAGE, onScreen: true }), { ok: true, sessionId: "shown" });
  assert.deepEqual(putFirst, ["shown"], "only the session on screen is put first");
});

test("a preparation that fails ends its turn, and the next session's goes on", async () => {
  const restart = restartedSessions(["fails", "other", "next"]);
  const [failing, other, next] = ["fails", "other", "next"].map(sessionId => restart.ensureAgentSession(sessionId, {}));
  await settle();
  assert.deepEqual(restart.runningIds(), ["fails", "other"]);
  restart.running.shift().fail(Object.assign(new Error("Claude could not start."), { code: "vibe64_test_start_failed" }));
  await assert.rejects(failing, { code: "vibe64_test_start_failed" }, "its caller gets the failure");
  await settle();
  assert.deepEqual(restart.runningIds(), ["other", "next"]);
  restart.finishOne();
  restart.finishOne();
  assert.deepEqual(await other, { ok: true, sessionId: "other" });
  assert.deepEqual(await next, { ok: true, sessionId: "next" });
});
