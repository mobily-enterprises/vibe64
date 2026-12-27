import assert from "node:assert/strict";
import fsPromises, { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import {
  readItemChecks, readWorkPlan, readWorkPlanPage, writeItemCheck, writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import {
  NO_CHECK_RUNNER, assertCheckRunner, namedCheckRecord, playwrightTestDir, recordNamedCheck, sweepPlanCheckCopies, wholeCheckRefusal
} from "../../packages/vibe64-terminals/src/server/planItemChecks.js";
import { rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { reportOf, testRunOutput } from "../fixtures/testRunOutput.js";

// An item is "Built, tests pass" only from a run Vibe64 recorded: `vibe64-helper plan check --item N` runs the test
// files the item's Tests line names through the host's check runner, red on the commit before the plan's changes and
// green on the session's tree, with the runner the Stack declares (namedFilesPlan). The host's runner here is a fake:
// it reads the form under test in the folder it is given, so its red and green are the tree's own.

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
    async runNamedFiles({ runArgv, listArgv, cwd, files, red }) {
      const stack = await readFile(path.join(cwd, "genesis", "stack.md"), "utf8").catch(() => null);
      if (stack !== null && !stack.includes("## Test files")) {
        return { refusal: { reason: "nothing was run: the Stack declares no Test files to route the named files by", fix: "" } };
      }
      const form = await readFile(path.join(cwd, "form.js"), "utf8");
      for (const file of files) await readFile(path.join(cwd, file), "utf8");
      runs.push({ runArgv, listArgv, red, cwd, worktree: cwd.includes(`${path.sep}check-copies${path.sep}`) });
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
  // The item's change and its test, not committed yet: the commit before the plan's changes has neither.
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
      // The owner's decision, 24 Dec 2026: a Checked line by hand may name the fixer's own red-then-green run.
      "and no Checked line says how it was proven by hand. For each, run vibe64-helper plan check --item N and full-tick it (- [x]) once its " +
      "check passes, or write under it \"  Checked: by hand — <the fixer's red-then-green check ids and counts, or why no automated check " +
      "can cover it and how it was proven>\" and full-tick it. Nothing changed.");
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

test("plan check runs the item's test files red on the commit before the plan's changes, then green, and only that record makes it Built, tests pass", async (t) => {
  const { f, check, runner } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => [run.red, run.worktree, run.runArgv.join(" ")]),
    [[false, false, "node --test tests/form.test.js"], [true, true, "node --test tests/form.test.js"]]);
  assert.deepEqual([result.check.exit, result.check.red.exit, result.check.runId, result.check.label], [0, 1, "run-1", "unit"]);
  assert.match(result.check.tree, /^[a-f0-9]{64}$/u);
  // E61, 8 Dec 2026: the copy is beside the source, in the session's check-copies, never inside the project, where its
  // lint and tests walked it (a project's final check, 377 lint errors not its own), and it is gone.
  const red = runner.runs.find((run) => run.red);
  assert.equal(path.dirname(path.dirname(red.cwd)), path.dirname(f.source.source), red.cwd);
  assert.equal(path.relative(f.source.source, red.cwd).startsWith(".."), true, `${red.cwd} is outside ${f.source.source}`);
  assert.deepEqual(await readdir(path.join(f.source.source, ".worktrees")).catch(() => []), []);
  assert.deepEqual(await readdir(path.join(path.dirname(f.source.source), "check-copies")), []);
  const page = await readWorkPlanPage(f.context);
  assert.equal(page.current.step.tested, 1);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.passed]), [[1, true]]);
});

// Ticket #88, 14 Dec 2026: an item whose test and change both live in a connected repository passed before the change
// too, since the run before the change used the connected copy as it is. It uses each copy as it was when the plan began:
// the commit recorded with the plan's base, or, for a plan begun before copies were recorded, the connections lock's pin.
async function connectedWorld(t, { recorded }) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const copy = path.join(path.dirname(f.source.source), "connected", "lib");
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
  if (recorded) await rememberAfterPlanBase(f.context.runtime.store, { sessionId: "session-1", metadata: f.metadata });
  else {
    const inSource = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
    const pin = { name: "lib", repository: "acme/lib", commit: start, tree: await inCopy("rev-parse", "HEAD^{tree}") };
    await writeFile(path.join(f.source.source, "vibe64.connections.lock.json"),
      `${JSON.stringify({ schema: "vibe64.connections-lock.v1", repositories: [pin] })}\n`);
    await inSource("add", "vibe64.connections.lock.json");
    await inSource("commit", "--quiet", "-m", "Saved with lib");
    f.metadata.after_plan_base = await inSource("rev-parse", "HEAD");
  }
  // The item's change, in the connected copy and saved there during the plan.
  await writeFile(path.join(copy, "lib.js"), "export const lib = { name: 'required' };\n");
  await inCopy("commit", "--quiet", "-am", "The change");
  await publishPlanFixture(f.context, PLAN("`lib/tests/lib.test.js`"));
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  // The host's runner: the test passes where the copy it runs with refuses a blank name.
  const runs = [];
  const runner = {
    async runNamedFiles({ runArgv, red, connected, files }) {
      const used = connected?.find((entry) => entry.name === "lib")?.path || copy;
      const passes = (await readFile(path.join(used, "lib.js"), "utf8")).includes("required");
      runs.push({ red, used });
      return { command: runArgv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: `run-${runs.length}`,
        output: testRunOutput({ files, passes }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole-1" };
    }
  };
  const { plan } = await planCommands(f, { checkRunner: runner, planCheckStack: async () => NODE });
  return { result: await plan({ operation: "check", item: 1 }), runs, copy, start, inCopy, f };
}

for (const recorded of [true, false]) {
  test(`an item whose test and change are in a connected copy runs red on the copy as it was when the plan began (${recorded ? "recorded" : "its lock's pin"}), green as it is`, async (t) => {
    const { result, runs, copy, start, inCopy, f } = await connectedWorld(t, { recorded });
    assert.equal(result.check.passed, true, JSON.stringify(result.check));
    assert.deepEqual([result.check.exit, result.check.red.exit], [0, 1]);
    assert.deepEqual(result.check.red.connected, [{ name: "lib", commit: start }]);
    assert.deepEqual(runs.map(({ red, used }) => [red, used === copy]), [[false, true], [true, false]], "green on the copy, red on its start");
    const checkCopies = path.join(path.dirname(f.source.source), "check-copies");
    assert.equal(path.relative(checkCopies, runs[1].used).startsWith(".."), false, `${runs[1].used} is beside the source`);
    assert.deepEqual(await readdir(checkCopies), [], "its worktrees are gone");
    assert.equal((await inCopy("worktree", "list")).split("\n").length, 1, "the copy keeps no worktree");
  });
}

// A plan check's copy is removed in its check's own finally, so a restart, a crash or a killed process left it: on one
// session, copies from earlier runs, real worktrees, in check-copies and in the source's .worktrees as before 8 Dec 2026.
async function leftoverCopies(f) {
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
  const checkCopies = path.join(path.dirname(f.source.source), "check-copies");
  const leftovers = [path.join(checkCopies, "plan-check-0badc0de"), path.join(f.source.source, ".worktrees", "plan-check-1badc0de")];
  for (const folder of leftovers) await git("worktree", "add", "--quiet", "--detach", folder, "HEAD");
  const connected = `${leftovers[0]}-connected`;
  await mkdir(path.join(connected, "lib"), { recursive: true });
  await writeFile(path.join(connected, "lib", "lib.js"), "export const lib = {};\n");
  // An agent's own worktree beside them, which is never Vibe64's.
  const helper = path.join(f.source.source, ".worktrees", "helper");
  await git("worktree", "add", "--quiet", "--detach", helper, "HEAD");
  const worktrees = async () => (await git("worktree", "list", "--porcelain")).split("\n")
    .filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length)).sort();
  return { checkCopies, leftovers: [...leftovers, connected], helper, worktrees };
}
const exists = (folder) => stat(folder).then(() => true, () => false);

test("a plan check's copy left by an earlier run is removed by the next check, old and new layouts, and never another .worktrees folder", async (t) => {
  const { f, check } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const { checkCopies, leftovers, helper, worktrees } = await leftoverCopies(f);
  assert.equal((await check(1)).check.passed, true);
  for (const folder of leftovers) assert.equal(await exists(folder), false, `${folder} is removed`);
  assert.deepEqual(await readdir(path.join(f.source.source, ".worktrees")), ["helper"]);
  assert.deepEqual(await readdir(checkCopies), [], "the check's own copy is gone too");
  assert.deepEqual(await worktrees(), [f.source.source, helper].sort(), "Git keeps no worktree of a removed copy");
});

test("the sweep removes leftover plan-check copies with their bytes, keeps the copy a running check owns, and never another .worktrees folder", async (t) => {
  // The run before the change waits at a gate while the sweep runs: its copy is in use.
  const inner = fakeRunner();
  let open;
  let reach;
  const gate = new Promise((resolve) => { open = resolve; });
  const reached = new Promise((resolve) => { reach = resolve; });
  const runner = {
    runs: inner.runs,
    async runNamedFiles(request) {
      if (request.red) {
        reach(request.cwd);
        await gate;
      }
      return inner.runNamedFiles(request);
    },
    runWhole: inner.runWhole
  };
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
  const running = check(1);
  const inUse = await reached;
  const { checkCopies, leftovers, helper, worktrees } = await leftoverCopies(f);
  const swept = await sweepPlanCheckCopies(f.context.session);
  assert.deepEqual(swept.errors, []);
  assert.deepEqual(swept.removed.map((entry) => entry.path).sort(), [...leftovers].sort());
  for (const entry of swept.removed) assert.ok(entry.bytes > 0, `${entry.path} says what it freed`);
  assert.deepEqual(swept.kept.map((entry) => entry.path), [inUse], "the running check's copy is kept");
  assert.equal(await exists(path.join(inUse, "form.js")), true);
  assert.equal(await exists(helper), true, "an agent's own worktree is never touched");
  assert.deepEqual(await worktrees(), [f.source.source, helper, inUse].sort());
  open();
  assert.equal((await running).check.passed, true);
  assert.deepEqual(await worktrees(), [f.source.source, helper].sort());
  // Nothing left: the sweep removes the empty check-copies folder too.
  assert.deepEqual(await sweepPlanCheckCopies(f.context.session), { removed: [], kept: [], errors: [] });
  assert.equal(await exists(checkCopies), false);
});

/** `work`'s answer, with how many lstat and readdir calls the editor made below `roots` while it ran. */
async function walkCalls(roots, work) {
  const original = { lstat: fsPromises.lstat, readdir: fsPromises.readdir };
  let calls = 0;
  const below = (target) => roots.some((root) => String(target).startsWith(`${root}${path.sep}`));
  for (const [name, call] of Object.entries(original)) {
    fsPromises[name] = (target, ...rest) => {
      if (below(target)) calls++;
      return call(target, ...rest);
    };
  }
  syncBuiltinESMExports();
  try {
    const answer = await work();
    return { answer, calls };
  } finally {
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
  }
}
const noRoot = { skip: process.getuid?.() === 0 ? "root ignores permissions" : false };

// The live profile, 26 Dec 2026: the sweep walked each leftover copy file by file in the editor (lstat and readdir of
// every entry) only to say what its removal freed, 3.7% of the editor's main thread.
test("the sweep says what each copy freed without walking it in the editor, however many files it holds", async (t) => {
  const seen = [];
  for (const count of [20, 400]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
    const { leftovers } = await leftoverCopies(f);
    for (const folder of [leftovers[0], leftovers[2]]) {
      for (let at = 0; at < count; at++) {
        await mkdir(path.join(folder, "bulk", `d${at % 10}`), { recursive: true });
        await writeFile(path.join(folder, "bulk", `d${at % 10}`, `f${at}.txt`), "x".repeat(1024));
      }
    }
    const { answer: swept, calls } = await walkCalls(leftovers, () => sweepPlanCheckCopies(f.context.session));
    assert.deepEqual(swept.errors, []);
    assert.deepEqual(swept.removed.map((entry) => entry.path).sort(), [...leftovers].sort());
    for (const folder of [leftovers[0], leftovers[2]]) {
      assert.ok(swept.removed.find((entry) => entry.path === folder).bytes > 0, `${folder} says what it freed`);
    }
    for (const folder of leftovers) assert.equal(await exists(folder), false);
    seen.push(calls);
  }
  assert.deepEqual(seen, [0, 0], "no file of a copy is looked at one by one in the editor");
});

test("what a removed copy freed counts each file once and never what a link names, which stays", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const { leftovers } = await leftoverCopies(f);
  const connected = leftovers[2];
  const mib = 1024 * 1024;
  // Random bytes, which a compressing filesystem still stores whole, linked eight times over.
  const big = path.join(connected, "lib", "big.bin");
  await writeFile(big, randomBytes(mib));
  for (let at = 0; at < 7; at++) await link(big, path.join(connected, "lib", `big-${at}.bin`));
  // Links out of the copy: to the Node binary (tens of MiB, long on disk) and to a folder of its own.
  const outside = await mkdtemp(path.join(os.tmpdir(), "v64-sweep-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "kept.txt"), "kept\n");
  await symlink(process.execPath, path.join(connected, "lib", "node"));
  await symlink(outside, path.join(connected, "outside"));
  const nodeBytes = (await stat(process.execPath)).blocks * 512;
  // What the filesystem says the linked file takes now: one that allocates later (ZFS) says less until it does.
  const bigBytes = (await stat(big)).blocks * 512;
  const swept = await sweepPlanCheckCopies(f.context.session);
  assert.deepEqual(swept.errors, []);
  const bytes = swept.removed.find((entry) => entry.path === connected).bytes;
  assert.ok(bytes > 0 && bytes < nodeBytes / 2, `${bytes} counts nothing a link names (node: ${nodeBytes})`);
  if (bigBytes >= mib) assert.ok(bytes < 2 * bigBytes, `${bytes} counts the eight links of ${bigBytes} once`);
  else t.diagnostic(`the filesystem had not allocated the linked file yet (${bigBytes} bytes): its links are not counted here`);
  assert.equal(await readFile(path.join(outside, "kept.txt"), "utf8"), "kept\n", "what a link names is never removed");
  assert.equal((await stat(process.execPath)).size > 0, true);
  assert.equal(await exists(connected), false);
});

test("a copy with a folder no one may read is still removed, with what it freed", noRoot, async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const { leftovers } = await leftoverCopies(f);
  const locked = path.join(leftovers[1], "locked");
  await mkdir(locked);
  await writeFile(path.join(locked, "secret.txt"), "x".repeat(8192));
  await chmod(locked, 0o000);
  t.after(() => chmod(locked, 0o700).catch(() => {}));
  const swept = await sweepPlanCheckCopies(f.context.session);
  assert.deepEqual(swept.errors, []);
  assert.ok(swept.removed.find((entry) => entry.path === leftovers[1]).bytes > 0);
  assert.equal(await exists(leftovers[1]), false);
});

test("a copy that can't be removed is reported, never counted removed, and the others still go", noRoot, async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const { checkCopies, leftovers } = await leftoverCopies(f);
  await chmod(checkCopies, 0o555);
  t.after(() => chmod(checkCopies, 0o755).catch(() => {}));
  const swept = await sweepPlanCheckCopies(f.context.session);
  await chmod(checkCopies, 0o755);
  assert.deepEqual(swept.removed.map((entry) => entry.path), [leftovers[1]]);
  assert.deepEqual(swept.errors.map((entry) => entry.path).sort(), [leftovers[0], leftovers[2]].sort());
  for (const entry of swept.errors) assert.match(entry.error, /could not be removed/u);
  assert.equal(await exists(leftovers[0]), true);
  assert.equal(await exists(leftovers[1]), false);
});

test("a test that passes before the change too proves nothing: the item stays Built and says so", async (t) => {
  const { f, check } = await world(t, "`tests/form.test.js`", { runner: fakeRunner({ always: true }), onBase: ["tests/form.test.js"] });
  const result = await check(1);
  assert.equal(result.check.passed, false);
  assert.match(result.check.reason, /pass before the change too/u);
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
});

// 23 Dec 2026: a run before the change that answered no exit (a host's run ended by a signal) was recorded as "Its tests
// pass before the change too", sending the agent to rewrite tests that may be right; it gave no result, as on the green side.
test("a run before the change that answers no exit gave no result, and never says the tests pass before the change", async (t) => {
  for (const exit of [null, undefined]) {
    const base = fakeRunner();
    const runner = {
      runs: base.runs,
      runWhole: base.runWhole,
      async runNamedFiles(request) {
        const answer = await base.runNamedFiles(request);
        if (!request.red) return answer;
        const { exit: _exit, ...rest } = answer;
        return exit === null ? { ...rest, exit } : rest;
      }
    };
    const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
    const result = (await check(1)).check;
    assert.equal(result.passed, false, JSON.stringify(result));
    assert.doesNotMatch(result.reason, /pass before the change too/u);
    assert.match(result.reason, /Its run before the change \(on [0-9a-f]{12}\) gave no result: .* answered no exit\./u);
    assert.equal(result.fix, "run the item's check again");
    assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
  }
});

// A plan whose base predates the project's `## Test files` section (7 Dec 2026): the red run went by the base's Stack,
// which had no list to route the files by, so every red run was refused and no item could ever count as tested. Both
// runs now go by the session's Stack, its Test files and Verification command.
test("a plan whose base has no ## Test files runs red by the session's Stack: a file that existed there fails, and the item is tested", async (t) => {
  const { f, check, runner } = await world(t, "`tests/form.test.js`");
  await mkdir(path.join(f.source.source, "genesis"), { recursive: true });
  await writeFile(path.join(f.source.source, "genesis", "stack.md"), "# Stack\n\n## Verification\n\n- `unit`: `node` `--test`\n");
  await commitBase(f, ["genesis/stack.md", "tests/form.test.js"]);
  await writeFile(path.join(f.source.source, "genesis", "stack.md"),
    "# Stack\n\n## Verification\n\n- `unit`: `node` `--test`\n\n## Test files\n\n- Files of `unit`: `node` `--test`\n");
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => [run.red, run.worktree]), [[false, false], [true, true]]);
  assert.equal(result.check.red.exit, 1);
  // The session's own Stack is untouched, and its base still lacks the section.
  assert.match(await readFile(path.join(f.source.source, "genesis", "stack.md"), "utf8"), /## Test files/u);
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 1);
});

// 7 Dec 2026: a Save that rebased the session's work left the commit the plan began at outside HEAD's history, and the
// red run fell back to where the work leaves the canonical history, which already held the plan's saved changes.
test("the run before the change uses the commit the plan began at, even once a Save rebased the work past it", async (t) => {
  const { f, check } = await world(t, "`tests/form.test.js`", { onBase: ["tests/form.test.js"] });
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
  const started = await git("rev-parse", "HEAD");
  // The plan's change is saved to the canonical history, and the session's work rebased onto it.
  await git("commit", "--quiet", "-m", "The plan's change", "--", "form.js");
  await git("checkout", "--quiet", "--detach", f.source.canonical);
  await git("cherry-pick", `${f.source.canonical}..main`);
  await git("branch", "--force", "main", "HEAD");
  await git("checkout", "--quiet", "main");
  // The canonical history the session last saw now holds the plan's change.
  f.source.metadata.canonical_commit = await git("rev-parse", "HEAD");
  await f.context.runtime.store.writeMetadataValue("session-1", "canonical_commit", f.source.metadata.canonical_commit);
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.equal(result.check.red.base, started);
});

// 7 Dec 2026: a base worktree had no installed dependencies, so a runner that starts node_modules/.bin/<tool> by its
// path couldn't even list its files there.
test("the run before the change reuses the session's installed dependencies, never changing them, and says when the base's lockfile differs", async (t) => {
  const base = fakeRunner();
  const seen = [];
  const runner = { runs: base.runs, runWhole: base.runWhole, async runNamedFiles(request) {
    if (request.red) {
      seen.push(await readFile(path.join(request.cwd, "node_modules", "tool", "index.js"), "utf8"));
      // What a run writes there stays in the worktree.
      await mkdir(path.join(request.cwd, "node_modules", ".cache"), { recursive: true });
      await writeFile(path.join(request.cwd, "node_modules", ".cache", "run.json"), "{}");
      await rm(path.join(request.cwd, "node_modules", "tool", "index.js"));
    }
    return base.runNamedFiles(request);
  } };
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
  const source = f.source.source;
  await mkdir(path.join(source, "node_modules", "tool"), { recursive: true });
  await writeFile(path.join(source, "node_modules", "tool", "index.js"), "export const tool = 1;\n");
  await writeFile(path.join(source, "package.json"), "{ \"name\": \"form\" }\n");
  await writeFile(path.join(source, "package-lock.json"), "{ \"lockfileVersion\": 3 }\n");
  await commitBase(f, ["package.json", "package-lock.json"]);
  const same = (await check(1)).check;
  assert.equal(same.passed, true, JSON.stringify(same));
  assert.deepEqual(seen, ["export const tool = 1;\n"]);
  assert.equal(same.red.dependencies, undefined, "the base's lockfile is the session's");
  assert.equal(await readFile(path.join(source, "node_modules", "tool", "index.js"), "utf8"), "export const tool = 1;\n");
  await assert.rejects(readFile(path.join(source, "node_modules", ".cache", "run.json")), { code: "ENOENT" });
  // The session's lockfile changed since the base: the run still goes, and says so.
  await writeFile(path.join(source, "package-lock.json"), "{ \"lockfileVersion\": 3, \"packages\": {} }\n");
  const differ = (await check(1)).check;
  assert.equal(differ.passed, true, JSON.stringify(differ));
  assert.equal(differ.red.dependencies, "base dependencies differ from the session's (package-lock.json)");
});

test("files no part would say it lists are refused with the first such part's reason, the one they most likely belong to", async (t) => {
  const parts = { verification: [{ label: "unit", argv: ["node", "--test"] }, { label: "browser", argv: ["npx", "playwright", "test"] }], testFiles: [], scripts: {} };
  const base = fakeRunner();
  const runner = { runs: base.runs, runWhole: base.runWhole,
    runNamedFiles: async (request) => ({ refusal: { reason: `${request.label}'s runner did not list its files`, fix: "" } }) };
  const { check } = await world(t, "`tests/form.test.js`", { runner, stack: parts });
  assert.equal((await check(1)).check.reason, "unit's runner did not list its files");
});

// PR-VDRS6VV5 (7 Dec 2026): an item's tests of a Verification part the plan added could never run on the plan's base,
// which has no such part, so the item could never count as tested.
test("a file whose part the base's Stack doesn't declare fails there without a run; one the base declares but can't run says why", async (t) => {
  const unit = { label: "unit", argv: ["node", "--test"] };
  const browser = { label: "browser", argv: ["npx", "playwright", "test"] };
  let based = [unit];
  const stack = (root) => ({ verification: root.includes(`${path.sep}check-copies${path.sep}`) ? based : [unit, browser], testFiles: [], scripts: {} });
  const base = fakeRunner();
  const owns = { unit: (file) => file.endsWith(".test.js"), browser: (file) => file.endsWith(".spec.js") };
  const runner = { runs: base.runs, runWhole: base.runWhole, async runNamedFiles(request) {
    const listed = request.files.filter(owns[request.label]);
    if (listed.length < request.files.length) return { refusal: { reason: `${request.label} lists fewer`, fix: "", listed } };
    // The base has no browser runner.
    if (request.red && request.label === "browser") return { refusal: { reason: "browser's runner did not list its files", fix: "" } };
    return base.runNamedFiles(request);
  } };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.js"]);
  const added = (await check(1)).check;
  assert.equal(added.passed, true, JSON.stringify(added));
  assert.deepEqual(added.red.newPartOnBase, ["tests/e2e/form.spec.js"]);
  assert.deepEqual(base.runs.filter((run) => run.red).map((run) => run.runArgv.join(" ")), ["node --test tests/form.test.js"]);
  // A base that declares the part but can't run it proves nothing: the item says why.
  based = [unit, browser];
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows, again\n");
  const declared = (await check(1)).check;
  assert.equal(declared.passed, false);
  assert.match(declared.reason, /^Its run before the change \(on [a-f0-9]{12}\) ran nothing: browser's runner did not list its files$/u);
});

test("a test file new in the plan fails on its base without a run, as the behaviour it tests didn't exist there", async (t) => {
  const { f, check, runner } = await world(t, "`tests/form.test.js`");
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(runner.runs.map((run) => run.red), [false], "only green ran");
  assert.deepEqual(result.check.red.newOnBase, ["tests/form.test.js"]);
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 1);
});

test("a red run that ran nothing says why on the item, naming the run before the change", async (t) => {
  const base = fakeRunner();
  const runner = { runs: base.runs, runWhole: base.runWhole,
    runNamedFiles: async (request) => (request.red ? { refusal: { reason: "the test machine is gone", fix: "start one" } } : base.runNamedFiles(request)) };
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
  const result = await check(1);
  assert.equal(result.check.passed, false);
  assert.match(result.check.reason, /^Its run before the change \(on [a-f0-9]{12}\) ran nothing: the test machine is gone$/u);
  assert.equal(result.check.fix, "start one");
  assert.deepEqual((await itemStatus(f)).map((entry) => [entry.item, entry.passed, entry.reason]), [[1, false, result.check.reason]]);
});

// F44, 26 Dec 2026: an item's runs were judged by their exit, so a runner that ran none of its tests (F42: `node --test`
// given a vitest file exits 0) passed green, or failed nothing before the change. Each run's verdict is read from the
// tests it ran: one that ran none of them, or whose results can't be read, proves nothing, whatever it exited.
/** fakeRunner, but the runs `which` picks run none of the item's tests and exit `exit`, or answer no output. */
function emptyRuns(which, { exit = 0, silent = false } = {}) {
  const base = fakeRunner();
  return { runs: base.runs, runWhole: base.runWhole, async runNamedFiles(request) {
    const answer = await base.runNamedFiles(request);
    if (!which(request)) return answer;
    const { output: _output, ...rest } = answer;
    return silent ? { ...rest, exit } : { ...rest, exit, output: testRunOutput({ files: [], passes: exit === 0 }) };
  } };
}

test("an item's green run that ran none of its tests proves nothing, though it exited 0, and no red run follows", async (t) => {
  const runner = emptyRuns((request) => !request.red);
  const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
  const result = (await check(1)).check;
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.equal(result.reason, "Its run on the session's tree proves nothing: runner node --test ran none of tests/form.test.js.");
  assert.match(result.fix, /## Test files|spec test-files/u);
  assert.deepEqual(runner.runs.map((run) => run.red), [false], "no run before the change");
  assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
});

test("an item's red run that ran none of its tests proves nothing, whatever it exited, and never reads as failing before the change", async (t) => {
  for (const exit of [0, 1]) {
    const runner = emptyRuns((request) => request.red, { exit });
    const { f, check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
    const result = (await check(1)).check;
    assert.equal(result.passed, false, JSON.stringify(result));
    assert.match(result.reason, /^Its run before the change \(on [0-9a-f]{12}\) proves nothing: runner node --test ran none of tests\/form\.test\.js\.$/u);
    assert.doesNotMatch(result.reason, /pass before the change too/u);
    assert.equal((await readWorkPlanPage(f.context)).current.step.tested, 0);
  }
});

test("an item's run whose results can't be read proves nothing: its exit alone is no verdict", async (t) => {
  const runner = emptyRuns((request) => request.red, { exit: 1, silent: true });
  const { check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"] });
  const result = (await check(1)).check;
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.match(result.reason, /^Its run before the change \(on [0-9a-f]{12}\) proves nothing: /u);
});

test("an item check names the item it can't check: one the plan doesn't have, or one with no Tests line", async (t) => {
  const { check, runner } = await world(t, "`tests/form.test.js`");
  await assert.rejects(check(9), { code: "vibe64_plan_check_item_missing" });
  await assert.rejects(check(2), { code: "vibe64_plan_check_tests_missing", message: /^Item 2 names no tests: /u });
  assert.equal(runner.runs.length, 0);
});

test("a refactor item has no red run of its own: Tests: refactor is exempt, and it is full-ticked with a Checked line by hand", async (t) => {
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
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.js"]);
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
      return request.label === "browser" && !request.red ? { ...answer, exit: null } : answer;
    }
  };
  const { f, check } = await world(t, "`tests/form.test.js`, `tests/e2e/form.spec.js`", { runner, stack: parts, onBase: ["tests/form.test.js"] });
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.js"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.js"]);
  const result = (await check(1)).check;
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.equal(result.exit, null);
  assert.equal(result.red, undefined, "no run before the change follows a green run that failed");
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
  assert.deepEqual(runner.runs.filter((run) => !run.red).map((run) => run.runArgv.join(" ")), ["go test ./svc", "node --test tests/form.test.js"]);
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
// check that runs their suite, red and green like any file, rather than asking for a proof by hand.
const BROWSER_SCRIPTS = { verify: "jskit test", "test:e2e": "playwright test tests/e2e" };
const BROWSER_STACK = {
  verification: [{ label: "application", argv: ["npm", "run", "verify"] }, { label: "e2e", argv: ["npm", "run", "test:e2e"] }],
  testFiles: [], scripts: BROWSER_SCRIPTS,
  browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts: BROWSER_SCRIPTS }]
};
/** A spec of the suite `e2e`, committed where the plan's changes start, so it runs before the change too. */
async function specOnBase(f) {
  await mkdir(path.join(f.source.source, "tests", "e2e"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "e2e", "form.spec.ts"), "// the refusal shows\n");
  await commitBase(f, ["tests/e2e/form.spec.ts", "tests/form.test.js"]);
}

test("a host that runs browser checks runs an item's spec through the Verification check that runs its suite, failing before the change and passing after", async (t) => {
  const runner = Object.assign(fakeRunner(), { runsBrowserChecks: async () => true });
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.browserSuite, undefined);
  assert.deepEqual(runner.runs.map((run) => [run.red, run.worktree, run.runArgv.join(" ")]), [
    [false, false, "npm run test:e2e -- tests/e2e/form.spec.ts"],
    [true, true, "npm run test:e2e -- tests/e2e/form.spec.ts"]
  ], "green on the tree, red on the base, each with the suite's own check, unsharded");
  assert.deepEqual([result.label, result.exit, result.red.exit], ["e2e", 0, 1]);
});

test("an item of a spec and a Node test runs each through its own Verification check, no longer refused whole", async (t) => {
  const runner = Object.assign(fakeRunner(), { runsBrowserChecks: async () => true });
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`, `tests/form.test.js`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(runner.runs.map((run) => [run.red, run.runArgv.join(" ")]), [
    [false, "npm run verify -- tests/form.test.js"],
    [false, "npm run test:e2e -- tests/e2e/form.spec.ts"],
    [true, "npm run verify -- tests/form.test.js"],
    [true, "npm run test:e2e -- tests/e2e/form.spec.ts"]
  ], "the Node runner never gets the spec");
  assert.equal(result.label, "application, e2e");
});

// F91, 27 Dec 2026: a project whose Stack declares its specs only as a Browser suite (its Verification runs no
// Playwright) had every spec refused, though its host ran browser checks on test machines: a host whose runner runs a
// suite's named files (`runSuiteFiles`) runs them through the suite's own command, red and green, as any file.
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

test("a host that runs a Browser suite's named files runs an item's spec through the suite's own command, red on the base and green on the tree", async (t) => {
  const runner = suiteRunner();
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: SUITE_ONLY_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.browserSuite, undefined);
  assert.deepEqual(runner.suiteAsks.map(({ suite, workdir, files, red, runArgv, listArgv, resultsArgv, cwd }) =>
    [suite, workdir, files, red, runArgv, listArgv, resultsArgv, cwd.includes(`${path.sep}check-copies${path.sep}`)]), [false, true].map((red) => [
    "e2e", ".", ["tests/e2e/form.spec.ts"], red, SPEC_RUN, ["npm", "run", "--silent", "--ignore-scripts", "test:e2e", "--", "--list", "tests/e2e/form.spec.ts"],
    ["npm", "run", "test:e2e", "--", "--reporter=list", "tests/e2e/form.spec.ts"], red
  ]), "green on the tree, then red on the base, each through the suite");
  assert.deepEqual(runner.nodeAsks, [], "the Verification's Node runner never gets the spec");
  assert.deepEqual([result.label, result.ranWith, result.exit, result.red.exit], ["suite e2e", "suite e2e: playwright test", 0, 1]);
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
  assert.deepEqual(runner.nodeAsks, [["tests/form.test.js"], ["tests/form.test.js"]], "the Node part never gets the spec");
  assert.deepEqual(runner.suiteAsks.map(({ files, red }) => [files, red]), [[["tests/e2e/form.spec.ts"], false], [["tests/e2e/form.spec.ts"], true]]);
  assert.deepEqual([result.label, result.ranWith], ["application, suite e2e", "application: jskit test; suite e2e: playwright test"]);
});

test("a Verification check that runs the suite still takes its spec, the suite's own route unasked", async (t) => {
  const runner = suiteRunner();
  const { f, check } = await world(t, "`tests/e2e/form.spec.ts`", { stack: BROWSER_STACK, runner });
  await specOnBase(f);
  const { check: result } = await check(1);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual([result.label, runner.suiteAsks.length, runner.nodeAsks.length], ["e2e", 0, 2]);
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
  assert.deepEqual([again.already, again.check.runId, runner.runs.length], [true, first.check.runId, 2]);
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
  // The check went on without its caller, ran red and green and recorded its result.
  await ended;
  assert.deepEqual((await readItemChecks(f.context)).map((record) => [record.item, record.passed]), [[1, true]]);
  const again = await check(1);
  assert.deepEqual([again.check.passed, again.check.runId, again.already, runner.started.length], [true, "run-1", undefined, 2],
    "the repeat call gives the check's own result and runs nothing again");
});

test("a plan check of an item whose check is still going waits for that check, never starting a second one beside it", async (t) => {
  // 7 Dec 2026: an agent started the same item's check again while the first still ran, and the two clashed on the
  // session's test databases.
  const runner = gatedRunner();
  const { check } = await world(t, "`tests/form.test.js`", { runner, onBase: ["tests/form.test.js"], answerBy: () => new Promise(() => {}) });
  const first = check(1);
  await runner.reached;
  const second = check(1);
  runner.open();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.check.passed, true, JSON.stringify(one));
  assert.deepEqual(two, one, "the second call gives the running check's own result");
  assert.deepEqual(runner.started, ["check-1", "check-2"], "one green run and one red run, of one check");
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
