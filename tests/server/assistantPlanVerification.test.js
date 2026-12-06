import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, end, finish, noticeTexts, request, writePlan } from "../fixtures/assistantPlanFlow.js";
import { readItemChecks, readWorkPlan, readWorkPlanPage, writeItemCheck } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantNextStep } from "@local/vibe64-terminals/shared/assistantNextStep";

// Tests run once, at a plan's end: once every item is built and its implementing turn reports the plan finished,
// Vibe64 runs the project's whole Verification once, before the plan's Review and Deslop, which then sees its results.
// The host's check runner runs it (runWhole) and reports each named file's result; an item whose files failed drops
// back to Built with the failure named, the plan can't complete, and after the fix only those files run again
// (runNamedFiles). Without a host runner, one AI turn runs the Verification once and reports. Nothing asks the person.

const PLAN = "Status: active\n# Shop launch\n\nThe agreed required-field rule stays.\n\n" +
  "- [~] Console message\n  Depends on: none\n  Tests: `tests/console.test.js`\n" +
  "- [~] Credit grants\n  Depends on: none\n  Tests: `tests/credits.test.js`\n\n## Technical details\nOne module each.\n";

/** The host's check runner: the whole Verification once, each named file's result as `results` says. */
function hostRunner(results) {
  const calls = { whole: 0, named: [] };
  return {
    calls,
    async runWhole() {
      calls.whole += 1;
      const failed = Object.values(results).includes("failed");
      return { command: "npm run verify", counts: { passed: failed ? 1 : 2, failed: failed ? 1 : 0 }, exit: failed ? 1 : 0, runId: "whole-1", files: { ...results } };
    },
    async runNamedFiles({ files, runArgv }) {
      calls.named.push(files);
      return { command: runArgv.join(" "), counts: { passed: files.length, failed: 0 }, exit: 0, runId: `named-${calls.named.length}` };
    }
  };
}
const STACK = async () => ({ verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} });

async function built(t, checkRunner, text = PLAN) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner, planCheckStack: STACK });
  await publishPlanFixture(f.context, text);
  await f.service.send("session-1", request, f.context);
  await finish(f, "handoff");
  return f;
}

test("once every item is built, Vibe64 runs the whole Verification once, reads each item's result from it, then starts the Review and Deslop", async (t) => {
  const runner = hostRunner({ "tests/console.test.js": "passed", "tests/credits.test.js": "passed" });
  const f = await built(t, runner);
  assert.equal(runner.calls.whole, 1);
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().planVerification.status], ["review", true, "passed"]);
  // The Review and Deslop sees the results.
  assert.match(f.sends.at(-1).input.message, /The plan's Verification ran once: npm run verify, exit 0 \(run whole-1\)/u);
  assert.ok(noticeTexts(f).some((text) => /^The plan's Verification passed: npm run verify/u.test(text)), noticeTexts(f).join("\n"));
});

test("an item whose tests failed in the Verification drops back to Built with the failure named, and the plan can't complete", async (t) => {
  const runner = hostRunner({ "tests/console.test.js": "failed", "tests/credits.test.js": "passed" });
  const f = await built(t, runner);
  assert.deepEqual([f.state().stage, f.state().planVerification.status], ["implementation", "failed"]);
  assert.deepEqual(f.state().planVerification.failed.map((entry) => entry.item), [1]);
  // The implementation goes on to fix it, told which item failed and how.
  assert.match(f.sends.at(-1).input.message, /item 1, “Console message”: tests\/console\.test\.js failed in npm run verify/u);
  const page = await readWorkPlanPage(f.context);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.passed, /failed in the plan's Verification/u.test(entry.reason)]), [[1, false, true]]);
  await writePlan(f, (text) => text.replaceAll("- [~]", "- [x]"));
  await assert.rejects(completePlan(f), { code: "vibe64_work_plan_verification_failed" });
});

test("after the fix only the failed parts run again, never the whole Verification", async (t) => {
  const runner = hostRunner({ "tests/console.test.js": "failed", "tests/credits.test.js": "passed" });
  const f = await built(t, runner);
  await finish(f, "handoff");
  assert.deepEqual([runner.calls.whole, runner.calls.named], [1, [["tests/console.test.js"]]]);
  assert.deepEqual([f.state().stage, f.state().planVerification.status], ["review", "passed"]);
  assert.deepEqual((await readWorkPlanPage(f.context)).itemChecks.filter((entry) => !entry.passed && /Verification/u.test(entry.reason)), []);
});

/**
 * A host that, like some, never says which files failed in its whole run (no `files`): `whole` gives each whole run's
 * exit in turn, and `named` each named file's own run, or a refusal. A failed named run's output names its files
 * (`failedFiles`), or, with `unnamed`, none; `parts` gives the whole run's parts as the host read their output.
 */
function plainRunner({ whole, named, parts = null, unnamed = false }) {
  const calls = { whole: 0, named: [] };
  return {
    calls,
    async runWhole() {
      const exit = whole[Math.min(calls.whole, whole.length - 1)];
      calls.whole += 1;
      return { command: "npm run verify", counts: { passed: 2, failed: exit ? 1 : 0 }, exit, runId: `whole-${calls.whole}`,
        ...(parts && exit ? { parts } : {}) };
    },
    async runNamedFiles({ files, runArgv }) {
      calls.named.push(files);
      const result = named(files);
      if (result === "refused") return { refusal: { reason: "the test machine is gone", fix: "" } };
      const failedFiles = Array.isArray(result) ? result : result === "failed" && !unnamed ? files : [];
      const exit = failedFiles.length || result === "failed" ? 1 : 0;
      return { command: runArgv.join(" "), counts: null, exit, runId: `named-${calls.named.length}`, failedFiles };
    }
  };
}

// 7 Dec 2026: a failed whole run marked every file of its items as failed, though the run's own output showed they
// passed. Only the files a part's own output names as failed are blamed, each confirmed by its item's own run.
test("a failed whole run blames only the files its parts' output names, running nothing more", async (t) => {
  const parts = [{ label: "unit", command: "npm test", exit: 1, runId: "p1", failedFiles: ["tests/console.test.js"] }];
  const runner = plainRunner({ whole: [1], parts, named: (files) => (files.includes("tests/console.test.js") ? "failed" : "passed") });
  const f = await built(t, runner);
  assert.deepEqual(runner.calls.named, [], "the parts named every failure: nothing runs again");
  assert.deepEqual(f.state().planVerification.failed.map((entry) => [entry.item, entry.failing]), [[1, ["tests/console.test.js"]]]);
});

test("an item with several files names only the one its run's output says failed", async (t) => {
  const two = PLAN.replace("Tests: `tests/console.test.js`", "Tests: `tests/console.test.js`, `tests/banner.test.js`");
  const runner = plainRunner({ whole: [1], named: (files) => (files.includes("tests/console.test.js") ? ["./tests/banner.test.js"] : "passed") });
  const f = await built(t, runner, two);
  assert.deepEqual(f.state().planVerification.failed.map((entry) => [entry.item, entry.failing]), [[1, ["tests/banner.test.js"]]]);
  assert.match(f.sends.at(-1).input.message, /item 1, “Console message”: tests\/banner\.test\.js failed in node --test/u);
});

test("a run that fails naming no failed file (a setup step, a crash, a time limit) says exactly that, never that a file failed", async (t) => {
  const parts = [{ label: "unit", command: "npm test", exit: 1, runId: "p1", failedFiles: [] }];
  const runner = plainRunner({ whole: [1], parts, unnamed: true, named: (files) => (files.includes("tests/console.test.js") ? "failed" : "passed") });
  const f = await built(t, runner);
  assert.deepEqual(runner.calls.named, [["tests/console.test.js"], ["tests/credits.test.js"]], "a part that names none suspects every item");
  assert.deepEqual(f.state().planVerification.failed.map((entry) => [entry.item, entry.failing]), [[1, []]]);
  const told = f.sends.at(-1).input.message;
  assert.match(told, /item 1, “Console message”: its tests' run failed without naming a failed test file \(a setup step, a crash or a time limit\)/u);
  assert.doesNotMatch(told, /console\.test\.js failed/u);
  const [record] = (await readItemChecks(f.context)).filter((entry) => entry.verificationFailed);
  assert.match(record.reason, /without naming a failed test file/u);
});

test("a failure outside every item names the parts that failed and what their output named", async (t) => {
  const parts = [{ label: "lint", command: "npm run lint", exit: 1, runId: "p1", failedFiles: [] }];
  const runner = plainRunner({ whole: [1, 0], parts, named: () => "passed" });
  const f = await built(t, runner);
  assert.match(f.sends.at(-1).input.message,
    /The plan's Verification failed \(npm run lint exited 1 without naming a failed test file \(a setup step, a crash or a time limit\), run whole-1\)/u);
});

// 6 Dec 2026: a host's whole run that failed without naming files failed every item that names tests, and a plan whose
// items name none passed though its run failed.
test("a whole run that fails without naming its failed files: each item's own tests say which items failed", async (t) => {
  const runner = plainRunner({ whole: [1], named: (files) => (files.includes("tests/console.test.js") ? "failed" : "passed") });
  const f = await built(t, runner);
  assert.deepEqual(runner.calls.named, [["tests/console.test.js"], ["tests/credits.test.js"]]);
  assert.deepEqual([f.state().stage, f.state().planVerification.status], ["implementation", "failed"]);
  assert.deepEqual(f.state().planVerification.failed.map((entry) => entry.item), [1]);
  assert.match(f.sends.at(-1).input.message, /item 1, “Console message”: tests\/console\.test\.js failed in node --test tests\/console\.test\.js \(run named-1\)/u);
});

test("a whole run that fails while every item's tests pass failed outside them: it is fixed, then runs whole again", async (t) => {
  const runner = plainRunner({ whole: [1, 0], named: () => "passed" });
  const f = await built(t, runner);
  assert.deepEqual([f.state().stage, f.state().planVerification.status, f.state().planVerification.failed], ["implementation", "failed", []]);
  assert.match(f.sends.at(-1).input.message, /The plan's Verification failed \(npm run verify, exit 1, run whole-1\), though every item's own tests pass/u);
  assert.deepEqual((await readWorkPlanPage(f.context)).itemChecks.filter((entry) => entry.verificationFailed), [], "no item is blamed");
  await finish(f, "handoff");
  assert.equal(runner.calls.whole, 2, "the fix runs the whole Verification again");
  assert.deepEqual([f.state().stage, f.state().planVerification.status], ["review", "passed"]);
});

test("a rerun of the failed items the host refuses hands the Verification to one AI turn, saying why", async (t) => {
  let refuse = false;
  const runner = plainRunner({ whole: [1], named: (files) => (refuse ? "refused" : files.includes("tests/console.test.js") ? "failed" : "passed") });
  const f = await built(t, runner);
  refuse = true;
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planVerification.status], ["implementation", "ai"]);
  assert.match(f.sends.at(-1).input.message, /The host's check runner could not run it: the test machine is gone/u);
});

test("an item's own check comes back once its tests pass again after a failed Verification, a file new in the plan included", async (t) => {
  const runner = hostRunner({ "tests/console.test.js": "failed", "tests/credits.test.js": "passed" });
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, planCheckStack: STACK });
  await publishPlanFixture(f.context, PLAN);
  await f.service.send("session-1", request, f.context);
  // Its own check passed: green on the session's tree, its test file new in the plan.
  await writeItemCheck(f.context, { item: 1, title: "Console message", files: ["tests/console.test.js"], at: new Date().toISOString(),
    passed: true, command: "node --test tests/console.test.js", exit: 0, runId: "own-1", red: { newOnBase: ["tests/console.test.js"], base: "a".repeat(40) } });
  await finish(f, "handoff");
  assert.deepEqual((await readWorkPlanPage(f.context)).itemChecks.map((entry) => [entry.item, entry.passed]), [[1, false]]);
  await finish(f, "handoff");
  assert.deepEqual((await readItemChecks(f.context)).map((entry) => [entry.item, entry.passed, entry.verificationFailed]), [[1, true, false]]);
  assert.equal((await readWorkPlanPage(f.context)).itemChecks[0].passed, true);
});

test("without a host runner one AI turn runs the Verification once, items stay Built with the reason, then the Review and Deslop", async (t) => {
  const f = await built(t, null);
  const turn = f.sends.at(-1);
  assert.deepEqual([f.state().stage, f.state().planVerification.status, turn.input.displayMessage], ["implementation", "ai", "Run the plan's Verification."]);
  assert.equal(turn.selection.modelId, f.assignments.senior.modelId);
  assert.match(turn.input.message, /Run each entry of the project's Verification once/u);
  const page = await readWorkPlanPage(f.context);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.passed, entry.reason]),
    [[1, false, "This host runs no checks for Vibe64."], [2, false, "This host runs no checks for Vibe64."]]);
  assert.equal(page.current.step.step, "review");
  await finish(f, "complete");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
});

test("the old question is never offered: a finished plan runs nothing more and asks nothing", async (t) => {
  const f = await built(t, hostRunner({ "tests/console.test.js": "passed", "tests/credits.test.js": "passed" }));
  await writePlan(f, (text) => text.replaceAll("- [~]", "- [x]"));
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the completed plan is archived");
  assert.equal(f.state().wholeChecks, undefined);
  assert.ok(!noticeTexts(f).some((text) => /full test suite/u.test(text)), noticeTexts(f).join("\n"));
  const card = assistantNextStep({ request: { ...f.state(), wholeChecks: { status: "asked", plan: "Shop launch" } }, mode: "auto" });
  assert.notEqual(card?.state, "checks");
  assert.ok(!JSON.stringify(card || {}).includes("Run the full test suite?"));
});

/** A built plan whose implementing turn ended without reporting it finished: no Verification ran. */
async function builtUnreported(t, checkRunner) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner, planCheckStack: STACK });
  await publishPlanFixture(f.context, PLAN);
  await f.service.send("session-1", request, f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.notEqual(f.state().status, "working");
  return f;
}
const planContinue = { messageId: "continue-1", message: "Continue the plan.", passAction: "continue", submissionKind: "send" };

test("the plan's Continue at a built plan whose Verification never ran runs it first on the host's runner, then the Review and Deslop", async (t) => {
  const runner = hostRunner({ "tests/console.test.js": "passed", "tests/credits.test.js": "passed" });
  const f = await builtUnreported(t, runner);
  await f.service.send("session-1", planContinue, f.context);
  assert.equal(runner.calls.whole, 1);
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().planVerification.status], ["review", true, "passed"]);
  assert.match(f.sends.at(-1).input.message, /The plan's Verification ran once: npm run verify, exit 0 \(run whole-1\)/u);
  // Once it ran for the plan, a later Continue never runs it again.
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  await f.service.send("session-1", { ...planContinue, messageId: "continue-2" }, f.context);
  assert.equal(runner.calls.whole, 1);
});

test("the plan's Continue at a built plan whose Verification never ran, on a host with no runner, runs it in one AI turn first", async (t) => {
  const f = await builtUnreported(t, null);
  await f.service.send("session-1", planContinue, f.context);
  assert.deepEqual([f.state().stage, f.state().planVerification.status, f.sends.at(-1).input.displayMessage],
    ["implementation", "ai", "Run the plan's Verification."]);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId);
  await finish(f, "complete");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
});
