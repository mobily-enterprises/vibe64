import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import {
  readItemChecks, readWorkPlan, readWorkPlanPage, writeItemCheck, writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import {
  NO_CHECK_RUNNER, assertCheckRunner, namedCheckRecord, playwrightTestDir, recordNamedCheck, wholeCheckRefusal
} from "../../packages/vibe64-terminals/src/server/planItemChecks.js";
import { reportOf, testRunOutput } from "../fixtures/testRunOutput.js";

// An item is "Built, tests pass" only from a run Vibe64 recorded: `vibe64-helper plan check --item N` runs the test
// files the item's Tests line names once, on the session's tree, through the host's check runner, with the runner the
// Stack declares (namedFilesPlan). The host's runner here is a fake: it reads the form under test in the folder it is
// given.

const PLAN = (tests) => "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  `- [~] Refuse a blank name\n  Depends on: none\n  Tests: ${tests}\n- [ ] Show the refusal\n  Depends on: 1\n\n## Technical details\nCheck in form.js.\n`;
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };

/**
 * The host's check runner: a named file passes where form.js refuses a blank name. Like a host's, it routes named files
 * by the Stack in the folder it runs in: one whose genesis/stack.md declares no `## Test files` runs nothing.
 */
function fakeRunner({ always = null } = {}) {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ runArgv, listArgv, cwd, files }) {
      const stack = await readFile(path.join(cwd, "genesis", "stack.md"), "utf8").catch(() => null);
      if (stack !== null && !stack.includes("## Test files")) {
        return { refusal: { reason: "nothing was run: the Stack declares no Test files to route the named files by", fix: "" } };
      }
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ runArgv, listArgv, cwd, worktree: cwd.includes(`${path.sep}check-copies${path.sep}`) });
      const passes = always ?? form.includes("required");
      return { command: runArgv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}`,
        output: testRunOutput({ files, passes, runner: reportOf(runArgv) }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole-1" };
    }
  };
}

async function world(t, tests, { runner = fakeRunner(), stack = NODE, onBase = [], answerBy, browserChecksMs, published } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN(tests));
  // The item's change and its test, not committed yet.
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required' };\n");
  await mkdir(path.join(f.source.source, "tests"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "form.test.js"), "// the blank name is refused\n");
  await writeFile(path.join(f.source.source, "tests", "test_threads.py"), "def test_threads(): pass\n");
  if (onBase.length) await commitBase(f, onBase);
  // Junior implements the plan: the turn the plan commands run in.
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const { plan } = await planCommands(f, {
    checkRunner: runner, planCheckStack: async (root) => (typeof stack === "function" ? stack(root) : stack), planCheckAnswerBy: answerBy,
    planCheckBrowserChecksMs: browserChecksMs,
    ...(published ? { publishSessionChanged: async () => published() } : {})
  });
  const check = (item) => plan({ operation: "check", item });
  return { f, plan, check, runner };
}
/** Commits `files` as they are now and makes that commit where the plan's changes start: they exist on its base. */
async function commitBase(f, files) {
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
  await git("add", "--", ...files);
  await git("commit", "--quiet", "-m", "Before the plan", "--", ...files);
  await f.context.runtime.store.writeMetadataValue("session-1", "after_plan_base", await git("rev-parse", "HEAD"));
}
const itemStatus = async (f) => (await readWorkPlan(f.context)) && (await readWorkPlanPage(f.context)).itemChecks;

test("a claimed pass with no Vibe64 run is refused: an agent's Checked line moves nothing", async (t) => {
  const { f, plan } = await world(t, "`tests/form.test.js`");
  const current = await readWorkPlan(f.context);
  await assert.rejects(plan({ operation: "write", text: current.text.replace("  Tests: `tests/form.test.js`",
    "  Tests: `tests/form.test.js`\n  Checked: node --test tests/form.test.js, 1 pass"),
  expectedRevision: current.revision, expectedProgressRevision: current.progressRevision || "" }), { code: "vibe64_work_plan_check_unrecorded" });
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
});

// The owner, 9 Dec 2026: only proven, or not provable / otherwise proved, things go to Review and Deslop. A full tick is
// a turn's claim the item is proven: Vibe64 takes it only with the proof.
test("a full tick needs proof: refused without a recorded pass or a Checked line by hand, naming the item and both fixes, and taken with either", async (t) => {
  const { f, plan, check } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const write = async (edit) => {
    const current = await readWorkPlan(f.context);
    return plan({ operation: "write", text: edit(current.text), expectedRevision: current.revision, expectedProgressRevision: current.progressRevision || "" });
  };
  const tickFirst = (text) => text.replace("- [~] Refuse a blank name", "- [x] Refuse a blank name");
  await assert.rejects(write(tickFirst), (error) => {
    assert.equal(error.code, "vibe64_work_plan_tick_unproven");
    assert.equal(error.message, "Not proven, so not ticked - [x]: item 1, “Refuse a blank name”. Vibe64 recorded no passing check for it, " +
      "and no Checked line says how it was proven by hand. For each, run vibe64-helper plan check --item N and full-tick it (- [x]) once its " +
      "check passes, or write under it \"  Checked: by hand — <why no automated check can cover it, and how it was proven>\" and full-tick " +
      "it. Nothing changed.");
    return true;
  });
  assert.match((await readWorkPlan(f.context)).text, /- \[~\] Refuse a blank name/u, "nothing changed");
  // An item no automated check covers: its Checked line by hand is its proof, and the plan view shows it.
  await assert.rejects(write((text) => text.replace("- [ ] Show the refusal", "- [x] Show the refusal")), { code: "vibe64_work_plan_tick_unproven" });
  await write((text) => text.replace("- [ ] Show the refusal\n  Depends on: 1", "- [x] Show the refusal\n  Depends on: 1\n" +
    "  Checked: by hand — its wording shows only in the browser: read it in Preview"));
  // Its recorded pass is the first item's proof.
  assert.equal((await check(1)).check.passed, true);
  await write(tickFirst);
  const page = await readWorkPlanPage(f.context);
  assert.match(page.text, /- \[x\] Refuse a blank name[\s\S]*- \[x\] Show the refusal\n {2}Depends on: 1\n {2}Checked: by hand — /u);
  assert.deepEqual([page.current.step.step, page.current.step.items], ["review", 2]);
});

test("plan check runs the item's named test files once, on the session's tree, and only that record makes it Built, tests pass", async (t) => {
  // The test is on the plan's base too, where its tests fail: the check never runs there.
  const { f, check, runner } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => [run.cwd, run.runArgv.join(" ")]), [[f.source.source, "node --test tests/form.test.js"]]);
  assert.deepEqual([result.check.exit, result.check.runId, result.check.label], [0, "run-1", "unit"]);
  assert.equal(result.check.red, undefined, "no run before the change");
  assert.match(result.check.tree, /^[a-f0-9]{64}$/u);
  assert.equal(await stat(path.join(path.dirname(f.source.source), "check-copies")).then(() => true, () => false), false, "no copy is made");
  assert.deepEqual((await readItemChecks(f.context)).map((record) => [record.item, record.passed, record.runId]), [[1, true, "run-1"]]);
  const page = await readWorkPlanPage(f.context);
  assert.equal(page.current.step.tested, 1);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.passed]), [[1, true]]);
});

test("an item whose tests pass is Built, tests pass, however the code before the plan's changes runs them", async (t) => {
  const { f, check, runner } = await world(t, "`tests/form.test.js`", { runner: fakeRunner({ always: true }), onBase: ["tests/form.test.js"] });
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.equal(runner.runs.length, 1);
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 1);
});

test("files no part would say it lists are refused with the first such part's reason, the one they most likely belong to", async (t) => {
  const parts = { verification: [{ label: "unit", argv: ["node", "--test"] }, { label: "browser", argv: ["npx", "playwright", "test"] }], testFiles: [], scripts: {} };
  const base = fakeRunner();
  const runner = { runs: base.runs, runWhole: base.runWhole,
    runNamedFiles: async (request) => ({ refusal: { reason: `${request.label}'s runner did not list its files`, fix: "" } }) };
  const { check } = await world(t, "`tests/form.test.js`", { runner, stack: parts });
  assert.equal((await check(1)).check.reason, "unit's runner did not list its files");
});

/** fakeRunner, but the runs `which` picks print no test of the item's and exit `exit`, or answer no output. */
function emptyRuns(which, { exit = 0, silent = false } = {}) {
  const base = fakeRunner();
  return { runs: base.runs, runWhole: base.runWhole, async runNamedFiles(request) {
    const answer = await base.runNamedFiles(request);
    if (!which(request)) return answer;
    const { output: _output, ...rest } = answer;
    return silent ? { ...rest, exit } : { ...rest, exit, output: testRunOutput({ files: [], passes: exit === 0 }) };
  } };
}

// Ticket #199: an item's check read "ran none of" its tests, though they ran. Its one run on the session's tree is
// judged by its exit alone: a run that exits 0 passes, whatever its output prints.
test("an item's run that exits 0 passes, whatever its output prints, and never reads as having run none of its tests", async (t) => {
  for (const silent of [false, true]) {
    const runner = emptyRuns(() => true, { exit: 0, silent });
    const { f, check } = await world(t, "`tests/form.test.js`", { runner });
    const result = (await check(1)).check;
    assert.equal(result.passed, true, JSON.stringify(result));
    assert.equal(result.reason, undefined);
    assert.doesNotMatch(JSON.stringify(result), /ran none of/u);
    assert.equal(runner.runs.length, 1);
    assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 1);
  }
});

test("an item check names the item it can't check: one the plan doesn't have, or one with no Tests line", async (t) => {
  const { check, runner } = await world(t, "`tests/form.test.js`");
  await assert.rejects(check(9), { code: "vibe64_plan_check_item_missing" });
  await assert.rejects(check(2), { code: "vibe64_plan_check_tests_missing", message: /^Item 2 names no tests: /u });
  assert.equal(runner.runs.length, 0);
});

test("a refactor item has no run of its own: Tests: refactor is exempt, and it is full-ticked with a Checked line by hand", async (t) => {
  const { check, runner } = await world(t, "refactor");
  const result = await check(1);
  assert.deepEqual([result.refactor, runner.runs.length], [true, 0]);
  assert.match(result.message, /changes no behaviour/u);
  assert.match(result.message, /No item check covers it, so full-tick it with a line under it saying how you proved it: " {2}Checked: by hand — /u);
});

test("a pytest item runs through the Stack's own runner, its listing first, never a hard-coded command", async (t) => {
  const python = { verification: [{ label: "python", argv: ["pytest"] }], testFiles: [], scripts: {} };
  const { check, runner } = await world(t, "`tests/test_threads.py`", { stack: python });
  await check(1);
  assert.deepEqual(runner.runs[0].runArgv, ["pytest", "tests/test_threads.py"]);
  assert.deepEqual(runner.runs[0].listArgv, ["pytest", "--collect-only", "-q", "tests/test_threads.py"]);
});

// A Stack of several parts, each listing only its own files (6 Dec 2026): every named file
// went to every part in turn, each refused it, and the item said the last part's refusal. Each file now goes to the
// part whose listing names it (the host's refusal says which it does, `listed`), each part runs once with its own
// files, and only a file no part lists is refused, by name.
test("an item's files of several parts each run with the part whose listing names them, and a file no part lists is refused", async (t) => {
  const parts = {
    verification: [{ label: "unit", argv: ["node", "--test"] }, { label: "browser", argv: ["npx", "playwright", "test"] }],
    testFiles: [],
    scripts: {}
  };
  const owns = { unit: ["tests/form.test.js"], browser: ["tests/e2e/form.spec.js"] };
  const base = fakeRunner();
  const runner = {
    runs: base.runs,
    runWhole: base.runWhole,
    async runNamedFiles(request) {
      const listed = request.files.filter((file) => owns[request.label].includes(file));
      if (listed.length < request.files.length) {
        return { refusal: { reason: `${request.label} lists ${listed.length} files for the ${request.files.length} named`, fix: "", listed } };
      }
      return base.runNamedFiles(request);
    }
  };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.js"]);
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(base.runs.map((run) => run.runArgv.join(" ")), ["node --test tests/form.test.js", "npx playwright test tests/e2e/form.spec.js"],
    "each part ran once, with its own files");
  assert.deepEqual([result.check.label, result.check.exit, result.check.runId], ["unit, browser", 0, "run-1 run-2"]);
  assert.equal(result.check.command, "node --test tests/form.test.js; npx playwright test tests/e2e/form.spec.js");

  // A file no part lists is refused by name, whatever the other parts ran (on a changed tree: a passed check of the
  // same tree is not run again).
  owns.browser = [];
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows, again\n");
  const refused = (await check(1)).check;
  assert.equal(refused.passed, false, JSON.stringify(refused));
  // 7 Dec 2026: such a file read as "… are not files of <the last part>", naming a part that was never its own.
  assert.equal(refused.reason, "no part of the Verification lists tests/e2e/form.spec.js");
  assert.match(refused.fix, /## Test files \(vibe64-helper spec test-files\)/u);
});

// 23 Dec 2026: several parts' answer took a part with no exit (a host's run ended by a signal) as exit 0, so the item
// passed on a part that never finished; one part's answer with no exit fails the item.
test("several parts' run fails when a part answers no exit status, as one part's does", async (t) => {
  const parts = {
    verification: [{ label: "unit", argv: ["node", "--test"] }, { label: "browser", argv: ["npx", "playwright", "test"] }],
    testFiles: [],
    scripts: {}
  };
  const owns = { unit: ["tests/form.test.js"], browser: ["tests/e2e/form.spec.js"] };
  const base = fakeRunner();
  const runner = {
    runs: base.runs,
    runWhole: base.runWhole,
    async runNamedFiles(request) {
      const listed = request.files.filter((file) => owns[request.label].includes(file));
      if (listed.length < request.files.length) return { refusal: { reason: "not all listed", fix: "", listed } };
      const answer = await base.runNamedFiles(request);
      return request.label === "browser" ? { ...answer, exit: null } : answer;
    }
  };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.js"]);
  const result = (await check(1)).check;
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.equal(result.exit, null);
});

// 6 Dec 2026: a part whose runner takes only some kinds of file (go test, only _test.go files) was dropped for an item
// that names others too, so its files ran nowhere.
test("a part whose runner takes only some of an item's files runs those, and the rest run with the part that takes them", async (t) => {
  const parts = { verification: [{ label: "go", argv: ["go", "test"] }, { label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };
  const { f, check, runner } = await world(t, "`svc/a_test.go`, `tests/form.test.js`", { stack: parts, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "svc"), { recursive: true });
  await writeFile(path.join(f.source.source, "svc", "a_test.go"), "package svc\n");
  await commitBase(f, ["svc/a_test.go"]);
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => run.runArgv.join(" ")), ["go test ./svc", "node --test tests/form.test.js"]);
});

test("files a part listed and then ran nothing are refused with that part's own reason, never as files no part lists", async (t) => {
  const parts = { verification: [{ label: "unit", argv: ["node", "--test"] }, { label: "browser", argv: ["npx", "playwright", "test"] }], testFiles: [], scripts: {} };
  const base = fakeRunner();
  let browser = (files) => ({ refusal: { reason: "the test machine is gone", fix: "start one", listed: files } });
  const runner = { runs: base.runs, runWhole: base.runWhole,
    runNamedFiles: async (request) => (request.label === "browser" ? browser(request.files)
      : request.files.every((file) => file.endsWith(".test.js")) ? base.runNamedFiles(request)
        : { refusal: { reason: "unit lists fewer", fix: "", listed: request.files.filter((file) => file.endsWith(".test.js")) } }) };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  assert.equal((await check(1)).check.reason, "the test machine is gone");
  // A host that doesn't say which files its listing names: its own reason too, though another part ran.
  browser = () => ({ refusal: { reason: "nothing was run: the browser suite can't list here", fix: "" } });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows, again\n");
  assert.equal((await check(1)).check.reason, "nothing was run: the browser suite can't list here");
});

test("a check that can't read the Stack, or whose run throws, says why on the item: none leaves it silently untested", async (t) => {
  let stack = () => {
    throw new Error("genesis/stack.md: ## Test files line 2 is malformed");
  };
  const { f, check } = await world(t, "`tests/form.test.js`", { stack: () => stack() });
  assert.equal((await check(1)).check.reason, "The Stack's checks can't be read: genesis/stack.md: ## Test files line 2 is malformed");
  stack = () => NODE;
  // A test file deleted in the plan: the runner can't read it.
  await rm(path.join(f.source.source, "tests", "form.test.js"));
  const gone = (await check(1)).check;
  assert.equal(gone.passed, false);
  assert.match(gone.reason, /^Its run on the session's tree could not be made: ENOENT/u);
  assert.deepEqual((await itemStatus(f)).map((entry) => [entry.item, entry.reason]), [[1, gone.reason]]);
});

test("items checked together each keep their record: the records file is written one check at a time", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`");
  await Promise.all(Array.from({ length: 8 }, (_, index) => writeItemCheck(f.context, { item: index + 1, title: `Item ${index + 1}`, files: [], passed: false })));
  assert.deepEqual((await readItemChecks(f.context)).map((record) => record.item).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a browser suite's files are refused by the Stack's suite where the host runs no browser checks, never run with a Verification runner, saying how to prove them by hand", async (t) => {
  // mobilynet's Stack, 10 Dec 2026: its specs went to `npm run verify`'s Node runner, which failed them all.
  const scripts = { verify: "jskit test", "test:e2e": "playwright test tests/e2e" };
  const stack = {
    verification: [{ label: "application", argv: ["npm", "run", "verify"] }], testFiles: [], scripts,
    browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts }]
  };
  // A host's runner that doesn't say it runs browser checks (no `runsBrowserChecks`).
  const runner = fakeRunner();
  assert.equal(runner.runsBrowserChecks, undefined);
  const { check } = await world(t, "`tests/e2e/form.spec.ts`, `tests/form.test.js`", { stack, runner });
  const { check: refused } = await check(1);
  assert.equal(refused.passed, false);
  assert.equal(refused.browserSuite, "e2e");
  assert.match(refused.reason, /^tests\/e2e\/form\.spec\.ts is a test of the browser suite `e2e` \(test target `test-app`\)/u);
  assert.match(refused.fix, /`vibe64-helper playwright --target test-app test tests\/e2e\/form\.spec\.ts`/u);
  assert.match(refused.fix, /tests\/form\.test\.js with `vibe64-helper check`/u);
  assert.match(refused.fix, /Checked: by hand/u);
  assert.equal(runner.runs.length, 0, "nothing ran with the Verification's runner");
  // A host that runs browser checks, but no Verification check runs the suite: refused the same, never sent to the Node runner.
  runner.runsBrowserChecks = async () => true;
  const { check: again } = await check(1);
  assert.deepEqual([again.passed, again.browserSuite, again.reason, again.fix], [false, "e2e", refused.reason, refused.fix]);
  assert.equal(runner.runs.length, 0, "the spec never went to the Node runner");
});

// Plan item 10: a host whose runner runs browser checks (a test machine) runs an item's specs through the Verification
// check that runs their suite like any file, rather than asking for a proof by hand.
const BROWSER_SCRIPTS = { verify: "jskit test", "test:e2e": "playwright test tests/e2e" };
const BROWSER_STACK = {
  verification: [{ label: "application", argv: ["npm", "run", "verify"] }, { label: "e2e", argv: ["npm", "run", "test:e2e"] }],
  testFiles: [], scripts: BROWSER_SCRIPTS,
  browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts: BROWSER_SCRIPTS }]
};
/** A spec of the suite `e2e`, committed where the plan's changes start. */
async function specOnBase(f) {
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.ts"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.ts", "tests/form.test.js"]);
}

test("a host that runs browser checks runs an item's spec through the Verification check that runs its suite", async (t) => {
  const runner = Object.assign(fakeRunner(), { runsBrowserChecks: async () => true });
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.browserSuite, undefined);
  assert.deepEqual(runner.runs.map((run) => [run.worktree, run.runArgv.join(" ")]), [[false, "npm run test:e2e -- tests/e2e/form.spec.ts"]],
    "on the tree, with the suite's own check, unsharded");
  assert.deepEqual([result.label, result.exit], ["e2e", 0]);
});

test("an item of a spec and a Node test runs each through its own Verification check, no longer refused whole", async (t) => {
  const runner = Object.assign(fakeRunner(), { runsBrowserChecks: async () => true });
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`, `tests/form.test.js`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(runner.runs.map((run) => run.runArgv.join(" ")), ["npm run verify -- tests/form.test.js", "npm run test:e2e -- tests/e2e/form.spec.ts"],
    "the Node runner never gets the spec");
  assert.equal(result.label, "application, e2e");
});

// F91, 27 Dec 2026: a project whose Stack declares its specs only as a Browser suite (its Verification runs no
// Playwright) had every spec refused, though its host ran browser checks on test machines: a host whose runner runs a
// suite's named files (`runSuiteFiles`) runs them through the suite's own command, as any file.
const SUITE_SCRIPTS = { verify: "jskit test", "test:e2e": "playwright test" };
const SUITE_ONLY_STACK = {
  verification: [{ label: "application", argv: ["npm", "run", "verify"] }], testFiles: [], scripts: SUITE_SCRIPTS,
  browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts: SUITE_SCRIPTS, testDir: "tests/e2e" }]
};
/** A host's runner that runs browser checks (`browserChecks`) and a suite's named files, keeping what each route was asked. */
function suiteRunner({ browserChecks = true } = {}) {
  const runner = Object.assign(fakeRunner(), { runsBrowserChecks: async () => browserChecks, nodeAsks: [], suiteAsks: [] });
  const ran = runner.runNamedFiles;
  runner.runNamedFiles = (request) => {
    runner.nodeAsks.push(request.files);
    return ran(request);
  };
  runner.runSuiteFiles = (request) => {
    runner.suiteAsks.push(request);
    return ran(request);
  };
  return runner;
}
const SPEC_RUN = ["npm", "run", "test:e2e", "--", "tests/e2e/form.spec.ts"];

test("a host that runs a Browser suite's named files runs an item's spec through the suite's own command, on the tree", async (t) => {
  const runner = suiteRunner();
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: SUITE_ONLY_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.browserSuite, undefined);
  assert.deepEqual(runner.suiteAsks.map(({ suite, workdir, files, runArgv, listArgv, cwd }) => [suite, workdir, files, runArgv, listArgv, cwd]), [[
    "e2e", ".", ["tests/e2e/form.spec.ts"], SPEC_RUN, ["npm", "run", "--silent", "--ignore-scripts", "test:e2e", "--", "--list", "tests/e2e/form.spec.ts"],
    f.source.source
  ]], "on the tree, through the suite");
  assert.deepEqual(runner.nodeAsks, [], "the Verification's Node runner never gets the spec");
  assert.deepEqual([result.label, result.ranWith, result.exit], ["suite e2e", "suite e2e: playwright test", 0]);
});

test("a host that runs no browser checks now never runs a suite's spec, though its runner could", async (t) => {
  const runner = suiteRunner({ browserChecks: false });
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: SUITE_ONLY_STACK, runner });
  await specOnBase(f);
  const { check: refused } = await check(1);
  assert.deepEqual([refused.passed, refused.browserSuite], [false, "e2e"]);
  assert.match(refused.reason, /^tests\/e2e\/form\.spec\.ts is a test of the browser suite `e2e` \(test target `test-app`\)/u);
  assert.deepEqual([runner.suiteAsks, runner.nodeAsks], [[], []], "nothing ran");
});

test("an item of a suite's spec and a Node test runs each through its own route: the spec through the suite, the test through its part", async (t) => {
  const runner = suiteRunner();
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`, `tests/form.test.js`", { stack: SUITE_ONLY_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(runner.nodeAsks, [["tests/form.test.js"]], "the Node part never gets the spec");
  assert.deepEqual(runner.suiteAsks.map(({ files }) => files), [["tests/e2e/form.spec.ts"]]);
  assert.deepEqual([result.label, result.ranWith], ["application, suite e2e", "application: jskit test; suite e2e: playwright test"]);
});

test("a Verification check that runs the suite still takes its spec, the suite's own route unasked", async (t) => {
  const runner = suiteRunner();
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual([result.label, runner.suiteAsks.length, runner.nodeAsks.length], ["e2e", 0, 1]);
});

// Review R15: the runner's runsBrowserChecks is a method, asked once by each item check that names a suite's files, so
// machines added or removed since the editor started count, and a host whose answer hangs costs the check a bounded wait.
/** A runner whose runsBrowserChecks answers as `answer()` does, counting its calls. */
function askedRunner(answer) {
  const runner = fakeRunner();
  runner.asked = 0;
  runner.runsBrowserChecks = () => {
    runner.asked += 1;
    return answer();
  };
  return runner;
}

test("a host whose runner answers that it runs no browser checks has the spec refused, and is asked again by the next check", async (t) => {
  let answer = false;
  const runner = askedRunner(async () => answer);
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: refused } = await check(1);
  assert.deepEqual([refused.passed, refused.browserSuite], [false, "e2e"]);
  assert.match(refused.fix, /`vibe64-helper playwright --target test-app test tests\/e2e\/form\.spec\.ts`/u);
  assert.equal(runner.runs.length, 0, "nothing ran");
  assert.equal(runner.asked, 1, "asked once by the check");
  // A test machine added since: the next check sees it.
  answer = true;
  const { check: ran } = await check(1);
  assert.equal(ran.passed, true, JSON.stringify(ran));
  assert.equal(runner.asked, 2, "asked again by the next check, once");
});

test("a host whose runner never answers, or throws, has the spec refused once the wait ends", async (t) => {
  const runner = askedRunner(() => new Promise(() => {}));
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner, browserChecksMs: 20 });
  await specOnBase(f);
  const { check: refused } = await check(1);
  assert.deepEqual([refused.passed, refused.browserSuite, runner.asked, runner.runs.length], [false, "e2e", 1, 0]);
  runner.runsBrowserChecks = () => {
    runner.asked += 1;
    throw new Error("mobilynet is unreachable");
  };
  const { check: thrown } = await check(1);
  assert.deepEqual([thrown.passed, thrown.browserSuite, runner.asked, runner.runs.length], [false, "e2e", 2, 0]);
});

test("an item naming no browser suite's file never asks the runner whether it runs browser checks", async (t) => {
  const runner = askedRunner(async () => true);
  const { check } = await world(t, "`tests/form.test.js`", { stack: BROWSER_STACK, onBase: ["tests/form.test.js"], runner });
  assert.equal((await check(1)).check.passed, true);
  assert.equal(runner.asked, 0);
});

// A project, 10 Dec 2026: its test:e2e became `playwright test`, its folder only in the config's testDir, and the item's
// spec went to the Node runner, which failed it 0/1.
test("a suite whose command names no folder owns the specs under its config's testDir, read from the config", async (t) => {
  const scripts = { verify: "jskit test", "test:e2e": "playwright test" };
  const stack = {
    verification: [{ label: "application", argv: ["npm", "run", "verify"] }], testFiles: [], scripts,
    browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts, testDir: "tests/e2e" }]
  };
  const { check, runner } = await world(t, "`tests/e2e/form.spec.ts`, `tests/form.test.js`", { stack });
  const { check: refused } = await check(1);
  assert.equal(refused.browserSuite, "e2e");
  assert.match(refused.fix, /`vibe64-helper playwright --target test-app test tests\/e2e\/form\.spec\.ts`/u);
  assert.equal(runner.runs.length, 0, "the spec never went to the Node runner");

  const root = await mkdtemp(path.join(os.tmpdir(), "playwright-test-dir-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "e2e-config"), { recursive: true });
  await writeFile(path.join(root, "playwright.config.mjs"), 'export default defineConfig(browserTestConfig({ testDir: "./tests/e2e" }));\n');
  await writeFile(path.join(root, "e2e-config", "smoke.config.ts"), "export default { testDir: '../tests/smoke' };\n");
  assert.equal(await playwrightTestDir(root, ["playwright", "test"]), "tests/e2e");
  assert.equal(await playwrightTestDir(root, ["playwright", "test", "--config", "e2e-config/smoke.config.ts"]), "tests/smoke");
  assert.equal(await playwrightTestDir(root, ["playwright", "test", "--config=e2e-config/smoke.config.ts"]), "tests/smoke");
  await writeFile(path.join(root, "playwright.config.mjs"), "export default defineConfig({ testDir: TEST_DIR });\n");
  assert.equal(await playwrightTestDir(root, ["playwright", "test"]), null, "a testDir that isn't plain text places nothing");
  // Of several configs, the one Playwright loads: .ts, .js, .mts, .mjs, .cts, .cjs, in that order.
  await writeFile(path.join(root, "playwright.config.mts"), 'export default { testDir: "./tests/mts" };\n');
  assert.equal(await playwrightTestDir(root, ["playwright", "test"]), "tests/mts", "a .mts is loaded before a .mjs");
  await writeFile(path.join(root, "playwright.config.js"), 'export default { testDir: "./tests/js" };\n');
  assert.equal(await playwrightTestDir(root, ["playwright", "test"]), "tests/js", "a .js is loaded before a .mts");
});

test("a runner Vibe64 doesn't know leaves the item Built with the reason and the fix, and runs nothing", async (t) => {
  const make = { verification: [{ label: "unit", argv: ["make", "test"] }], testFiles: [], scripts: {} };
  const { f, check, runner } = await world(t, "`tests/form.test.js`", { stack: make });
  const result = await check(1);
  assert.equal(result.check.passed, false);
  assert.match(result.check.reason, /no test runner Vibe64 can ask/u);
  assert.match(result.check.fix, /## Test files/u);
  assert.equal(runner.runs.length, 0);
  const shown = await itemStatus(f);
  assert.deepEqual(shown.map((entry) => [entry.item, entry.passed, Boolean(entry.reason)]), [[1, false, true]]);
});

test("a check that passed on the same tree is never run again: its record comes back", async (t) => {
  const { check, runner } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const first = await check(1);
  const again = await check(1);
  assert.deepEqual([again.already, again.check.runId, runner.runs.length], [true, first.check.runId, 1]);
});

/**
 * A host runner whose runs wait at a gate until the test opens it: each run says its check's id when it starts
 * (`onStarted`, as a host's check is created before it runs), and `reached` resolves once the first run has started.
 */
function gatedRunner() {
  const inner = fakeRunner();
  let open;
  let reach;
  const gate = new Promise((resolve) => { open = resolve; });
  const reached = new Promise((resolve) => { reach = resolve; });
  const started = [];
  return {
    runs: inner.runs, started, open, reached,
    async runNamedFiles(request) {
      started.push(`check-${started.length + 1}`);
      request.onStarted?.(started.at(-1));
      reach();
      await gate;
      return inner.runNamedFiles(request);
    },
    runWhole: inner.runWhole
  };
}
/** Lets pending I/O callbacks and promise reactions run, a bounded number of event loop turns, never a timed wait. */
async function settle(done, turns = 200) {
  for (let turn = 0; turn < turns && !done(); turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

test("a plan check answers by its deadline while its check goes on, naming the check it runs, and a repeat call gives that check's result", async (t) => {
  // 7 Dec 2026: an item's check waited past an agent command's 30-minute limit, so the command was stopped with
  // nothing to come back to. The call answers before the limit (the deadline is the test's own here), the check goes
  // on and records its result, and the next call of the same item gives that result without running it again.
  const runner = gatedRunner();
  // The call's deadline, reached when the test says (a call that never asks for one has none to reach).
  let deadline = () => {};
  const answerBy = () => new Promise((resolve) => { deadline = resolve; });
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"], answerBy, published: () => end() });
  let answered = null;
  const first = check(1).then((answer) => { answered = answer; });
  await runner.reached;
  deadline();
  await settle(() => answered);
  runner.open();
  await first;
  assert.deepEqual(answered, {
    ok: true,
    item: 1,
    running: true,
    checks: ["check-1"],
    message: "Item 1's check goes on (running check check-1). Run vibe64-helper plan check --item 1 again: it waits for that check and gives its result, and starts no second one."
  });
  // The check went on without its caller, ran and recorded its result.
  await ended;
  assert.deepEqual((await readItemChecks(f.context)).map((record) => [record.item, record.passed]), [[1, true]]);
  const again = await check(1);
  assert.deepEqual([again.check.passed, again.check.runId, again.already, runner.started.length], [true, "run-1", undefined, 1],
    "the repeat call gives the check's own result and runs nothing again");
});

/**
 * A call's answer time that never comes, and `joined(n)`: resolves once `n` calls have joined or begun their item's
 * check (each asks for its answer time just after, planCheckRuns.js), so a test opens its runner only once they have.
 */
function neverAnswering() {
  let calls = 0;
  const waiters = [];
  return {
    answerBy() {
      calls += 1;
      for (const waiter of waiters.filter(({ n }) => calls >= n)) waiter.resolve();
      return new Promise(() => {});
    },
    joined: (n) => new Promise((resolve) => {
      if (calls >= n) resolve();
      else waiters.push({ n, resolve });
    })
  };
}

test("a plan check of an item whose check is still going waits for that check, never starting a second one beside it", async (t) => {
  // 7 Dec 2026: an agent started the same item's check again while the first still ran, and the two clashed on the
  // session's test databases.
  const runner = gatedRunner();
  const calls = neverAnswering();
  const { check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"], answerBy: calls.answerBy });
  const first = check(1);
  await runner.reached;
  const second = check(1);
  await calls.joined(2);
  runner.open();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.check.passed, true, JSON.stringify(one));
  assert.deepEqual(two, one, "the second call gives the running check's own result");
  assert.deepEqual(runner.started, ["check-1"], "one run, of one check");
});

// The review, 28 Dec 2026: a second call joined the running check whatever changed since it began, so the tree it
// answered for was not the one asked about. It joins only a check of the same tree, title and files.
test("a plan check of an item whose tree changed since its running check began starts a fresh run, never joining it", async (t) => {
  const runner = gatedRunner();
  const calls = neverAnswering();
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, answerBy: calls.answerBy });
  const first = check(1);
  await runner.reached;
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  const second = check(1);
  await calls.joined(2);
  runner.open();
  const [one, two] = await Promise.all([first, second]);
  assert.deepEqual(runner.started, ["check-1", "check-2"], "a second run, on the changed tree");
  assert.deepEqual([one.check.passed, two.check.passed], [true, true], JSON.stringify([one, two]));
  assert.notEqual(two.check.tree, one.check.tree, "each answers for its own tree");
});

test("the host's check asks Vibe64 first: no whole Verification during Implementation, and no rerun of a passed named check", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`");
  assert.match(await wholeCheckRefusal(f.context), /^A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N\.$/u);
  const named = { argv: ["node", "--test"], files: ["tests/form.test.js"] };
  assert.equal(await namedCheckRecord(f.context, f.context.session, named), null);
  await recordNamedCheck(f.context, f.context.session, { ...named, command: "node --test tests/form.test.js", counts: { pass: 1 }, exit: 0, runId: "run-9" });
  assert.equal((await namedCheckRecord(f.context, f.context.session, named))?.runId, "run-9");
  // Another change to the tree runs it again.
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  assert.equal(await namedCheckRecord(f.context, f.context.session, named), null);
  // A host's runner is checked when it is received.
  assert.equal(NO_CHECK_RUNNER, null);
  assert.throws(() => assertCheckRunner({ runNamedFiles: () => {} }), /runNamedFiles and runWhole/u);
});

// The owner, 12 Dec 2026: a deep test pass measures the suite before its work, which no plan rule named for it allows: a
// plan's whole run is refused but from its starting tree, the code before its changes, which any plan may measure.
test("a plan's whole run is refused but from its starting tree: a checkout of the commit its changes start from, nothing changed", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const { createCheckPolicy } = await import("@local/vibe64-terminals/server/hostChecks");
  const policy = createCheckPolicy({ project: {
    createSessionStore: async ({ sessionId }) => (sessionId === "session-1" ? f.context.runtime.store : null),
    createRuntimeWithoutSource: async () => ({ stateRoot: f.context.runtime.stateRoot })
  } });
  const git = async (cwd, ...args) => (await promisify(execFile)("git", args, { cwd })).stdout.trim();
  const start = await git(f.source.source, "rev-parse", "HEAD");
  // The session's own tree holds the plan's changes (form.js, not committed): refused, saying where the run may go.
  const refused = await policy.wholeCheckRefusal("session-1", { treeRoot: f.source.source });
  assert.equal(refused.refusal.reason, "A plan's turns never run the whole Verification: run an item's own tests with "
    + `vibe64-helper plan check --item N. Only the code before the plan's changes runs whole: from a worktree of ${start}, its starting commit, with nothing changed.`);
  const base = path.join(f.source.source, ".worktrees", "base");
  await git(f.source.source, "worktree", "add", "--quiet", "--detach", base, start);
  assert.equal(await policy.wholeCheckRefusal("session-1", { treeRoot: base }), null);
  // A change there is no longer the code before the plan.
  await writeFile(path.join(base, "tests", "form.test.js"), "// changed\n");
  assert.ok((await policy.wholeCheckRefusal("session-1", { treeRoot: base }))?.refusal);
  // A person's Run of the full test suite names no checkout: refused while the plan is built, as before.
  assert.match(await wholeCheckRefusal(f.context), /^A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N\.$/u);
});

test("the host's check reaches the rules by session id through the check policy, and never passes a tree id", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`");
  const { TERMINALS_CHECK_POLICY_TOKEN, createCheckPolicy } = await import("@local/vibe64-terminals/server/hostChecks");
  assert.equal(TERMINALS_CHECK_POLICY_TOKEN, "vibe64.terminals.check-policy");
  // The host's check runs inside the session's project, where the project's session store opens by id.
  const policy = createCheckPolicy({ project: {
    createSessionStore: async ({ sessionId }) => (sessionId === "session-1" ? f.context.runtime.store : null),
    // The project's check records live under its state root.
    createRuntimeWithoutSource: async () => ({ stateRoot: f.context.runtime.stateRoot })
  } });
  const refused = await policy.wholeCheckRefusal("session-1");
  // Since 12 Dec 2026 (the owner's decision) it also says where the plan's one whole run before its changes runs from.
  assert.match(refused.refusal.reason, /^A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N\.(?: Only the code before the plan's changes runs whole: .*)?$/u);
  assert.match(refused.refusal.fix, /vibe64-helper plan check --item N/u);
  const check = { check: ["node", "--test"], files: ["tests/form.test.js"] };
  assert.equal(await policy.namedCheckRecord("session-1", check), null);
  const recorded = await policy.recordNamedCheck("session-1", { ...check, command: "node --test tests/form.test.js", counts: { passed: 1, failed: 0 }, exit: 0, runId: "host-run-1" });
  assert.match(recorded.tree, /^[a-f0-9]{64}$/u, "Vibe64 works out the tree itself");
  assert.equal((await policy.namedCheckRecord("session-1", check))?.runId, "host-run-1");
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  assert.equal(await policy.namedCheckRecord("session-1", check), null, "a changed tree runs it again");
  // Once every item is proven, while the plan is Building (its Review and Deslop, or a fix after its final check failed)
  // Vibe64 runs the whole Verification itself as the plan's final check, so the AI runs only items' tests.
  const plan = await readWorkPlan(f.context);
  await (await import("../../packages/vibe64-terminals/src/server/assistantWorkPlan.js")).manageWorkPlan(f.context, { operation: "write",
    text: plan.text.replace("- [~] Refuse a blank name", "- [x] Refuse a blank name").replace("- [ ] Show the refusal", "- [x] Show the refusal"),
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "junior");
  await writePlanState(f.context, { on: true, phase: "building", at: "2026-12-07T09:00:00.000Z" });
  assert.match((await policy.wholeCheckRefusal("session-1")).refusal.reason, /^A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N\.(?: Only the code before the plan's changes runs whole: .*)?$/u);
  // A proven plan whose turns aren't running (waiting for the person, paused, or with no record): the whole run may go.
  await writePlanState(f.context, { on: true, phase: "building", at: "2026-12-07T09:00:00.000Z", waiting: { kind: "question", why: "the AI asked you something" } });
  assert.equal(await policy.wholeCheckRefusal("session-1"), null);
  await writePlanState(f.context, { on: false, phase: "building", at: "2026-12-07T09:00:00.000Z" });
  assert.equal(await policy.wholeCheckRefusal("session-1"), null);
  await writePlanState(f.context, null);
  assert.equal(await policy.wholeCheckRefusal("session-1"), null);
});
