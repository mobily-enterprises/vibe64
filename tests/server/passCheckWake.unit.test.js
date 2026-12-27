import assert from "node:assert/strict";
import test from "node:test";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { until } from "../fixtures/assistantPlanFlow.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";
import { createAgentPassCommand } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { passWaitsForFixChecks, readFixChecks } from "../../packages/vibe64-terminals/src/server/passCheckWake.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";

// F47 (26 Dec 2026): a Security pass's turn ended with the outcome wait, "Waiting for: a free test-machine slot for the
// fix checks of findings 30 and 31". Vibe64 ran those checks; they finished and the ledger showed 31/31 proven, but
// nothing woke the pass: it sat idle 1 h 50 min until the person sent a message. A pass whose turn waits on fix checks
// Vibe64 runs is carried on once, as the person's message carries an open pass on, once every one of them has ended.

const PASS_REQUEST = { messageId: "pass-1", message: "Security pass the whole app.", genesisTask: "security-pass", submissionKind: "send" };
const WAITS_FOR = "a free test-machine slot for the fix checks of findings 30 and 31";
const PROVEN = (n) => ({ result: { n, state: "proven", red: { exit: 1, ref: `red-${n}` }, green: { exit: 0, ref: `green-${n}` } } });
const end = (state) => ({ payload: { agentRun: { active: false, state: "completed", providerTurnId: state.turnId } } });

/** A Senior chat whose pass request runs, with this editor's run `serverRun` (none by default). */
async function passFixture(t, options = {}) {
  const genesis = createFakeGenesisPassRun({ titles: { "security-pass": "Security pass" } });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: genesis, ...options });
  await f.service.send("session-1", PASS_REQUEST, f.context);
  return { f, genesis, store: f.context.runtime.store };
}

/** The pass request's turn reports it waits, as the AI did, and ends. */
async function waitAndEnd(f) {
  await reportOutcome(f, "wait", { waitsFor: WAITS_FOR });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
}

const startCheck = (f, store, n, extra = {}) => f.service.passFixCheckStarted("session-1", store, { n, commit: `${n}`.repeat(12), answerByMs: 60_000, ...extra });
const endCheck = async (f, store, id, outcome) => (await f.service.passFixCheckEnded("session-1", store, id, outcome)).wake;
const carryOns = (f) => f.sends.filter((send) => send.input.message.includes("The fix checks your last turn waited for have finished"));

test("a pass turn that waits on two fix checks is carried on once both have ended, never after one, its note giving each result", async (t) => {
  const { f, store } = await passFixture(t);
  const { passRun: run, submittedBy } = f.state();
  const first = await startCheck(f, store, 30);
  const second = await startCheck(f, store, 31);
  await waitAndEnd(f);
  assert.equal(f.sends.length, 1, "the wait itself sends nothing");
  assert.deepEqual((await readFixChecks(store, "session-1")).wake?.checks, [first, second], "the wait names both running checks");

  await endCheck(f, store, first, PROVEN(30));
  assert.equal(f.sends.length, 1, "one check of two ended: nothing is carried on");
  const failure = Object.assign(new Error("Finding 31's tests fail at the fix: npm test exited 1 (check green-31)."),
    { code: "vibe64_pass_fix_not_green", details: { ref: "green-31" } });
  await endCheck(f, store, second, { error: failure });
  assert.equal(f.sends.length, 2, "both ended: one carry-on");
  const sent = f.sends.at(-1).input.message;
  assert.ok(sent.includes("Finding 30 at 303030303030: proven; before the fix its tests exited 1 (check red-30), at it 0 (check green-30)."), sent);
  assert.ok(sent.includes("Finding 31 at 313131313131: not proven: Finding 31's tests fail at the fix: npm test exited 1 (check green-31). (check green-31)"), sent);
  assert.ok(sent.includes("Continue Security pass"), sent);
  // The carry-on is the pass's next request, carrying the same run on, as the person it waited for.
  const state = f.state();
  assert.notEqual(state.messageId, "pass-1");
  assert.deepEqual([state.task, state.passRun, state.planInvolved, state.workPlan, state.reviewsPlan], ["security-pass", run, false, null, false]);
  assert.deepEqual(state.submittedBy, submittedBy);
  assert.ok([...f.notices.values()].some((turn) => turn.system.text === "The fix checks Security pass waited for have finished: Vibe64 carries it on."));
  assert.equal((await readFixChecks(store, "session-1")).wake, null, "the wait is taken");

  // A later end of a check carries nothing on again.
  await endCheck(f, store, second, PROVEN(31));
  assert.equal(f.sends.length, 2, "exactly one carry-on");
});

test("a wait with every check answered, or none run, records no wait and carries nothing on", async (t) => {
  const { f, store } = await passFixture(t);
  const answered = await startCheck(f, store, 30);
  await endCheck(f, store, answered, PROVEN(30));
  await waitAndEnd(f);
  assert.equal((await readFixChecks(store, "session-1")).wake, null);
  assert.equal(f.sends.length, 1);
});

test("a check that ended after its command stopped waiting is waited for too: its answer never reached the AI", async (t) => {
  const { f, store } = await passFixture(t);
  const late = await startCheck(f, store, 30, { answerByMs: 1 });
  const { answerBy } = (await readFixChecks(store, "session-1")).checks.find((check) => check.id === late);
  while (Date.now() <= answerBy) await new Promise((resolve) => setImmediate(resolve)); // its command stopped waiting
  await endCheck(f, store, late, PROVEN(30));
  await waitAndEnd(f);
  assert.equal(carryOns(f).length, 1, "carried on at once, at the turn's end");
  assert.ok(carryOns(f)[0].input.message.includes("Finding 30 at 303030303030: proven"));
});

test("no carry-on when the person carried the pass on first, nor when the run is no longer open", async (t) => {
  const { f, store } = await passFixture(t);
  const id = await startCheck(f, store, 30);
  await waitAndEnd(f);
  await f.service.send("session-1", { messageId: "carry-1", message: "Go on with the pass.", submissionKind: "send" }, f.context);
  assert.equal(f.state().messageId, "carry-1", "the person's message carried the pass on");
  assert.equal(f.sends.length, 2);
  await endCheck(f, store, id, PROVEN(30));
  assert.equal(f.sends.length, 2, "nothing more is sent");
  assert.equal(carryOns(f).length, 0);
  assert.equal((await readFixChecks(store, "session-1")).wake, null, "the wait went");

  const abandoned = await passFixture(t);
  const check = await startCheck(abandoned.f, abandoned.store, 30);
  await waitAndEnd(abandoned.f);
  await abandoned.genesis.abandon(abandoned.f.context, { pass: "security-pass", reason: "The person stopped it." });
  await endCheck(abandoned.f, abandoned.store, check, PROVEN(30));
  assert.equal(carryOns(abandoned.f).length, 0, "an abandoned run is carried on by nothing");
  assert.equal((await readFixChecks(abandoned.store, "session-1")).wake, null);
});

test("the wait is durable: after a restart a check its editor left ends as interrupted, and one another editor runs is still waited for", async (t) => {
  // This editor's run is "run-now"; "run-other" is another editor still running; "run-before" ended with the restart.
  const serverRun = { ...NO_SERVER_RUN, id: "run-now", isRunning: async (id) => id === "run-other" };
  const { f, store } = await passFixture(t, { serverRun });
  const orphan = await startCheck(f, store, 30);
  const elsewhere = await startCheck(f, store, 31);
  await waitAndEnd(f);
  // As the record reads after the restart: the store kept it, each check naming the editor that ran it.
  const kept = JSON.parse(f.metadata.pass_fix_checks);
  kept.checks = kept.checks.map((check) => ({ ...check, serverRunId: check.id === orphan ? "run-before" : "run-other" }));
  f.metadata.pass_fix_checks = JSON.stringify(kept);

  // The chat's reconcile after the restart ends the orphan; the other editor's check still runs, so nothing is sent.
  await f.service.reconcile("session-1", f.context);
  const after = await readFixChecks(store, "session-1");
  assert.deepEqual(after.checks.find((check) => check.id === orphan).result, { interrupted: true, reason: "the editor running it stopped" });
  assert.ok(after.wake, "still waiting for the other editor's check");
  assert.equal(f.sends.length, 1);

  // The other editor ends its check through the same record: one carry-on, naming both.
  await endCheck(f, store, elsewhere, PROVEN(31));
  assert.equal(carryOns(f).length, 1);
  const sent = carryOns(f)[0].input.message;
  assert.ok(sent.includes("Finding 30 at 303030303030: its check didn't finish (the editor running it stopped): run vibe64-helper pass fix check 30 again."), sent);
  assert.ok(sent.includes("Finding 31 at 313131313131: proven"), sent);
});

test("vibe64-helper pass fix check records its start and its end, a refusal too, whoever waits for it", async () => {
  const events = [];
  const store = { readSession: async () => ({ metadata: {} }) };
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot: "/nowhere", descriptor: {} }),
    coverageFor: async () => ({}),
    ledgerChanged: () => {},
    passRun: { status: async () => ({ run: null }) },
    fixChecks: {
      started: async (sessionId, given, check) => { events.push(["started", sessionId, given === store, check]); return "check-1"; },
      ended: async (sessionId, given, id, outcome) => { events.push(["ended", sessionId, given === store, id, outcome.error?.code]); return { wake: null }; }
    }
  });
  await assert.rejects(command("session-1", { args: ["fix", "check", "30", "--commit", "abc1234"] }), { code: "vibe64_pass_run_none" });
  assert.equal(events.length, 2);
  const [started, ended] = events;
  assert.deepEqual(started.slice(0, 3), ["started", "session-1", true]);
  assert.equal(started[3].n, 30);
  assert.equal(started[3].commit, "abc1234");
  assert.ok(started[3].answerByMs > 0, "it names when its command stops waiting");
  assert.deepEqual(ended, ["ended", "session-1", true, "check-1", "vibe64_pass_run_none"]);
});

// F68 (27 Dec 2026): after a hot patch restarted the editor, a UX pass found its 128 queued fix checks gone and a Data
// pass lost its proof batch: each check's run died with the editor that ran it, and the AI's waiting `vibe64-helper
// pass fix check` calls died with the interrupted turn, so nothing ran them again or recorded their results.
const RUN_BEFORE = { ...NO_SERVER_RUN, id: "run-1" };
// The editor after run-1, which stopped in order (a hot patch's restart) or crashed.
const nextRun = (cause) => ({
  ...NO_SERVER_RUN, id: "run-2", isRunning: async () => false,
  endOf: async (id) => (id === "run-1" ? { cause, at: "2026-12-27T10:00:00.000Z" } : null)
});
/** The next editor's routing, whose fix checks run again answer `answer` once `gate` resolves; `asked` lists each run. */
function restartedWithFixChecks(f, cause, { gate = Promise.resolve(), answer = (check) => PROVEN(check.n).result } = {}) {
  const asked = [];
  const routing = f.restart({
    serverRun: nextRun(cause),
    resumeFixCheck: async (_context, check) => {
      asked.push(check);
      await gate;
      return answer(check);
    }
  });
  return { routing, asked };
}

test("after an orderly restart, a fix check its editor left unended runs again on the next editor, once, records its result, and carries on the pass that waited", async (t) => {
  const { f, store } = await passFixture(t, { serverRun: RUN_BEFORE });
  const left = await startCheck(f, store, 30);
  await waitAndEnd(f);
  const gate = Promise.withResolvers();
  const { routing, asked } = restartedWithFixChecks(f, "restart", { gate: gate.promise });
  await routing.reconcile("session-1", f.context);
  await until(() => asked.length === 1, "the fix check to run again");
  assert.deepEqual(asked, [{ n: 30, commit: "30".repeat(12) }]);
  const resumed = (await readFixChecks(store, "session-1")).checks.find((check) => check.id === left);
  assert.equal(resumed.serverRunId, "run-2", "the next editor runs it now");
  assert.equal(resumed.endedAt, undefined, "still running: no wait outlives it, none ends it early");
  await routing.reconcile("session-1", f.context);
  assert.equal(asked.length, 1, "another look runs it no second time");
  assert.equal(carryOns(f).length, 0);

  gate.resolve();
  await until(() => carryOns(f).length === 1, "the pass to be carried on");
  const sent = carryOns(f)[0].input.message;
  assert.ok(sent.includes("Finding 30 at 303030303030: proven; before the fix its tests exited 1 (check red-30), at it 0 (check green-30)."), sent);
  assert.deepEqual((await readFixChecks(store, "session-1")).wake, null);
});

test("a fix check whose turn the restart cut, no wait recorded, still runs again and records its result", async (t) => {
  const { f, store } = await passFixture(t, { serverRun: RUN_BEFORE });
  const left = await startCheck(f, store, 31);
  assert.equal(passWaitsForFixChecks({ metadata: f.metadata }), true, "the restart's recovery visits the session for it");
  const { routing, asked } = restartedWithFixChecks(f, "update");
  await routing.reconcile("session-1", f.context);
  await until(async () => Boolean((await readFixChecks(store, "session-1")).checks.find((check) => check.id === left)?.endedAt),
    "the fix check run again to end");
  assert.deepEqual(asked, [{ n: 31, commit: "31".repeat(12) }]);
  const ended = (await readFixChecks(store, "session-1")).checks.find((check) => check.id === left);
  assert.deepEqual(ended.result, { state: "proven", red: { exit: 1, ref: "red-31" }, green: { exit: 0, ref: "green-31" } });
  assert.ok(ended.resumedAt, "run again after the restart: its answer never reached the AI");

  // Its answer never reached the AI, so the pass turn that then waits, on the next editor, is carried on, naming it.
  await waitAndEnd({ ...f, service: routing });
  await until(() => carryOns(f).length === 1, "the pass to be carried on");
  assert.ok(carryOns(f)[0].input.message.includes("Finding 31 at 313131313131: proven"), carryOns(f)[0].input.message);
});

test("after a crash a fix check its editor left is never run again by itself: it ends interrupted, and the pass is told why", async (t) => {
  const { f, store } = await passFixture(t, { serverRun: RUN_BEFORE });
  await startCheck(f, store, 30);
  await waitAndEnd(f);
  const { routing, asked } = restartedWithFixChecks(f, "crash");
  await routing.reconcile("session-1", f.context);
  await until(() => carryOns(f).length === 1, "the pass to be carried on");
  assert.deepEqual(asked, [], "a check that may have crashed the editor never reruns itself");
  assert.deepEqual((await readFixChecks(store, "session-1")).checks, [], "the checks the carry-on reported go with it");
  const sent = carryOns(f)[0].input.message;
  assert.ok(sent.includes("Finding 30 at 303030303030: its check didn't finish (the editor running it stopped unexpectedly, so Vibe64 "
    + "doesn't run it again by itself): run vibe64-helper pass fix check 30 again."), sent);
});
