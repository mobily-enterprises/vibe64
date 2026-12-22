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
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { staleItems, treeIdentity } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";

// A passed item check counts only on the code it ran on (22 Dec 2026: items stayed proven after later changes, and
// nothing proved them again on the final code). Reporting the plan finished, or completing it in its Review and Deslop,
// is refused while an item's recorded pass ran on code that has changed since, naming the item. Checking it again runs
// it on the code as it is now, reusing its run before the change while its test files are as they were. The host's
// runner here is a fake: a named file passes where form.js refuses a blank name, in the folder it is given.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Show the refusal\n  Depends on: 1\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Tidy the form\n  Depends on: 1\n  Tests: refactor\n\n## Technical details\nCheck in form.js.\n";
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };
const AGAIN = ": run vibe64-helper plan check --item N for each, then report again.";
const STALE = `Item 1 passed on code that has changed since${AGAIN}`;
// What staleItems finds when every item's proof holds.
const NONE = Object.freeze({ stale: [], failed: [], unchecked: [], unreadable: false });

function fakeRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ runArgv, cwd, files, red }) {
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ red });
      const passes = form.includes("required");
      return { command: runArgv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}` };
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
  const stale = async () => staleItems(f.context, f.context.session, await readWorkPlan(f.context));
  return { f, plan, check, revisions, runner, tickAll, change, source, git, stale };
}

const refused = (message, code = "vibe64_work_plan_checks_stale") => (error) => {
  assert.equal(error.code, code);
  assert.equal(error.message, message);
  return true;
};
const refusedStale = refused(STALE);
// An item check's record as Vibe64 writes it, on the tree given.
const recorded = (item, title, fields) => ({ item, title, files: ["tests/form.test.js"], at: "2026-12-01T09:00:00.000Z",
  command: "node --test", exit: 0, ...fields });

test("a pass on code changed since refuses the finish report and the review's complete, naming the item; checked again it runs green only, reusing its red", async (t) => {
  const { f, plan, check, revisions, runner, tickAll, change } = await world(t);
  const first = (await check(1)).check;
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true]);
  assert.match(first.fileDigests["tests/form.test.js"], /^[a-f0-9]{64}$/u);
  await tickAll();
  // A change that is not the item's test: its pass no longer holds.
  await change("export const form = { name: 'required', trimmed: true };\n");
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), refusedStale);
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);

  // Its test file is as it was: only green runs, and the record keeps the earlier run before the change.
  const again = (await check(1)).check;
  assert.equal(again.passed, true, JSON.stringify(again));
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false], "green only");
  assert.equal(again.redReusedFrom, first.at);
  assert.deepEqual(again.red, first.red);
  assert.notEqual(again.tree, first.tree);
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);

  // The Review and Deslop changes the code: it can't complete the plan until the item is checked again.
  await change("export const form = { name: 'required', trimmed: true, max: 80 };\n");
  await assert.rejects(plan({ operation: "complete", ...await revisions() }), refusedStale);
  assert.equal((await readWorkPlan(f.context)).status, "active");
  const third = (await check(1)).check;
  assert.deepEqual([third.passed, third.redReusedFrom], [true, first.at], "the reuse names the run before the change that ran");
  assert.deepEqual(runner.runs.map((run) => run.red), [false, true, false, false]);
  // The review records what checks each item, as completion needs (planItemCoverage.js).
  await coverItems(f.context);
  await plan({ operation: "complete", ...await revisions() });
  assert.equal((await readWorkPlan(f.context)).status, "completed");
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

test("refactor items, and by-hand items whose check ran nothing, are never stale, whatever their records say: only an item proven by its recorded check is", async (t) => {
  const { f, check, tickAll, change, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  // Item 2's check ran nothing, and its by-hand line is its proof (a by-hand line exempts only a check that ran nothing).
  await writeItemCheck(f.context, ranNothing(2, "Show the refusal"));
  await writeItemCheck(f.context, { ...recorded(3, "Tidy the form", { passed: true, tree: "0".repeat(64) }), files: [] });
  await tickAll();
  assert.deepEqual(await stale(), NONE, "item 1 passed on the code as it is");
  await change("export const form = { name: 'required', trimmed: true };\n");
  assert.deepEqual(await stale(), { ...NONE, stale: [1] });
  assert.equal((await check(1)).check.passed, true);
  assert.deepEqual(await stale(), NONE);
});

test("a by-hand line never hides a check whose tests ran and failed: the item stays failed", async (t) => {
  const { f, check, tickAll, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: false, tree: "0".repeat(64), exit: 1 }));
  await tickAll();
  assert.deepEqual(await stale(), { ...NONE, failed: [2] });
  // Its tests ran and passed, but the run before the change didn't fail: they ran, so it stays failed too.
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: false, tree: "0".repeat(64), exit: 0 }));
  assert.deepEqual(await stale(), { ...NONE, failed: [2] });
  await writeItemCheck(f.context, ranNothing(2, "Show the refusal"));
  assert.deepEqual(await stale(), NONE);
});

test("a by-hand line never hides a pass on changed code; an item reworded since its check, or whose last check failed, is named so; an unreadable tree refuses", async (t) => {
  const { f, plan, check, revisions, tickAll, change, stale } = await world(t);
  assert.equal((await check(1)).check.passed, true);
  await tickAll();
  const handoff = () => reportOutcome(f, "handoff", { involved: true });

  // Item 2's check passed on older code: its pass is its proof, and its by-hand line doesn't exempt it.
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: true, tree: "0".repeat(64) }));
  assert.deepEqual(await stale(), { ...NONE, stale: [2] });
  await assert.rejects(handoff(), refused(`Item 2 passed on code that has changed since${AGAIN}`));
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: true, tree: await treeIdentity(f.context.session) }));
  assert.deepEqual(await stale(), NONE, "its pass on the code as it is holds");

  // Item 1's record is of its earlier wording: no pass of the item as it is now.
  const passed = (await check(1)).check;
  await writeItemCheck(f.context, { ...passed, title: "Refuse an empty name" });
  assert.deepEqual(await stale(), { ...NONE, unchecked: [1] });
  await assert.rejects(handoff(), refused(`Item 1 has no recorded check of its title and Tests line as they are now${AGAIN}`));

  // Item 1's last check failed: named as failed, with item 2's pass on code changed since.
  await change("export const form = {};\n");
  assert.equal((await check(1)).check.passed, false);
  assert.deepEqual(await stale(), { ...NONE, stale: [2], failed: [1] });
  await assert.rejects(handoff(), refused(`Item 2 passed on code that has changed since; item 1 failed its last check${AGAIN}`));
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);

  await change("export const form = { name: 'required' };\n");
  assert.equal((await check(1)).check.passed, true);
  // Item 2's check ran its tests and they failed: its by-hand line doesn't hide that.
  await writeItemCheck(f.context, recorded(2, "Show the refusal", { passed: false, exit: 1 }));
  assert.deepEqual(await stale(), { ...NONE, failed: [2] });
  await assert.rejects(handoff(), refused(`Item 2 failed its last check${AGAIN}`));
  // A check that ran nothing (a browser suite's files): its by-hand line is its proof.
  await writeItemCheck(f.context, ranNothing(2, "Show the refusal"));
  assert.deepEqual(await stale(), NONE);
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);

  // The session's tree can't be read (its connected repository records are invalid): nobody can tell whether item 1's
  // pass still holds, so the review can't complete the plan (Choice, R16).
  const readable = f.metadata.connected_copies;
  f.metadata.connected_copies = "{";
  assert.deepEqual(await stale(), { ...NONE, unreadable: true });
  const unreadable = "Vibe64 can't read the session's code, so it can't tell whether the items' recorded checks still hold " +
    "on it: make it readable (Save and Update say what keeps it from being read), then report again.";
  await assert.rejects(plan({ operation: "complete", ...await revisions() }), refused(unreadable, "vibe64_work_plan_checks_unreadable"));
  assert.equal((await readWorkPlan(f.context)).status, "active");
  f.metadata.connected_copies = readable;
  assert.deepEqual(await stale(), NONE);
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

test("the plan guidance says a pass counts only on the code it ran on, and to check each proven item again after a change", () => {
  for (const role of ["junior", "senior", "review"]) {
    assert.match(workPlanInstructions(role), /A pass counts only on the code it ran on: after any later change, run vibe64-helper plan check --item N again for each item it proved before reporting the plan finished or completing it; its earlier run before the change \(red\) is reused while its inputs are unchanged\./u);
  }
});
