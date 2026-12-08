import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { __testables, readPlanState, readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { end, finish, implement, implementAndReview, planWith, tickItems, completePlan } from "../fixtures/assistantPlanFlow.js";

// The simple plan machine (owner, 7 Dec 2026: "A failure in the tests should stop things, with the correct message,
// and then the retry is up to the user"): Building (its Review and Deslop last) → Checking → Done, or Stopped with one
// message. The final check stops at its first failing part; nothing happens after a stop until Fix it or Retry; a
// person's message while the plan builds or checks is never refused: it stops the plan and goes to the AI.

/** The host's check runner, whose whole runs answer `answers` in turn; `hold` keeps the next whole run going. */
function hostRunner(...answers) {
  const calls = { whole: 0, named: 0, requests: [] };
  let held = null;
  return {
    calls,
    hold() {
      const gate = { started: Promise.withResolvers(), answer: Promise.withResolvers() };
      held = gate;
      return { started: gate.started.promise, answer: (value) => gate.answer.resolve(value) };
    },
    async runWhole(request) {
      calls.whole += 1;
      calls.requests.push(request);
      if (held) {
        const gate = held;
        held = null;
        gate.started.resolve();
        return gate.answer.promise;
      }
      return answers[Math.min(calls.whole, answers.length) - 1];
    },
    async runNamedFiles({ runArgv }) {
      calls.named += 1;
      return { command: runArgv.join(" "), counts: null, exit: 0, runId: `named-${calls.named}`, failedFiles: [] };
    }
  };
}
const PASSED = { command: "npm run lint; npm test", counts: { passed: 3, failed: 0 }, exit: 0, runId: "c-7 c-8",
  parts: [{ label: "lint", command: "npm run lint", exit: 0, runId: "c-7", failedFiles: [] },
    { label: "unit tests", command: "npm test", exit: 0, runId: "c-8", failedFiles: [] }] };
// The host stopped at the first failing part (fail fast): browser tests never ran.
const FAILED = { command: "npm run lint; npm test", counts: { passed: 2, failed: 1 }, exit: 1, runId: "c-7 c-8",
  parts: [{ label: "lint", command: "npm run lint", exit: 0, runId: "c-7", failedFiles: [] },
    { label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"],
      firstLines: ["✖ rejects a blank name", "AssertionError: expected 400, got 200"] }],
  notRun: ["browser tests"] };
const fields = (record, names) => Object.fromEntries(names.map((name) => [name, record?.[name]]));
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
// What Router reads of the chat: the agreed rule it checks for (the fixture's own conversation).
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];

async function checked(t, runner) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implementAndReview(f);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  return f;
}

test("the Review and Deslop runs inside Building, before the final check, which proves the reviewed code", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  assert.equal(runner.calls.whole, 0, "nothing is checked before the Review and Deslop");
  assert.equal((await readPlanState(f.context))?.state, "building");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 1);
  // Done: the plan is archived.
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(await readPlanState(f.context), null);
});

test("the final check stops at its first failing part: the plan is Stopped with one message, its first error lines and its log", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  const planState = await readPlanState(f.context);
  assert.equal(planState.state, "stopped");
  assert.deepEqual(fields(planState.stopped, ["reason", "summary", "stoppedIn", "part", "firstLines", "checkId", "log"]), {
    reason: "check-failed", summary: "unit tests failed", stoppedIn: "checking", part: "unit tests",
    firstLines: ["✖ rejects a blank name", "AssertionError: expected 400, got 200"], checkId: "c-8", log: "vibe64-helper check follow c-8"
  });
  assert.match(planState.stopped.message, /unit tests \(npm test\) exited 1/u);
  assert.match(planState.stopped.message, /Not run: browser tests/u);
  // No item's tests ran again, and nothing went to the AI after the Review and Deslop.
  assert.deepEqual([runner.calls.whole, runner.calls.named, f.sends.length], [1, 0, 2]);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "the plan stays, as its Review and Deslop left it");
  // The plan bar reads the same record.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(current.step.planState.stopped.summary, "unit tests failed");
});

// E80, 8 Dec 2026: Katie's final check stopped at its first failing part (unit tests), with six parts not run, so each
// Fix it found only the next failure and the whole check ran again each time. The final check runs every part and
// reports every failure: the plan stops once, naming each failing part with its files, first lines and log.
test("the plan stops once with every failing part of its final check, each with its files, first lines and log", async (t) => {
  const BOTH = { command: "npm run lint; npm test; npm run test:e2e", counts: { passed: 4, failed: 2 }, exit: 1, runId: "c-7 c-8 c-9",
    parts: [{ label: "lint", command: "npm run lint", exit: 1, runId: "c-7", failedFiles: ["src/form.js"], firstLines: ["src/form.js: 'x' is unused"] },
      { label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"], firstLines: ["✖ rejects a blank name"] },
      { label: "browser tests", command: "npm run test:e2e", exit: 0, runId: "c-9", failedFiles: [] }] };
  const f = await checked(t, hostRunner(BOTH));
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "summary", "part", "firstLines", "checkId"]), {
    reason: "check-failed", summary: "lint and unit tests failed", part: "lint and unit tests",
    firstLines: ["lint:", "src/form.js: 'x' is unused", "unit tests:", "✖ rejects a blank name"], checkId: "c-7"
  });
  for (const said of [/lint \(npm run lint\) exited 1/u, /unit tests \(npm test\) exited 1/u, /src\/form\.js/u, /tests\/form\.test\.js/u,
    /vibe64-helper check follow c-7/u, /vibe64-helper check follow c-8/u]) assert.match(stopped.message, said);
  assert.doesNotMatch(stopped.message, /browser tests/u, "a part that passed is not a failure");
});

test("a check that couldn't run stops the plan too, saying why and naming the part", async (t) => {
  const runner = hostRunner({ refusal: { reason: "check c-9 was lost, so it ended without its tests' exit status", fix: "", part: "unit tests", runId: "c-9" } });
  const f = await checked(t, runner);
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "summary", "stoppedIn", "part", "log"]), {
    reason: "check-not-run", summary: "the final check couldn't run", stoppedIn: "checking", part: "unit tests", log: "vibe64-helper check follow c-9"
  });
  assert.match(stopped.message, /was lost/u);
});

test("nothing happens after a stop until the person's Fix it or Retry", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  const before = { sends: f.sends.length, whole: runner.calls.whole };
  await f.service.reconcile("session-1", f.context);
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  assert.deepEqual({ sends: f.sends.length, whole: runner.calls.whole }, before);
  assert.equal((await readPlanState(f.context)).state, "stopped");
});

test("Fix it goes back to Building, telling the AI what failed; its finished report goes through Review and Deslop to the final check again", async (t) => {
  const runner = hostRunner(FAILED, PASSED);
  const f = await checked(t, runner);
  await f.service.send("session-1", message("fix-1", "Fix what stopped the plan.", { passAction: "fix" }), f.context);
  const sent = f.sends.at(-1);
  assert.equal(sent.selection.modelId, f.assignments.junior.modelId);
  assert.match(sent.input.message, /unit tests \(npm test\) exited 1/u);
  assert.match(sent.input.message, /AssertionError: expected 400, got 200/u);
  assert.match(sent.input.message, /vibe64-helper check follow c-8/u);
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.equal((await readWorkPlan(f.context)).status, "active", "the fix works on the plan again");
  // The fix's finished report: its Review and Deslop again, then the final check.
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview, runner.calls.whole], ["review", true, 1]);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 2);
  assert.equal(await readWorkPlan(f.context), null, "the check passed: Done");
});

test("Retry re-enters the state the plan stopped in: Checking runs the whole final check again", async (t) => {
  const runner = hostRunner(FAILED, PASSED);
  const f = await checked(t, runner);
  // E79: each run names the session's tree, on which the host skips the parts that passed there.
  assert.match(runner.calls.requests[0].tree, /^[a-f0-9]{64}$/u);
  const sends = f.sends.length;
  const answer = await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  assert.equal(answer.verification, "running");
  // The check runs after the delivery lock; wait for its end.
  for (let tries = 0; tries < 100 && await readWorkPlan(f.context); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runner.calls.whole, 2);
  assert.equal(runner.calls.requests[1].tree, runner.calls.requests[0].tree, "the same tree: the host goes on where it stopped");
  assert.equal(f.sends.length, sends, "no AI turn: the host ran the check");
  assert.equal(await readWorkPlan(f.context), null);
});

// E81, 8 Dec 2026 (the owner: "unless the user presses STOP, tests must continue"): a message pauses the AI's work,
// never a running check; only Stop stops a check. The message goes to the AI, the check runs to its end, and its result
// is the plan's: a pass makes it Done, a failure stops it with every failure.
test("a message while the plan checks goes to the AI and the check runs on: its pass makes the plan Done", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  const answer = await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /Also rename the Save button/u);
  assert.equal((await readPlanState(f.context)).state, "checking", "the check goes on");
  assert.equal(runner.calls.requests[0].signal.aborted, false, "the running check is not stopped");
  // 8 Dec 2026 (Katie's plan): the bar stayed at the part running when the message came, "part 2 of 9 (lint)", for the
  // rest of the check. The bar shows the part actually running, whatever messages arrive.
  runner.calls.requests[0].onPart({ label: "database tests", index: 3, count: 9 });
  for (let tries = 0; tries < 100 && (await readPlanState(f.context))?.part?.index !== 3; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual((await readPlanState(f.context)).part, { index: 3, count: 9, label: "database tests" });
  gate.answer(PASSED);
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done: archived");
  assert.equal(f.state().messageId, "m-2", "the message's own request goes on as it was");
  assert.notEqual(f.state().status, "complete", "the plan's end never ends the message's request");
});

// E81: a pass counts for the tree it ran on. Where the message's answer changed the code meanwhile, the plan pauses, and
// Resume runs what the new code needs (E79), never a Done for code the check didn't see.
test("a check that passed while a message's answer changed the code pauses the plan for Resume, never Done", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, source: true });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  await writeFile(path.join(f.source.source, "renamed.txt"), "Save is now Keep\n");
  gate.answer(PASSED);
  await ending;
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "message", stoppedIn: "checking" });
  assert.match((await readPlanState(f.context)).stopped.message, /The code changed while the plan's final check ran: Resume runs it on the new code\./u);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "not archived: no Done for code the check didn't see");
});

test("a check a message ran beside that fails stops the plan with its failure; Stop during a check stops it", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  gate.answer(FAILED);
  await ending;
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn", "part"]),
    { reason: "check-failed", stoppedIn: "checking", part: "unit tests" });

  const stopping = hostRunner(PASSED);
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: stopping });
  await implement(g);
  await tickItems(g);
  await completePlan(g);
  const held = stopping.hold();
  const ended = finish(g, "complete");
  await held.started;
  await g.service.stop("session-1", g.context);
  assert.equal(stopping.calls.requests[0].signal.aborted, true, "Stop stops the check");
  assert.deepEqual(fields((await readPlanState(g.context)).stopped, ["reason", "stoppedIn"]), { reason: "stop", stoppedIn: "checking" });
  held.answer(PASSED);
  await ended;
  assert.equal((await readPlanState(g.context)).state, "stopped", "a check that ends after Stop changes nothing");
});

test("a message while the plan builds is accepted at once: it stops the plan and goes to the AI as a normal request", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "What does item 1 change?"), f.context);
  assert.match(f.sends.at(-1).input.message, /What does item 1 change\?/u);
  assert.equal(f.state().messageId, "m-2");
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "message", stoppedIn: "building" });
  // The message's own turn ends: the plan stays stopped.
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  assert.equal((await readPlanState(f.context)).state, "stopped");
  // Retry at Building: the plan's next turn, its Review and Deslop (every item is built).
  await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal((await readPlanState(f.context)).state, "building");
});

test("the person's Stop stops the plan; the AI asking something, or two turns without progress, stop it too", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "summary", "stoppedIn"]),
    { reason: "stop", summary: "you pressed Stop", stoppedIn: "building" });

  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(g);
  await finish(g, "continue", { progress: false });
  assert.equal((await readPlanState(g.context)).state, "building", "one turn without progress goes on");
  await finish(g, "continue", { progress: false });
  assert.deepEqual(fields((await readPlanState(g.context)).stopped, ["reason", "summary"]), { reason: "stalled", summary: "2 turns without progress" });
});

// A stopped plan offers Retry alone where nothing failed for the AI to fix (assistantNextStep.js), so the one message
// an interruption stops it with names Retry, never the chat's Continue (7 Dec 2026).
test("a plan turn the AI's error or a lost connection ends stops the plan, its one message naming Retry", async (t) => {
  for (const [error, message] of [
    ["", "The AI stopped with an error. Choose Retry to try again."],
    ["The connection to Codex was lost.", "The connection to the AI was lost: The connection to Codex was lost. Choose Retry to try again."],
    ["Not logged in · Please run /login", "The AI account needs signing in again: Not logged in · Please run /login. Sign in to it again in AI Accounts, then choose Retry."]
  ]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
    await implement(f);
    const sends = f.sends.length;
    await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "failed", error, providerTurnId: f.state().turnId } } }, f.context);
    const { state, stopped } = await readPlanState(f.context);
    assert.deepEqual([state, stopped.reason, stopped.stoppedIn, stopped.message], ["stopped", "interrupted", "building", message], error);
    assert.equal(f.sends.length, sends, "nothing goes on by itself");
  }
});

test("no step limit: Building chains the AI's own continue turns for as long as they make progress", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  for (let turn = 0; turn < 10; turn += 1) await finish(f, "continue");
  assert.equal(f.sends.length, 12);
  assert.equal(f.state().status, "working");
  assert.equal((await readPlanState(f.context)).state, "building");
});

test("without a host runner, one AI turn runs the final check in Checking; its failure stops the plan with its report", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  assert.equal((await readPlanState(f.context)).state, "checking");
  assert.match(f.sends.at(-1).input.message, /final check/u);
  await finish(f, "wait", { explanation: "unit tests failed: tests/form.test.js rejects a blank name (expected 400, got 200)." });
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "stoppedIn"]), { reason: "check-failed", stoppedIn: "checking" });
  assert.match(stopped.message, /expected 400, got 200/u);
  assert.equal((await readWorkPlan(f.context)).status, "completed");
});

test("without a host runner, the AI turn's pass finishes the plan", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  await finish(f, "complete", { explanation: "lint and unit tests passed." });
  assert.equal(await readWorkPlan(f.context), null);
});

test("an earlier editor's failed Verification record loads as Stopped in Checking", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const folder = path.dirname(__testables.workPlanPath(f.context));
  await mkdir(folder, { recursive: true });
  // An earlier editor kept no plan state: only how the plan's Verification went.
  await rm(path.join(folder, "state.json"), { force: true });
  await writeFile(path.join(folder, "verification.json"), JSON.stringify({ schemaVersion: 1, status: "failed", verification: {
    status: "failed", run: { command: "npm run verify", exit: 1, runId: "whole-1" },
    failed: [{ item: 1, title: "Required-name validation", files: ["tests/form.test.js"], failing: ["tests/form.test.js"] }] } }));
  const { state, stopped } = await readPlanState(f.context);
  assert.equal(state, "stopped");
  assert.deepEqual(fields(stopped, ["reason", "stoppedIn", "checkId", "log"]),
    { reason: "check-failed", stoppedIn: "checking", checkId: "whole-1", log: "vibe64-helper check follow whole-1" });
  assert.match(stopped.message, /tests\/form\.test\.js/u);
});

// Coordinator's decision, 7 Dec 2026: only an orderly restart (a planned stop or an update) keeps the plan's state; a
// crash is a failure like any other, and a check that crashed the editor never reruns itself in a loop.
for (const [cause, reruns] of [["restart", true], ["update", true], ["crash", false]]) {
  test(`after ${cause === "crash" ? "a crash" : `an orderly ${cause}`}, a plan that was Checking ${reruns ? "runs its whole final check again" : "stops, and nothing runs until Retry"}`, async (t) => {
    const runner = hostRunner(PASSED);
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    // The editor stops while the check runs: the next one finds the plan Checking.
    const gate = runner.hold();
    const ending = finish(f, "complete");
    await gate.started;
    const next = f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2", endOf: async (id) => id === "run-1" ? { cause, at: "2026-12-07T09:00:00.000Z" } : null } });
    await next.reconcile("session-1", f.context);
    if (reruns) {
      assert.equal(runner.calls.whole, 2);
      assert.equal(await readWorkPlan(f.context), null, "the check that ran again passed: Done");
    } else {
      assert.equal(runner.calls.whole, 1, "no rerun after a crash");
      assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "interrupted", stoppedIn: "checking" });
      await next.reconcile("session-1", f.context);
      assert.equal(runner.calls.whole, 1, "nothing runs until Retry");
    }
    gate.answer(PASSED);
    await ending;
  });
}

// Replaces the paused-plan carry-over (planPaused, 1 Dec 2026): the Stopped record beside the plan is what keeps it.
test("after the person's Stop, a message is answered as its own request: the plan stays stopped until Retry", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Why did the header change?"), f.context);
  const sent = f.sends.at(-1).input.message;
  assert.match(sent, /This chat's plan is stopped: it stays stopped until the person chooses Retry or Fix it/u);
  assert.match(sent, /Why did the header change\?/u);
  // Its report names the plan's revisions, but it moves nothing of the stopped plan.
  await finish(f, "handoff");
  assert.equal(f.state().planInvolved, false);
  assert.equal((await readPlanState(f.context)).stopped.reason, "stop");
  assert.equal(f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.").length, 1,
    "only the Review and Deslop the plan had started");
});

// Review findings on the simple plan machine (7 Dec 2026), each the way a plan got stuck or a message was refused.

test("Retry at Checking answers at once; a message while that check runs reaches the AI, and the check runs on (E81)", async (t) => {
  const runner = hostRunner(FAILED, PASSED);
  const f = await checked(t, runner);
  const gate = runner.hold();
  const retried = f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  await gate.started;
  // The check runs for as long as the Verification takes: the Retry never waits for it.
  const answer = await Promise.race([retried, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000))]);
  assert.equal(answer?.verification, "running", "the Retry answers while its check runs");
  const sent = await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  assert.equal(sent.delivered, true, "never refused while the check runs");
  assert.match(f.sends.at(-1).input.message, /Also rename the Save button/u);
  assert.equal((await readPlanState(f.context)).state, "checking", "the check goes on");
  assert.equal(runner.calls.requests[1].signal.aborted, false, "the running check is not stopped");
  gate.answer(PASSED);
  // Routing's close waits for the check's end, as the server's own shutdown does.
  await f.service.close();
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done");
});

test("an earlier editor's Verification of a plan its Review and Deslop never completed goes to that review after the update, never Done", async (t) => {
  // The host ran it: the next server finds the request checking a plan still active.
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await publishPlanFixture(f.context, planWith());
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const statePath = path.join(path.dirname(__testables.workPlanPath(f.context)), "state.json");
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), serverRunId: "run-1",
    planVerification: { status: "running", startedAt: "2026-12-06T09:00:00.000Z" } });
  await rm(statePath, { force: true });
  const next = f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2", endOf: async () => ({ cause: "update", at: "2026-12-07T09:00:00.000Z" }) } });
  await next.reconcile("session-1", f.context);
  assert.equal(runner.calls.whole, 0, "no check of code its review hasn't seen");
  assert.equal((await readWorkPlan(f.context))?.status, "active", "the plan is not archived");
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().planVerification], ["review", true, undefined]);
  assert.equal(f.sends.at(-1).input.displayMessage, "Senior reviews and deslops the plan's changes.");
  assert.equal((await readPlanState(f.context)).state, "building");

  // An AI turn ran it (a host without a runner): its pass goes to the review too.
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await publishPlanFixture(g.context, planWith());
  await g.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: (await readWorkPlan(g.context)).revision }), g.context);
  g.metadata.assistant_routing_request = JSON.stringify({ ...g.state(), wholeChecks: { status: "run" } });
  await rm(path.join(path.dirname(__testables.workPlanPath(g.context)), "state.json"), { force: true });
  await finish(g, "complete", { explanation: "lint and unit tests passed." });
  assert.equal((await readWorkPlan(g.context))?.status, "active", "the plan is not archived");
  assert.deepEqual([g.state().stage, g.state().planReview, g.state().wholeChecks], ["review", true, undefined]);
  assert.equal(g.sends.at(-1).input.displayMessage, "Senior reviews and deslops the plan's changes.");
});

test("a message replacing Senior's change to the plan being built stops the plan: it never reads Building forever", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [~] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  // Junior's turn hands a plan change to Senior: once it ends, Senior's planning turn runs, to resume the implementation.
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  f.agent.sessionState = native;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().stage, f.state().resumeImplementation], ["planning", true]);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Actually, keep the old label."), f.context);
  assert.match(f.sends.at(-1).input.message, /keep the old label/u);
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "message", stoppedIn: "building" });
});

test("an error ending the final check stops the plan, saying why: it never stays Checking with nothing running", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const { store } = f.context.runtime;
  const write = store.writeConversationSystemMessage;
  store.writeConversationSystemMessage = async (id, value) => {
    if (value.messageId.startsWith("assistant-plan-check-passed:")) throw new Error("the chat's log is not writable");
    return write(id, value);
  };
  await finish(f, "complete");
  const { state, stopped } = await readPlanState(f.context);
  assert.deepEqual([state, stopped.reason, stopped.stoppedIn], ["stopped", "check-not-run", "checking"]);
  assert.match(stopped.message, /the chat's log is not writable/u);
  assert.equal(f.state().status, "complete", "nothing is left to continue but Fix it or Retry");
});

test("a message steered into the plan's running turn reaches it and stops the plan: that turn's report moves nothing on", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  // Its Review and Deslop runs.
  await implement(f);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  const answer = await f.service.send("session-1", { messageId: "steer-1", message: "Also keep the old label.", submissionKind: "steer" }, f.context);
  f.agent.sessionState = native;
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /^Also keep the old label\./u);
  assert.equal(f.state().turnId, turnId, "it joined the running turn");
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "message", stoppedIn: "building" });
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 0, "no final check");
  assert.equal((await readPlanState(f.context)).state, "stopped");
  assert.equal((await readWorkPlan(f.context)).status, "completed", "nothing archived it");
  // E75, 8 Dec 2026 (Katie's plan): Resume here reopened the completed plan and sent "Continue implementing", whose
  // report started a second Review and Deslop, and again a third. Resume continues the step the plan was in: a
  // completed plan's next step is its final check, and nothing goes to the AI.
  const sent = f.sends.length;
  await f.service.send("session-1", message("resume-1", "Retry the plan.", { passAction: "continue" }), f.context);
  // The check runs after the delivery lock; wait for its end.
  for (let tries = 0; tries < 100 && await readWorkPlan(f.context); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runner.calls.whole, 1, "its final check ran");
  assert.equal(f.sends.length, sent, "no turn: no Continue implementing, no Review and Deslop");
  assert.equal(await readWorkPlan(f.context), null, "its final check passed: the plan is done and archived");
});
