import assert from "node:assert/strict";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import {
  NO_CHECK_RUNNER, assertCheckRunner, namedCheckRecord, recordNamedCheck, wholeCheckRefusal
} from "../../packages/vibe64-terminals/src/server/planItemChecks.js";

// An item is "Built, tests pass" only from a run Vibe64 recorded: `vibe64-helper plan check --item N` runs the test
// files the item's Tests line names through the host's check runner, red on the commit before the plan's changes and
// green on the session's tree, with the runner the Stack declares (namedFilesPlan). The host's runner here is a fake:
// it reads the form under test in the folder it is given, so its red and green are the tree's own.

const PLAN = (tests) => "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  `- [~] Refuse a blank name\n  Depends on: none\n  Tests: ${tests}\n- [ ] Show the refusal\n  Depends on: 1\n\n## Technical details\nCheck in form.js.\n`;
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };

/** The host's check runner: a named file passes where form.js refuses a blank name. */
function fakeRunner({ always = null } = {}) {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ runArgv, listArgv, cwd, files, red }) {
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ runArgv, listArgv, red, worktree: cwd.includes(`${path.sep}.worktrees${path.sep}`) });
      const passes = always ?? form.includes("required");
      return { command: runArgv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}` };
    },
    async runWhole() {
      return { command: "npm run verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole-1" };
    }
  };
}

async function world(t, tests, { runner = fakeRunner(), stack = NODE } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN(tests));
  // The item's change and its test, not committed yet: the commit before the plan's changes has neither.
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required' };\n");
  await mkdir(path.join(f.source.source, "tests"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "form.test.js"), "// the blank name is refused\n");
  await writeFile(path.join(f.source.source, "tests", "test_threads.py"), "def test_threads(): pass\n");
  // Junior implements the plan: the turn the plan commands run in.
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const { plan } = await planCommands(f, { checkRunner: runner, planCheckStack: async () => stack });
  const check = (item) => plan({ operation: "check", item });
  return { f, plan, check, runner };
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

test("plan check runs the item's test files red on the commit before the plan's changes, then green, and only that record makes it Built, tests pass", async (t) => {
  const { f, check, runner } = await world(t, "`tests/form.test.js`");
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => [run.red, run.worktree, run.runArgv.join(" ")]),
    [[false, false, "node --test tests/form.test.js"], [true, true, "node --test tests/form.test.js"]]);
  assert.deepEqual([result.check.exit, result.check.red.exit, result.check.runId, result.check.label], [0, 1, "run-1", "unit"]);
  assert.match(result.check.tree, /^[a-f0-9]{64}$/u);
  // The worktree was made inside the source, Git-ignored, and is gone.
  assert.deepEqual(await readdir(path.join(f.source.source, ".worktrees")).catch(() => []), []);
  assert.match(await readFile(path.join(f.source.source, ".git", "info", "exclude"), "utf8"), /^\/\.worktrees\/$/mu);
  const page = await readWorkPlanPage(f.context);
  assert.equal(page.current.step.tested, 1);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.passed]), [[1, true]]);
});

test("a test that passes before the change too proves nothing: the item stays Built and says so", async (t) => {
  const { f, check } = await world(t, "`tests/form.test.js`", { runner: fakeRunner({ always: true }) });
  const result = await check(1);
  assert.equal(result.check.passed, false);
  assert.match(result.check.reason, /pass before the change too/u);
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
});

test("a refactor item has no red run of its own: Tests: refactor is exempt, and the plan's end proves it", async (t) => {
  const { check, runner } = await world(t, "refactor");
  const result = await check(1);
  assert.deepEqual([result.refactor, runner.runs.length], [true, 0]);
  assert.match(result.message, /changes no behaviour/u);
});

test("a pytest item runs through the Stack's own runner, its listing first, never a hard-coded command", async (t) => {
  const python = { verification: [{ label: "python", argv: ["pytest"] }], testFiles: [], scripts: {} };
  const { check, runner } = await world(t, "`tests/test_threads.py`", { stack: python });
  await check(1);
  assert.deepEqual(runner.runs[0].runArgv, ["pytest", "tests/test_threads.py"]);
  assert.deepEqual(runner.runs[0].listArgv, ["pytest", "--collect-only", "-q", "tests/test_threads.py"]);
});

// PR-PWK9PJG8 (6 Dec 2026, Mercbot Online): a Stack of several parts, each listing only its own files. Every named file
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
  const asked = [];
  const runner = {
    runs: base.runs,
    runWhole: base.runWhole,
    async runNamedFiles(request) {
      asked.push([request.label, request.red, request.files.join(" ")]);
      const listed = request.files.filter((file) => owns[request.label].includes(file));
      if (listed.length < request.files.length) {
        return { refusal: { reason: `${request.label} lists ${listed.length} files for the ${request.files.length} named`, fix: "", listed } };
      }
      return base.runNamedFiles(request);
    }
  };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(base.runs.map((run) => [run.red, run.runArgv.join(" ")]), [
    [false, "node --test tests/form.test.js"], [false, "npx playwright test tests/e2e/form.spec.js"],
    [true, "node --test tests/form.test.js"], [true, "npx playwright test tests/e2e/form.spec.js"]
  ], "each part ran once, green then red, with its own files");
  assert.deepEqual([result.check.label, result.check.exit, result.check.runId], ["unit, browser", 0, "run-1 run-2"]);
  assert.equal(result.check.command, "node --test tests/form.test.js; npx playwright test tests/e2e/form.spec.js");

  // A file no part lists is refused by name, whatever the other parts ran (on a changed tree: a passed check of the
  // same tree is not run again).
  owns.browser = [];
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows, in red\n");
  const refused = (await check(1)).check;
  assert.equal(refused.passed, false, JSON.stringify(refused));
  assert.equal(refused.reason, "tests/e2e/form.spec.js is no file of the Stack's checks: no part's runner lists it");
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
  const { check, runner } = await world(t, "`tests/form.test.js`");
  const first = await check(1);
  const again = await check(1);
  assert.deepEqual([again.already, again.check.runId, runner.runs.length], [true, first.check.runId, 2]);
});

test("the host's check asks Vibe64 first: no whole Verification during Implementation, and no rerun of a passed named check", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`");
  assert.match(await wholeCheckRefusal(f.context), /runs once, at the plan's end/u);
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

test("the host's check reaches the rules by session id through the check policy, and never passes a tree id", async (t) => {
  const { f } = await world(t, "`tests/form.test.js`");
  const { TERMINALS_CHECK_POLICY_TOKEN, createCheckPolicy } = await import("@local/vibe64-terminals/server/hostChecks");
  assert.equal(TERMINALS_CHECK_POLICY_TOKEN, "vibe64.terminals.check-policy");
  // The host's check runs inside the session's project, where the project's session store opens by id.
  const policy = createCheckPolicy({ project: { createSessionStore: async ({ sessionId }) => (sessionId === "session-1" ? f.context.runtime.store : null) } });
  const refused = await policy.wholeCheckRefusal("session-1");
  assert.match(refused.refusal.reason, /runs once, at the plan's end/u);
  assert.match(refused.refusal.fix, /vibe64-helper plan check --item N/u);
  const check = { check: ["node", "--test"], files: ["tests/form.test.js"] };
  assert.equal(await policy.namedCheckRecord("session-1", check), null);
  const recorded = await policy.recordNamedCheck("session-1", { ...check, command: "node --test tests/form.test.js", counts: { passed: 1, failed: 0 }, exit: 0, runId: "host-run-1" });
  assert.match(recorded.tree, /^[a-f0-9]{64}$/u, "Vibe64 works out the tree itself");
  assert.equal((await policy.namedCheckRecord("session-1", check))?.runId, "host-run-1");
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  assert.equal(await policy.namedCheckRecord("session-1", check), null, "a changed tree runs it again");
  // Once every item is built, the whole run may go.
  const plan = await readWorkPlan(f.context);
  await (await import("../../packages/vibe64-terminals/src/server/assistantWorkPlan.js")).manageWorkPlan(f.context, { operation: "write",
    text: plan.text.replace("- [ ] Show the refusal", "- [~] Show the refusal"), expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "junior");
  assert.equal(await policy.wholeCheckRefusal("session-1"), null);
});
