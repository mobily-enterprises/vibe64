import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, finish, fixedOnce, noticeTexts, planWith, request, writePlan } from "../fixtures/assistantPlanFlow.js";
import { __testables, manageWorkPlan, readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readFullTestSuitePass } from "../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js";
import { assistantNextStep } from "@local/vibe64-terminals/shared/assistantNextStep";
import { GENESIS_PASSES } from "../fixtures/genesisPasses.js";
import { ASSISTANT_WHOLE_CHECKS_INSTRUCTION, assistantWholeChecksInstructions } from "@local/vibe64-runtime/shared/assistantWholeChecks";

// No step of a plan runs the whole-project checks, Senior's review included: once its Review and Deslop has completed
// the plan, Vibe64 runs them itself as the plan's final check (assistantPlanMachine.test.js), and a finished plan
// (completed, archived and, with Automatically save changes on, saved) asks the person nothing. Through the real
// routing service; its host check runner passes unless a test says otherwise.

const { workPlanPath } = __testables;

// A plan: its Review and Deslop is its last step.
const PLAN = planWith();

async function change(f, operation, role, fields = {}) {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation, expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "", ...fields }, role);
}

/** Auto: Junior builds the plan's work and reports it finished; its Review and Deslop is the next turn. */
async function toReview(t, preferences, plan = PLAN, options = {}) {
  const saves = [];
  const f = await fixture(t, preferences, { readyPlan: false, source: true, ...options, onPlanCompleted: async () => {
    saves.push(f.state().status);
    return "Saved automatically.";
  } });
  await publishPlanFixture(f.context, plan);
  await f.service.send("session-1", request, f.context);
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  return { f, saves };
}

/** The plan's Review and Deslop proves the item and completes the plan: the plan is finished. */
async function finishedPlan(t, preferences = { mode: "auto" }, plan = PLAN, options = {}) {
  const { f, saves } = await toReview(t, preferences, plan, options);
  await writePlan(f, (text) => text.replace("- [~] Required-name", "- [x] Required-name"), "review");
  await completePlan(f);
  await finish(f, "complete");
  return { f, saves };
}

test("a finished plan is completed, archived and saved, and nothing asks the person anything after it", async (t) => {
  const { f, saves } = await finishedPlan(t);
  assert.equal(await readWorkPlan(f.context), null, "completed and archived");
  assert.deepEqual(saves, ["complete"], "and saved once");
  assert.equal(f.sends.length, 2, "no turn ran the whole-project checks: the host's runner did, after the review");
  assert.deepEqual([f.state().status, f.state().wholeChecks], ["complete", undefined]);
  const notices = noticeTexts(f);
  const archived = notices.indexOf("Completed plan archived: Required-field validation.\n\n[View plan history](#vibe64-plan-history)");
  assert.ok(archived >= 0 && archived < notices.indexOf("Saved automatically."), notices.join("\n"));
  assert.ok(!notices.some((text) => /full test suite/u.test(text)), notices.join("\n"));
  const step = assistantNextStep({ request: f.state(), mode: "auto" });
  assert.ok(!step?.primary, "no Yes, no No");
});

test("a finished plan whose title ends with a full stop is archived with one stop, not two", async (t) => {
  const { f } = await finishedPlan(t, { mode: "auto" }, PLAN.replace("# Required-field validation", "# Required-field validation."));
  const notices = noticeTexts(f);
  assert.ok(notices.includes("Completed plan archived: Required-field validation.\n\n[View plan history](#vibe64-plan-history)"),
    notices.join("\n"));
});

test("with Automatically save changes off, the finished plan is not saved, and still nothing is asked", async (t) => {
  const { f, saves } = await finishedPlan(t, { mode: "auto", autoSave: false });
  assert.deepEqual(saves, []);
  assert.equal(f.state().wholeChecks, undefined);
  assert.ok(!noticeTexts(f).some((text) => /full test suite/u.test(text)));
});

/** Genesis's passes, with Review and Deslop last recorded at `commit` (Genesis gives it short). */
const recordedAt = (commit) => GENESIS_PASSES.map((pass) => ["review", "deslop"].includes(pass.id)
  ? { ...pass, runs: [...pass.runs, { id: "since-last", label: "Since last completed", commit: commit.slice(0, 7), request: `${pass.title} since ${commit}` }] }
  : pass);

// The owner, 13 Dec 2026: a plan's end-of-plan Review and Deslop stay light and never count as a Review or Deslop pass,
// even where Genesis's own runs since their last record would have covered exactly the plan's changes: their marks move
// only when the passes themselves run. Routing records a pass only through finishPlanPass (serviceSessionWork.js's
// finishArchivedPlan), from the archived plan's own request, whose `Deep run:` line names the pass it ran: a plan with
// none ran none, so Genesis records nothing.
test("a plan whose Verification passed on the host's runner records neither Review nor Deslop: its Review and Deslop never count as those passes", async (t) => {
  const finished = [];
  const finishPlanPass = async (_context, archivedPlan) => {
    finished.push({ archivedPlan });
    return null;
  };
  const { f } = await toReview(t, { mode: "auto" }, PLAN, { finishPlanPass });
  f.genesis.passes = recordedAt(f.source.canonical);
  await writePlan(f, (text) => text.replace("- [~] Required-name", "- [x] Required-name"), "review");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the plan finished");
  assert.equal(finished.length, 1, "the archived plan is handed to the pass recorder once");
  const [{ archivedPlan }] = finished;
  assert.equal(archivedPlan.completed, true);
  assert.equal(archivedPlan.request, "", "the plan's request names no pass: neither its Review nor its Deslop is recorded");
  assert.deepEqual(noticeTexts(f).filter((text) => text.startsWith("Review and Deslop") || /Pass finished/u.test(text)), [],
    "the chat says nothing about recording them");
});

test("an item that asks for the whole run, in a plan made before this rule: Senior rewrites it into what its review proves, never ticking it on focused tests", async (t) => {
  const legacy = PLAN.replace("- [x] Required-name validation\n", "- [x] Required-name validation\n- [x] The whole test suite passes\n");
  const { f } = await toReview(t, { mode: "auto" }, legacy);
  assert.match(f.sends.at(-1).input.message, new RegExp("An item that asks for them \\(\"the whole suite passes\", in a plan made before this rule\\) " +
    "is not proven by focused tests, so never tick it on them: rewrite it with the plan helper, as a plan change within the agreed outcome, " +
    "into what this review can prove \\(the focused tests for the plan's changes pass\\), record in Progress that the plan's final check " +
    "runs the whole suite once after this review, and report continue with the returned revisions", "u"));
  const marker = f.metadata.plan_review_commit;
  assert.match(marker, /^[a-f0-9]{40}$/u, "the review was sent with its snapshot");
  await writePlan(f, (text) => text.replace("- [x] The whole test suite passes", "- [~] The focused tests for the plan's changes pass"), "review");
  await change(f, "progress-write", "review", { progressText: "# Progress\n\nThe plan's final check runs the whole suite once after this review.\n" });
  await finish(f, "continue");
  assert.equal(f.sends.length, 3);
  // The next turn is the same Review and Deslop going on, as its continue asked (e4bb66a23, 23 Dec 2026: a review that
  // reports continue hears only to continue and keeps its snapshot; the whole brief again would re-take it and start over).
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.match(f.sends[2].input.message, /(?:^|\n\n)Continue the plan's Review and Deslop from where it stopped\.$/u);
  assert.equal(f.metadata.plan_review_commit, marker, "the review keeps the snapshot it was sent with");
  await writePlan(f, (text) => text.replaceAll("- [~]", "- [x]"), "review");
  const proven = (await readWorkPlan(f.context)).text;
  assert.match(proven, /- \[x\] The focused tests for the plan's changes pass/u);
  assert.doesNotMatch(proven, /whole test suite/u, "nothing claims the whole run");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(f.sends.length, 3, "the review ran no whole run, and nothing else did");
  assert.equal(f.state().wholeChecks, undefined, "and nothing asks about it");
});

// The simple plan machine (7 Dec 2026): the AI's turn is the same Checking as the host's runner: it runs every part, even
// after one fails (E80, 8 Dec 2026), fixes nothing, and reports pass or fail.
test("the AI's final check turn runs it in the session, every entry, reports every failure, fixes nothing, and reports pass or fail", () => {
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /through its own command, in this session, never detached to outlive it\./u);
  // E80, 8 Dec 2026: stopping at the first failure meant one fix round per failing part.
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /Run every entry, even after one fails, and report every failure\./u);
  assert.doesNotMatch(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /Stop at the first/u);
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /Fix nothing and change no file/u);
  // Item 25: environmental only with the evidence CHECK_ENVIRONMENT_FIRST asks for, never as an excuse.
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /never call one pre-existing; call one environmental only as/u);
  // The owner, 9 Dec 2026: a failure gets one automatic fix, then this check again; a second leaves the plan waiting for
  // the person (15 Dec 2026: still on), and this turn's own reply is the explanation the person reads.
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /A failure gets one automatic fix and this check once more; failing again, the plan waits for the person, whose next message carries it on\./u);
  const instructions = assistantWholeChecksInstructions();
  assert.match(instructions, /expectedRevision, expectedProgressRevision/u);
  assert.match(instructions, /complete: every entry passed\. wait: an entry failed or couldn't run/u);
  assert.match(instructions, /for each that failed or couldn't run, in plain words, what failed \(the entry and the test files it named\), why you think so, what was tried, and what the person should do if the plan waits for them/u);
});

// Item 14 (8 Dec 2026): with the chat's "Run full test suite after plan" off, a plan its Review and Deslop completes is
// Done at once: archived, saved as automatic save says, with one notice saying the suite was off, never Checking.
const SKIPPED = "The full test suite is off for this chat: the plan is Done without it.";
const SUITE_OFF = { mode: "auto", fullTestSuite: false };

/** A host runner that counts its whole runs and answers each with `answer`. */
function countingRunner(answer = { command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" }) {
  const runner = {
    whole: 0,
    runWhole: async () => { runner.whole += 1; return answer; },
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: null, exit: 0, runId: "named-run", failedFiles: [] })
  };
  return runner;
}

/** The plan states seen each time the session's lock is taken, read straight from the plan's state record. */
function planStatesSeen() {
  const seen = [];
  let file = "";
  return {
    seen,
    watch: (f) => { file = path.join(path.dirname(workPlanPath(f.context)), "state.json"); },
    beforeExclusive: () => {
      if (!file) return;
      try { seen.push(JSON.parse(readFileSync(file, "utf8")).phase); } catch { /* no record */ }
    }
  };
}

const suitePass = (f) => readFullTestSuitePass(f.context.runtime.stateRoot);

test("with the full test suite off, a finished plan is archived and saved with the skip notice, never Checking, its runner never called and no pass recorded", async (t) => {
  for (const fullTestSuite of [false, true]) {
    const runner = countingRunner();
    const states = planStatesSeen();
    const { f, saves } = await toReview(t, { mode: "auto", fullTestSuite }, PLAN, { checkRunner: runner, beforeExclusive: states.beforeExclusive });
    states.watch(f);
    await writePlan(f, (text) => text.replace("- [~] Required-name", "- [x] Required-name"), "review");
    await completePlan(f);
    await finish(f, "complete");
    assert.equal(await readWorkPlan(f.context), null, "archived");
    assert.deepEqual(saves, ["complete"], "and saved once");
    assert.equal(f.state().status, "complete");
    if (fullTestSuite) {
      // The switch on, as today: the check runs, and the observer sees Checking.
      assert.equal(runner.whole, 1);
      assert.ok(states.seen.includes("checking"), states.seen.join(", "));
      assert.ok(!noticeTexts(f).includes(SKIPPED));
      assert.ok(await suitePass(f), "a pass the host ran is recorded");
      continue;
    }
    assert.equal(runner.whole, 0, "the runner is never called");
    assert.ok(!states.seen.includes("checking"), states.seen.join(", "));
    assert.equal(await readPlanState(f.context), null);
    assert.equal(f.sends.length, 2, "no turn runs a check either");
    assert.deepEqual([f.state().wholeChecks, f.state().planVerification, f.state().delivery], [undefined, undefined, "accepted"]);
    const notices = noticeTexts(f);
    assert.equal(notices.filter((text) => text === SKIPPED).length, 1, notices.join("\n"));
    assert.ok(notices.indexOf(SKIPPED) < notices.indexOf("Saved automatically."), notices.join("\n"));
    assert.equal(await suitePass(f), null, "a skipped suite records no pass");
  }
});

// 8 Dec 2026 (the owner: the switch let a plan be saved without jskit check ever running, and a fixed sleep reached main):
// with the full test suite off, a host whose runner has a quick check (such as jskit check, seconds) runs it before Save.
// It passes: the plan is Done and saved, with no full-suite pass recorded. It fails: the plan's one automatic fix, then the
// quick check again (the owner, 9 Dec 2026); failing again, the plan waits for the person with what failed, unsaved.
test("with the full test suite off, the host's quick check runs before Save: a pass saves the plan, a failure leaves it waiting unsaved after one fix", async (t) => {
  for (const exit of [0, 1]) {
    const runner = countingRunner();
    runner.quick = 0;
    runner.runQuickCheck = async ({ onPart }) => {
      runner.quick += 1;
      onPart({ label: "jskit check", index: 1, count: 1, checkId: "quick-1" });
      return { command: "vibe64-helper check -- npx --no jskit check", counts: null, exit, runId: "quick-1",
        parts: [{ label: "jskit check", command: "vibe64-helper check -- npx --no jskit check", exit, runId: "quick-1", failedFiles: [],
          ...(exit ? { firstLines: ["tests/a.test.js:3  test/fixed-sleep  waits a fixed time"] } : {}) }] };
    };
    const { f, saves } = await finishedPlan(t, SUITE_OFF, PLAN, { checkRunner: runner });
    for (let tries = 0; tries < 200 && runner.quick === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    if (exit) await fixedOnce(f);
    await f.service.close();
    assert.deepEqual([runner.quick, runner.whole], [exit ? 2 : 1, 0], "the quick check, never the full suite");
    assert.equal(await suitePass(f), null, "a quick check is no full-suite pass");
    if (exit === 0) {
      assert.equal(await readWorkPlan(f.context), null, "Done");
      assert.deepEqual(saves, ["complete"]);
      continue;
    }
    const { on, waiting, automaticFix } = await readPlanState(f.context);
    assert.deepEqual([on, waiting.kind, waiting.part, automaticFix], [true, "check-failed", "jskit check", "used"]);
    assert.ok(await readWorkPlan(f.context), "not archived");
    assert.deepEqual(saves, [], "nothing saved");
  }
});

test("with the full test suite and Automatically save changes both off, a finished plan is archived without saving", async (t) => {
  const runner = countingRunner();
  const { f, saves } = await finishedPlan(t, { ...SUITE_OFF, autoSave: false }, PLAN, { checkRunner: runner });
  assert.equal(await readWorkPlan(f.context), null);
  assert.deepEqual([saves, runner.whole], [[], 0]);
  assert.ok(noticeTexts(f).includes(SKIPPED));
});

test("on a host without a check runner, the full test suite off sends no check turn and archives the plan", async (t) => {
  const { f, saves } = await finishedPlan(t, SUITE_OFF, PLAN, { checkRunner: null });
  assert.equal(await readWorkPlan(f.context), null);
  assert.deepEqual(saves, ["complete"]);
  assert.equal(f.sends.length, 2, "no AI turn runs the final check");
  assert.ok(!f.sends.some(({ input }) => /final check/u.test(input.displayMessage || "")));
  assert.equal(f.state().wholeChecks, undefined);
  assert.equal(await suitePass(f), null);
});

// 15 Dec 2026: the person's message at a final check that failed again is one more fix, then its Review and Deslop, then
// the check, as the chat's switch says then: off, the plan is Done without the suite.
test("the person's message at a check that failed again, with the full test suite now off, fixes it and finishes the plan without the suite; a later reconcile leaves it complete", async (t) => {
  const failed = { command: "npm test", counts: { passed: 0, failed: 1 }, exit: 1, runId: "c-1",
    parts: [{ label: "unit tests", command: "npm test", exit: 1, runId: "c-1", failedFiles: [], firstLines: ["✖ fails"] }] };
  const runner = countingRunner(failed);
  const { f, saves } = await finishedPlan(t, { mode: "auto" }, PLAN, { checkRunner: runner });
  await fixedOnce(f);
  assert.equal((await readPlanState(f.context)).waiting.kind, "check-failed");
  assert.equal(runner.whole, 2);
  f.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(f.metadata.assistant_routing), fullTestSuite: false });
  await f.service.send("session-1", { messageId: "fix-1", message: "The fixture was wrong: fix it.", submissionKind: "send" }, f.context);
  assert.match(f.sends.at(-1).input.message, /The plan's final check failed: /u, "a fix turn, told what failed");
  await fixedOnce(f);
  assert.equal(await readWorkPlan(f.context), null, "Done");
  assert.equal(await readPlanState(f.context), null);
  assert.equal(runner.whole, 2, "the suite did not run again");
  assert.ok(noticeTexts(f).includes(SKIPPED));
  assert.deepEqual(saves, ["complete"]);
  assert.equal(await suitePass(f), null);
  await f.service.reconcile("session-1", f.context);
  assert.deepEqual([f.state().messageId, f.state().status, f.state().error], ["fix-1", "complete", undefined]);
});

test("the person's fix after a failed check promises the final check again only while the chat's full test suite is on", async (t) => {
  const failed = { command: "npm test", counts: { passed: 0, failed: 1 }, exit: 1, runId: "c-1",
    parts: [{ label: "unit tests", command: "npm test", exit: 1, runId: "c-1", failedFiles: [], firstLines: ["✖ fails"] }] };
  for (const fullTestSuite of [true, false]) {
    const { f } = await finishedPlan(t, { mode: "auto" }, PLAN, { checkRunner: countingRunner(failed) });
    await fixedOnce(f);
    f.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(f.metadata.assistant_routing), fullTestSuite });
    await f.service.send("session-1", { messageId: "fix-1", message: "Have another look.", submissionKind: "send" }, f.context);
    const sent = f.sends.at(-1).input.message;
    assert.match(sent, /Fix what failed/u);
    if (fullTestSuite) assert.match(sent, /then report the plan finished: its Review and Deslop, then its final check, run again\./u);
    else {
      assert.match(sent, /then report the plan finished: its Review and Deslop runs again\./u);
      assert.doesNotMatch(sent, /final check, run again/u);
    }
  }
});
