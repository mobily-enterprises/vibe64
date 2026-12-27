import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture } from "../fixtures/assistantRouting.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { readFixChecks } from "../../packages/vibe64-terminals/src/server/passCheckWake.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// F52 (26 Dec 2026): a pass's final check went check-stale ("the code changed while the final check ran: your next
// message runs it on the new code"), and the pass sat idle 25 minutes waiting for a person, nothing in its chat. A stale
// final check of an open pass run never waits silently: once the session's tree is quiet Vibe64 runs it again by itself,
// saying so in the chat; where it can't, it carries the pass on once, saying why.

const PASS_REQUEST = { messageId: "pass-1", message: "Security pass the whole app.", genesisTask: "security-pass", submissionKind: "send" };
const FILES = ["src/a.js"];
const PASSED = Object.freeze({ command: "npm run verify", counts: { passed: 3, failed: 0 }, exit: 0, runId: "whole-passed" });
const RERUN_NOTICE = "The code changed while the final check ran; Vibe64 runs it again on the new code.";

/**
 * A Senior chat with a session source whose pass run is read, fixed and proven, and a host check runner whose whole
 * Verification passes, running `duringNextRun` (once) while it runs: the code changing under the check.
 */
async function staleFixture(t, { quietMs = 20, boundMs = 60_000 } = {}) {
  const genesis = createFakeGenesisPassRun({ files: FILES, titles: { "security-pass": "Security pass" } });
  const runs = [];
  const runner = { duringNextRun: null };
  const checkRunner = {
    runWhole: async () => {
      runs.push(Date.now());
      const during = runner.duringNextRun;
      runner.duringNextRun = null;
      await during?.();
      return PASSED;
    }
  };
  const f = await fixture(t, { mode: "senior" }, {
    readyPlan: false, source: true, passRun: genesis, checkRunner, passStaleTiming: { quietMs, boundMs }
  });
  genesis.head = await f.source.head();
  await f.service.send("session-1", PASS_REQUEST, f.context);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const { n } = await genesis.fixAdd(f.context, { summary: "Check the owner on delete", tests: ["tests/a.test.js"], files: FILES });
  const commit = await f.source.commit("Check the owner on delete");
  genesis.head = commit;
  await genesis.fixCheck(f.context, { n, commit, red: { exit: 1, ref: "red-1" }, green: { exit: 0, ref: "green-1" } });
  // The pass's implementation reports it finished: Vibe64 writes fixed and sends its Review and Deslop.
  await finish(f, "complete");
  return { f, genesis, runs, runner, store: f.context.runtime.store };
}

/** Waits for what the routing does after its lock, failing with `what` after `ms`. */
async function until(condition, what, { ms = 5000 } = {}) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);
const finished = (genesis) => genesis.sessions.get("session-1").done.length === 1;
const verifiedSteps = (genesis) => genesis.calls.filter(([name, input]) => name === "step" && input.step === "verified");
const carryOns = (f) => f.sends.filter((send) => send.input.message.includes("Vibe64 couldn't run the check again by itself"));

test("a pass's final check that goes stale runs again by itself once the tree is quiet, saying so, with no message", async (t) => {
  const { f, genesis, runs, runner, store } = await staleFixture(t);
  const sent = f.sends.length;
  // A helper writes a file while the check runs: the tree it ran on is no longer the session's.
  runner.duringNextRun = () => writeFile(path.join(f.source.source, "notes.txt"), "a helper's note\n");
  await finish(f, "complete");
  await until(() => finished(genesis), "the pass finished after Vibe64 ran its check again");
  assert.equal(runs.length, 2, "the check ran twice: the stale run and one automatic run again");
  assert.equal(verifiedSteps(genesis).length, 1, "only the run again on the new code counts");
  assert.equal(noticeTexts(f).filter((text) => text === RERUN_NOTICE).length, 1, "the chat says why the check runs again");
  assert.equal(f.sends.length, sent, "nothing was sent: no carry-on, no message of the person's");
  assert.equal((await readFixChecks(store, "session-1")).stale, null, "the staleness is taken");
  await settle(100);
  assert.equal(runs.length, 2, "never a second automatic run");
});

test("a stale pass check that can't run again carries the pass on exactly once, saying why", async (t) => {
  const { f, genesis, runs, runner, store } = await staleFixture(t);
  const sent = f.sends.length;
  const { passRun: run } = f.state();
  // The code moves on while the check runs: a new commit, so the run's Review no longer counts at HEAD.
  runner.duringNextRun = async () => { genesis.head = await f.source.commit("More work during the check"); };
  await finish(f, "complete");
  await until(() => carryOns(f).length === 1, "Vibe64 carried the pass on");
  await settle(100);
  assert.equal(carryOns(f).length, 1, "exactly one carry-on");
  assert.equal(f.sends.length, sent + 1);
  assert.equal(runs.length, 1, "the check didn't run again: Genesis needs the Review at the new commit first");
  const message = carryOns(f)[0].input.message;
  assert.match(message, /needs its Review and Deslop at the current commit first/u, message);
  assert.match(message, /Continue Security pass/u, message);
  assert.ok(noticeTexts(f).some((text) => text.startsWith("The code changed while the final check ran, and Vibe64 couldn't run it again: ") &&
    text.endsWith("Vibe64 carries Security pass on.")), noticeTexts(f).join("\n"));
  const state = f.state();
  assert.notEqual(state.messageId, "pass-1", "the carry-on is the pass's next request");
  assert.equal(state.passRun.runId, run.runId, "it carries the same run on");
  assert.equal(state.task, "security-pass");
  assert.equal((await readFixChecks(store, "session-1")).stale, null);
  assert.ok(!verifiedSteps(genesis).length);
});

test("a stale pass check that never gets a quiet tree within its bound carries the pass on once", async (t) => {
  const { f, runs, runner } = await staleFixture(t, { quietMs: 30, boundMs: 150 });
  let writes = 0;
  const keepWriting = setInterval(() => { writes += 1; void writeFile(path.join(f.source.source, "notes.txt"), `note ${writes}\n`); }, 10);
  t.after(() => clearInterval(keepWriting));
  runner.duringNextRun = () => writeFile(path.join(f.source.source, "notes.txt"), "a helper's note\n");
  await finish(f, "complete");
  await until(() => carryOns(f).length === 1, "Vibe64 carried the pass on");
  clearInterval(keepWriting);
  await settle(100);
  assert.equal(carryOns(f).length, 1);
  assert.equal(runs.length, 1, "the check never ran on a tree that kept changing");
  assert.match(carryOns(f)[0].input.message, /the code kept changing for 0\.15 seconds, so the check never had a quiet tree to run on/u);
});

test("a person's message after the staleness comes first: nothing runs again and nothing is carried on", async (t) => {
  const { f, runs, runner, store } = await staleFixture(t, { quietMs: 300 });
  runner.duringNextRun = () => writeFile(path.join(f.source.source, "notes.txt"), "a helper's note\n");
  await finish(f, "complete");
  await until(async () => Boolean((await readFixChecks(store, "session-1")).stale), "the staleness is recorded");
  await f.service.send("session-1", { messageId: "carry-1", message: "Go on with the pass.", submissionKind: "send" }, f.context);
  assert.equal(f.state().messageId, "carry-1");
  await until(async () => !(await readFixChecks(store, "session-1")).stale, "the staleness went", { ms: 3000 });
  await settle(400);
  assert.equal(runs.length, 1);
  assert.equal(carryOns(f).length, 0);
  assert.ok(!noticeTexts(f).includes(RERUN_NOTICE));
});

test("two editors serving the session run a stale pass check again only once", async (t) => {
  const { f, genesis, runs, runner, store } = await staleFixture(t, { quietMs: 150 });
  runner.duringNextRun = () => writeFile(path.join(f.source.source, "notes.txt"), "a helper's note\n");
  await finish(f, "complete");
  await until(async () => Boolean((await readFixChecks(store, "session-1")).stale), "the staleness is recorded");
  // Another editor on the same store reconciles the chat (as after a restart): it follows the staleness too.
  const other = f.restart();
  t.after(() => other.close());
  await other.reconcile("session-1", f.context);
  await until(() => finished(genesis), "the pass finished after its check ran again");
  await settle(400);
  assert.equal(runs.length, 2, "one automatic run again, whichever editor took it");
  assert.equal(noticeTexts(f).filter((text) => text === RERUN_NOTICE).length, 1);
  assert.equal(verifiedSteps(genesis).length, 1);
});
