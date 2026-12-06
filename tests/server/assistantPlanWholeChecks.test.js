import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, finish, noticeTexts, planWith, request, writePlan } from "../fixtures/assistantPlanFlow.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantNextStep } from "@local/vibe64-terminals/shared/assistantNextStep";
import { GENESIS_PASSES } from "../fixtures/genesisPasses.js";
import { ASSISTANT_WHOLE_CHECKS_INSTRUCTION, assistantWholeChecksInstructions } from "@local/vibe64-runtime/shared/assistantWholeChecks";

// No step of a plan runs the whole-project checks, Senior's review included: once every item is built, Vibe64 runs the
// plan's one Verification itself, before its Review and Deslop (assistantPlanVerification.test.js), and a finished plan
// (completed, archived and, with Automatically save changes on, saved) asks the person nothing. Through the real
// routing service; its host check runner passes unless a test says otherwise.

// A plan: its Review and Deslop is its last step.
const PLAN = planWith();

async function change(f, operation, role, fields = {}) {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation, expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "", ...fields }, role);
}

/** Auto: Junior builds the plan's work and reports it finished; its Verification passes and its Review and Deslop is the next turn. */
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
  // Without a host runner, the AI's own turn runs the Verification first.
  if (f.state().planVerification?.status === "ai") await finish(f, "complete");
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
  assert.equal(f.sends.length, 2, "no turn ran the whole-project checks: the host's runner did, before the review");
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

test("a plan whose Verification passed on the host's runner records its Review and Deslop through Genesis when they covered every change since their last recorded run; one an AI turn verified records nothing", async (t) => {
  for (const host of [true, false]) {
    const { f } = await toReview(t, { mode: "auto" }, PLAN, host ? {} : { checkRunner: null });
    f.genesis.passes = recordedAt(f.source.canonical);
    await writePlan(f, (text) => text.replace("- [~] Required-name", "- [x] Required-name"), "review");
    await completePlan(f);
    await finish(f, "complete");
    const notes = noticeTexts(f).filter((text) => text.startsWith("Review and Deslop"));
    if (host) {
      assert.deepEqual(f.recordedPasses, ["review", "deslop"]);
      assert.deepEqual(notes, ["Review and Deslop recorded as completed: the plan's Review and Deslop covered every change since " +
        "their last recorded run, and the plan's Verification passed."]);
      assert.equal(f.metadata.plan_review_coverage, "", "the proof is used up");
    } else {
      assert.deepEqual([f.recordedPasses, notes], [[], []]);
    }
  }
});

test("an item that asks for the whole run, in a plan made before this rule: Senior rewrites it into what its review proves, never ticking it on focused tests", async (t) => {
  const legacy = PLAN.replace("- [~] Required-name validation\n", "- [~] Required-name validation\n- [~] The whole test suite passes\n");
  const { f } = await toReview(t, { mode: "auto" }, legacy);
  assert.match(f.sends.at(-1).input.message, new RegExp("An item that asks for them \\(\"the whole suite passes\", in a plan made before this rule\\) " +
    "is not proven by focused tests, so never tick it on them: rewrite it with the plan helper, as a plan change within the agreed outcome, " +
    "into what this review can prove \\(the focused tests for the plan's changes pass\\), record in Progress that the plan's Verification " +
    "ran the whole suite once before this review, and report continue with the returned revisions", "u"));
  await writePlan(f, (text) => text.replace("- [~] The whole test suite passes", "- [~] The focused tests for the plan's changes pass"), "review");
  await change(f, "progress-write", "review", { progressText: "# Progress\n\nThe plan's Verification ran the whole suite once before this review.\n" });
  await finish(f, "continue");
  assert.equal(f.sends.length, 3);
  assert.match(f.sends[2].input.message, /The plan's Review and Deslop: /u);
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

test("the AI's Verification turn runs it in the session, reports with the plan's revisions, and explains every failure, never calling one pre-existing or environmental", () => {
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /through its own command, in this session, never detached to outlive it\./u);
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION, /Explain every failure; never call one pre-existing or environmental: a missing tool or an environment's refusal is a defect to fix, reported with what is missing\./u);
  const instructions = assistantWholeChecksInstructions({ autoSave: true });
  assert.match(instructions, /expectedRevision, expectedProgressRevision/u);
  assert.match(instructions, /Record no pass as completed: Vibe64 does that itself\./u);
  assert.match(instructions, /Either starts the plan's Review and Deslop\./u);
});
