import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { readWorkPlan, writeItemCheck } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { MANUAL_PROOF_FORM } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { staleItems } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// The owner's decision, 24 Dec 2026: the fixer's own recorded red-then-green run is the item's proof, and Vibe64 no
// longer demands a separate plan check per item before handoff. A recorded pass stays the item's proof after later
// changes, and a Checked line by hand is the item's proof whatever its records say (an older or a failed check).
// Reporting the plan finished, or completing it, is refused only while a ticked item has neither: its last check failed,
// or no check of the item as it is now worded. The host's runner here is a fake: a named file passes where form.js refuses a
// blank name, in the folder it is given.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Show the refusal\n  Depends on: 1\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Tidy the form\n  Depends on: 1\n  Tests: refactor\n\n## Technical details\nCheck in form.js.\n";
const NODE = {
  verification: [{ label: "unit", argv: ["node", "--test"] }],
  testFiles: [{ label: "unit", patterns: ["tests/**/*.test.js"], argv: ["node", "--test"] }],
  scripts: {}
};
// The refusal's way on: the item's check, or, where no automated check can cover it, a Checked line by hand (28 Dec
// 2026, the owner: an item's check is one run of its named tests, so no fixer's red-then-green run stands in for it).
const AGAIN = ": run vibe64-helper plan check --item N for each, or, where no automated check can cover it, write its " +
  "Checked line by hand saying how it was proven, then report again.";
// What staleItems finds when every item's proof holds.
const NONE = Object.freeze({ failed: [], unchecked: [] });

function fakeRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ cwd, files }) {
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ files });
      const passes = form.includes("required");
      return { command: ["node", "--test", ...files].join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}`,
        output: testRunOutput({ files, passes }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole-1" };
    }
  };
}

/** A plan being implemented whose item 1 has its change and its test, the test committed where the plan's changes start. */
async function world(t) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  const source = f.source.source;
  await writeFile(path.join(source, "form.js"), "export const form = { name: 'required' };\n");
  await mkdir(path.join(source, "tests"), { recursive: true });
  await writeFile(path.join(source, "tests", "form.test.js"), "// the blank name is refused\n");
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: source })).stdout.trim();
  await git("add", "--", "tests/form.test.js");
  await git("commit", "--quiet", "-m", "Before the plan", "--", "tests/form.test.js");
  await f.context.runtime.store.writeMetadataValue("session-1", "after_plan_base", await git("rev-parse", "HEAD"));
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const runner = fakeRunner();
  const { plan, revisions } = await planCommands(f, { checkRunner: runner, planCheckStack: async () => NODE });
  const check = (item) => plan({ operation: "check", item });
  // Item 1 full-ticked on its recorded pass; items 2 and 3 by hand.
  const tickAll = async () => {
    const current = await readWorkPlan(f.context);
    const text = current.text.replace("- [~] Refuse a blank name", "- [x] Refuse a blank name")
      .replace("- [ ] Show the refusal\n  Depends on: 1\n  Tests: `tests/form.test.js`",
        "- [x] Show the refusal\n  Depends on: 1\n  Tests: `tests/form.test.js`\n  Checked: by hand — its wording shows only in the browser: read it in Preview")
      .replace("- [ ] Tidy the form\n  Depends on: 1\n  Tests: refactor",
        "- [x] Tidy the form\n  Depends on: 1\n  Tests: refactor\n  Checked: by hand — it changes no behaviour: read its diff");
    return plan({ operation: "write", text, expectedRevision: current.revision, expectedProgressRevision: current.progressRevision || "" });
  };
  const change = (text) => writeFile(path.join(source, "form.js"), text);
  const stale = async () => staleItems(f.context, await readWorkPlan(f.context));
  return { f, plan, check, revisions, runner, tickAll, change, source, git, stale };
}

const refused = (message, code = "vibe64_work_plan_checks_stale") => (error) => {
  assert.equal(error.code, code);
  assert.equal(error.message, message);
  return true;
};
// An item check's record as Vibe64 writes it, on the tree given.
const recorded = (item, title, fields) => ({ item, title, files: ["tests/form.test.js"], at: "2026-12-01T09:00:00.000Z",
  command: "node --test", exit: 0, ...fields });

test("a pass on code changed since still proves the item: the finish report and the review's complete go through with no check again", async (t) => {
  const { f, plan, check, revisions, runner, tickAll, change } = await world(t);
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.equal(runner.runs.length, 1);
  await tickAll();
  // A change that is not the item's test: its recorded pass is still its proof.
  await change("export const form = { name: 'required', trimmed: true };\n");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(runner.runs.length, 1, "nothing ran again");

  // The Review and Deslop changes the code too and completes the plan with no check again.
  await change("export const form = { name: 'required', trimmed: true, max: 80 };\n");
  // The review records what checks each item, as completion needs (planItemCoverage.js).
  await coverItems(f.context);
  await plan({ operation: "complete", ...await revisions() });
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  assert.equal(runner.runs.length, 1, "nothing ran again");
});

// An item check refused before it ran anything, as a browser suite's files are: no exit.
const ranNothing = (item, title) => ({ item, title, files: ["tests/form.test.js"], at: "2026-12-01T09:00:00.000Z", passed: false,
  browserSuite: "e2e", reason: "tests/form.test.js is a test of the browser suite `e2e`, which an item check can't run", fix: "" });

test("refactor items and by-hand items are proven whatever their records say, and a pass stays proof on changed code", async (t) => {
  const { f, check, tickAll, change, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  await writeItemCheck(f.context, ranNothing(2, "Show the refusal"));
  await writeItemCheck(f.context, { ...recorded(3, "Tidy the form", { passed: true, tree: "0".repeat(64) }), files: [] });
  await tickAll();
  assert.deepEqual(await stale(), NONE);
  await change("export const form = { name: 'required', trimmed: true };\n");
  assert.deepEqual(await stale(), NONE, "item 1's pass on older code is still its proof");
});

test("a by-hand line proves the item even when its last recorded check failed or passed on older code", async (t) => {
  const { f, check, tickAll, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: false, tree: "0".repeat(64), exit: 1 }));
  await tickAll();
  assert.deepEqual(await stale(), NONE, "a failed record");
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: false, tree: "0".repeat(64), exit: 0 }));
  assert.deepEqual(await stale(), NONE, "a run before the change that didn't fail");
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: true, tree: "0".repeat(64) }));
  assert.deepEqual(await stale(), NONE, "a pass on older code");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
});

test("only an item with neither a passed check nor a by-hand line refuses: reworded since its check, or its last check failed", async (t) => {
  const { f, check, tickAll, change, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  await tickAll();
  const handoff = () => reportOutcome(f, "handoff", { involved: true });

  // Item 1's record is of its earlier wording: no pass of the item as it is now.
  const passed = (await check(1)).check;
  await writeItemCheck(f.context, { ...passed, title: "Refuse an empty name" });
  assert.deepEqual(await stale(), { ...NONE, unchecked: [1] });
  await assert.rejects(handoff(), refused(`Item 1 has no recorded check of its title and Tests line as they are now${AGAIN}`));

  // Item 1's last check failed: named as failed.
  await change("export const form = {};\n");
  assert.equal((await check(1)).check.passed, false);
  assert.deepEqual(await stale(), { ...NONE, failed: [1] });
  await assert.rejects(handoff(), refused(`Item 1 failed its last check${AGAIN}`));
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);

  await change("export const form = { name: 'required' };\n");
  assert.equal((await check(1)).check.passed, true);
  assert.deepEqual(await stale(), NONE);
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
});

test("the plan guidance says a recorded pass and a by-hand line stay the item's proof, with no check again before the plan is reported finished", () => {
  const guidance = workPlanInstructions();
  assert.ok(guidance.includes("A recorded pass stays the item's proof after later changes, and a Checked line by hand is its proof whatever its records say: no item is checked again before reporting the plan finished or completing it."));
  assert.doesNotMatch(guidance, /A pass counts only on the code it ran on/u);
});

// 28 Dec 2026, the owner: an item's check is one run of its named tests on the session's tree, and a Checked line by
// hand is for an item no automated check can cover. The refusal, the guidance and the line's form say that one rule,
// and none of them a red run or a fixer's red-then-green run. The refusal's own words are AGAIN, which "only an item
// with neither ..." above holds it to exactly.
test("the stale-check refusal, the plan guidance and the Checked line's form say one run of the item's tests, and by hand only where no check can cover it", () => {
  const guidance = workPlanInstructions();
  for (const text of [AGAIN, guidance, MANUAL_PROOF_FORM]) {
    assert.match(text, /no automated check can cover it/u);
    assert.doesNotMatch(text, /red-then-green|fixer's|seen failing|red on the commit before/u);
  }
  assert.ok(MANUAL_PROOF_FORM.startsWith("Checked: by hand — "), "stored lines keep their prefix");
  assert.ok(guidance.includes("- [x] proven: its check Vibe64 recorded passed, or, where no automated check can cover it, its " +
    "Checked line by hand says why and how it was proven."));
  assert.ok(guidance.includes("run vibe64-helper plan check --item N: Vibe64 runs exactly those files once with the Stack's runner " +
    "on the session's tree, where they must pass"));
});
