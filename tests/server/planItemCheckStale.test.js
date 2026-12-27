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
import { rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { staleItems } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// The owner's decision, 24 Dec 2026: the fixer's own recorded red-then-green run is the item's proof, and Vibe64 no
// longer demands a separate plan check per item before handoff. A recorded pass stays the item's proof after later
// changes, and a Checked line by hand is the item's proof whatever its records say (an older or a failed check).
// Reporting the plan finished, or completing it, is refused only while a ticked item has neither: its last check failed,
// or no check of the item as it is now worded. Checking an item again on changed code reuses its run before the change
// while its test files are as they were. The host's runner here is a fake: a named file passes where form.js refuses a
// blank name, in the folder it is given.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Show the refusal\n  Depends on: 1\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Tidy the form\n  Depends on: 1\n  Tests: refactor\n\n## Technical details\nCheck in form.js.\n";
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };
// The owner's decision, 24 Dec 2026: the refusal names the fixer's red-then-green run, as the guidance and the Checked
// line's form do (it named only "the run that proved it" while they kept by-hand lines for what no check can cover).
const AGAIN = ": run vibe64-helper plan check --item N for each, or write its Checked line by hand naming the fixer's " +
  "red-then-green run (its check ids and counts), then report again.";
// What staleItems finds when every item's proof holds.
const NONE = Object.freeze({ failed: [], unchecked: [] });

function fakeRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ runArgv, cwd, files, red }) {
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ red });
      const passes = form.includes("required");
      return { command: runArgv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}`,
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
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true]);
  assert.match(first.fileDigests["tests/form.test.js"], /^[a-f0-9]{64}$/u);
  await tickAll();
  // A change that is not the item's test: its recorded pass is still its proof.
  await change("export const form = { name: 'required', trimmed: true };\n");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true], "nothing ran again");

  // The Review and Deslop changes the code too and completes the plan with no check again.
  await change("export const form = { name: 'required', trimmed: true, max: 80 };\n");
  // The review records what checks each item, as completion needs (planItemCoverage.js).
  await coverItems(f.context);
  await plan({ operation: "complete", ...await revisions() });
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true], "nothing ran again");
});

test("checked again on changed code, an item whose test file is as it was runs green only, reusing its red", async (t) => {
  const { check, runner, change } = await world(t);
  const first = (await check(1)).check;
  await change("export const form = { name: 'required', trimmed: true };\n");
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false], "green only");
  assert.equal(again.redReusedFrom, first.at);
  assert.deepEqual(again.red, first.red);
  assert.notEqual(again.tree, first.tree);
});

test("a changed test file runs red again: its earlier run before the change no longer holds", async (t) => {
  const { check, runner, source } = await world(t);
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  await writeFile(path.join(source, "tests", "form.test.js"), "// the blank name is refused, trimmed first\n");
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false, true], "green and red, both run");
  assert.equal(again.redReusedFrom, undefined);
  assert.notEqual(again.fileDigests["tests/form.test.js"], first.fileDigests["tests/form.test.js"]);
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

test("a changed package.json runs red again: its earlier run before the change no longer holds", async (t) => {
  const { check, runner, source, git } = await world(t);
  await writeFile(path.join(source, "package.json"), '{ "name": "form", "type": "module" }\n');
  await mkdir(path.join(source, "node_modules"), { recursive: true });
  await writeFile(path.join(source, "node_modules", ".package-lock.json"), '{ "name": "form", "lockfileVersion": 3, "packages": {} }\n');
  await git("add", "--", "package.json");
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.match(first.fileDigests["package.json"], /^[a-f0-9]{64}$/u);
  await writeFile(path.join(source, "package.json"), '{ "name": "form", "type": "module", "engines": { "node": ">=22" } }\n');
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false, true], "green and red, both run");
  assert.equal(again.redReusedFrom, undefined);
});

test("a connected copy that starts from another commit runs red again: its earlier run before the change used the old one", async (t) => {
  const { f, check, runner, source } = await world(t);
  const copy = path.join(path.dirname(source), "connected", "lib");
  await mkdir(copy, { recursive: true });
  const inCopy = async (...args) => (await promisify(execFile)("git", args, { cwd: copy })).stdout.trim();
  await inCopy("init", "--quiet", "--initial-branch=main");
  await inCopy("config", "user.name", "Vibe64 Test");
  await inCopy("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(copy, "lib.js"), "export const lib = {};\n");
  await inCopy("add", "-A");
  await inCopy("commit", "--quiet", "-m", "Before the plan");
  const start = await inCopy("rev-parse", "HEAD");
  f.metadata.connected_copies = JSON.stringify({ lib: { repository: "acme/lib", branch: "main", path: copy, baseCommit: start, canonicalCommit: start } });
  await rememberAfterPlanBase(f.context.runtime.store, { sessionId: "session-1", metadata: f.metadata });
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.deepEqual(first.red.connected, [{ name: "lib", commit: start }]);

  // The copy now starts from a later commit (an Update moved it): the run before the change used the earlier one.
  await writeFile(path.join(copy, "lib.js"), "export const lib = { updated: true };\n");
  await inCopy("commit", "--quiet", "-am", "Updated");
  const moved = await inCopy("rev-parse", "HEAD");
  await rememberAfterPlanBase(f.context.runtime.store, { sessionId: "session-1", metadata: f.metadata });
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false, true], "green and red, both run");
  assert.deepEqual([again.redReusedFrom, again.red.connected], [undefined, [{ name: "lib", commit: moved }]]);
});

// 23 Dec 2026: a connected copy's dependencies were given to the run before the change but never named when its
// lockfile differed from its start's, and a change to what the copy has installed still reused that run.
test("a connected copy's dependencies count as the source's do: a lockfile unlike its start's is named, and a changed install runs red again", async (t) => {
  const { f, check, runner, source } = await world(t);
  const copy = path.join(path.dirname(source), "connected", "lib");
  await mkdir(path.join(copy, "node_modules"), { recursive: true });
  const inCopy = async (...args) => (await promisify(execFile)("git", args, { cwd: copy })).stdout.trim();
  await inCopy("init", "--quiet", "--initial-branch=main");
  await inCopy("config", "user.name", "Vibe64 Test");
  await inCopy("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(copy, "package.json"), '{ "name": "lib" }\n');
  await writeFile(path.join(copy, "package-lock.json"), '{ "name": "lib", "lockfileVersion": 3 }\n');
  await inCopy("add", "--", "package.json", "package-lock.json");
  await inCopy("commit", "--quiet", "-m", "Before the plan");
  const start = await inCopy("rev-parse", "HEAD");
  f.metadata.connected_copies = JSON.stringify({ lib: { repository: "acme/lib", branch: "main", path: copy, baseCommit: start, canonicalCommit: start } });
  await rememberAfterPlanBase(f.context.runtime.store, { sessionId: "session-1", metadata: f.metadata });
  // The copy's lockfile has changed since its start, and it is installed.
  await writeFile(path.join(copy, "package-lock.json"), '{ "name": "lib", "lockfileVersion": 3, "packages": {} }\n');
  await writeFile(path.join(copy, "node_modules", ".package-lock.json"), '{ "name": "lib", "lockfileVersion": 3, "packages": {} }\n');
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.equal(first.red.dependencies, "base dependencies differ from the session's (connected/lib/package-lock.json)");

  // What the copy has installed changes: the run before the change used the earlier install.
  await writeFile(path.join(copy, "node_modules", ".package-lock.json"), '{ "name": "lib", "lockfileVersion": 3, "packages": { "": {} } }\n');
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false, true], "green and red, both run");
  assert.equal(again.redReusedFrom, undefined);
});

test("the plan guidance says a recorded pass and a by-hand line stay the item's proof, with no check again before the plan is reported finished", () => {
  const guidance = workPlanInstructions();
  assert.ok(guidance.includes("A recorded pass stays the item's proof after later changes, and a Checked line by hand is its proof whatever its records say: no item is checked again before reporting the plan finished or completing it."));
  assert.doesNotMatch(guidance, /A pass counts only on the code it ran on/u);
});

// 24 Dec 2026: the refusal told the fixer to name its run on a Checked line while the guidance, the line's form and the
// plan help kept that line for items no automated check can cover; the owner's one rule is now in all of them.
// The refusal's own words are AGAIN, which "only an item with neither ..." above holds it to exactly.
test("the stale-check refusal, the plan guidance and the Checked line's form all name the fixer's red-then-green run", () => {
  const guidance = workPlanInstructions();
  for (const text of [AGAIN, guidance, MANUAL_PROOF_FORM]) assert.match(text, /the fixer's red-then-green/u);
  assert.ok(MANUAL_PROOF_FORM.startsWith("Checked: by hand — "), "stored lines keep their prefix");
  assert.ok(guidance.includes("or its Checked line by hand names the fixer's red-then-green run (its check ids and counts) or, " +
    "where no automated check can cover it, how it was proven."));
  assert.doesNotMatch(guidance, /only for an item no automated check can cover/u);
});
