// The project's check records (checkRecords.js), which every check a host runs and every run of Vibe64's own plan meet:
// a check that passed is never run again on exactly what it checked (the owner, 9 Dec 2026: "if a test has passed, and
// the code hasn't changed, it must NOT run again"), a failed check asked again runs only what failed ("it should only
// ever redo the test that failed. The full pass will then catch any cross-breakage."), and a check that grows slow says
// so. A host's check runner asks these rules and reports to them; it keeps none of its own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createCheckRecords } from "../../packages/vibe64-terminals/src/server/checkRecords.js";
import { createRecordedCheckRunner } from "../../packages/vibe64-terminals/src/server/checkRunnerRecords.js";
import { readFullTestSuitePass } from "../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js";
import { createCheckPolicy } from "../../packages/vibe64-terminals/src/server/hostChecks.js";

const IDENTITY = { GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "a@example.invalid" };
const git = (cwd, ...args) => promisify(execFile)("git", args, { cwd, env: { ...process.env, ...IDENTITY } });
const VERIFY = ["npm", "run", "verify"];
// node's spec reporter's summary of one failing test, as jskit test prints it.
const B_FAILS = "✔ a passes (1ms)\n✖ b fails (2ms)\n\n✖ failing tests:\n\ntest at b.test.js:3:1\n✖ b fails (2ms)\n  AssertionError\nℹ fail 1\n";
// Playwright's summary of two failing tests in one file.
const PLAYWRIGHT_FAILS = [
  "Running 3 tests using 1 worker", "  2 failed",
  "    [chromium] › e2e/[id].spec.ts:9:1 › opens (the owner's) record ──────",
  "    [chromium] › e2e/[id].spec.ts:20:3 › signs off ──────", "  1 passed (5.1s)"
].join("\n");

/** A repository with one commit at `folder`, holding `files`, its installed dependencies ignored. */
async function repository(folder, files) {
  await mkdir(folder, { recursive: true });
  await git(folder, "init", "--quiet");
  await writeFile(path.join(folder, ".gitignore"), "node_modules/\n");
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await writeFile(path.join(folder, file), text);
  }
  await git(folder, "add", "--all");
  await git(folder, "commit", "--quiet", "-m", "first");
}

async function scratch(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-check-records-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("a check that passed on exactly these inputs answers that pass at once, and runs again when one byte of them changes", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  const copy = path.join(root, "connected", "lib");
  await repository(session, { "app.js": "export const value = 1;\n" });
  await repository(copy, { "lib.js": "export const value = 1;\n" });
  // A working change: the pass is of the tree as it is, not of its commit.
  await writeFile(path.join(session, "app.js"), "export const value = 2;\n");
  let development = { SHOP_NAME: "Shop" };
  const records = createCheckRecords({
    stateRoot: async () => path.join(root, "state"), environment: async () => development, copiesOf: () => [{ name: "lib", path: copy }]
  });
  let runs = 0;
  let exit = 0;
  // A host's check: asked first, run and recorded unless answered.
  const check = async (argv = VERIFY, during = async () => {}) => {
    const asked = { session: {}, argv, cwd: session, treeRoot: session };
    const before = await records.consult(asked);
    if (before.answer) return { answered: before.answer };
    runs += 1;
    await during();
    return { record: await records.record({ ...asked, key: before.key }, { command: argv.join(" "), exit, runId: `chk_${runs}` }) };
  };

  const first = await check();
  assert.equal(runs, 1);
  const again = await check();
  assert.equal(runs, 1, "the same check on the same inputs runs nothing");
  assert.equal(again.answered.runId, first.record.runId, "it answers that pass");

  // One byte of a tracked file, an untracked file, one byte of a connected copy, the installed dependencies, the
  // Development Env, another file list: each runs it again, once.
  const changes = [
    () => appendFile(path.join(session, "app.js"), "\n"),
    () => writeFile(path.join(session, "new.js"), "export {};\n"),
    () => appendFile(path.join(copy, "lib.js"), " "),
    async () => {
      await mkdir(path.join(session, "node_modules"), { recursive: true });
      await writeFile(path.join(session, "node_modules", ".package-lock.json"), "{\"lockfileVersion\":3}\n");
    },
    () => {
      development = { SHOP_NAME: "Shop 2" };
    }
  ];
  for (const [index, change] of changes.entries()) {
    await change();
    await check();
    assert.equal(runs, index + 2, `change ${index + 1} runs it again`);
    await check();
    assert.equal(runs, index + 2, `change ${index + 1}'s pass answers the next check`);
  }
  // The command as asked, its files included: another file list is another check.
  const before = runs;
  await check(["npm", "test", "--", "app.js"]);
  await check(["npm", "test", "--", "app.js", "new.js"]);
  await check(["npm", "test", "--", "app.js"]);
  assert.equal(runs, before + 2);

  // A run whose inputs changed while it ran keeps no pass: what passed is not what is there now.
  await check(["npm", "run", "lint"], () => appendFile(path.join(session, "app.js"), "// edited during the run\n"));
  await check(["npm", "run", "lint"]);
  assert.equal(runs, before + 4, "an edit during the run runs it again");

  // A check that fails records no pass: it runs again on the same inputs.
  exit = 1;
  await appendFile(path.join(session, "app.js"), "\n");
  await check();
  await check();
  assert.equal(runs, before + 6);
});

test("a failed check of named files asked again runs only the files that failed; once that passes, the next runs them all", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, { "a.test.js": "export {};\n", "b.test.js": "export {};\n" });
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  const files = ["a.test.js", "b.test.js"];
  // A runner that runs exactly the files it is given, as node --test does.
  const asked = { session: {}, argv: [...VERIFY, "--", ...files], cwd: session, treeRoot: session, narrowable: true, command: ["node", "--test"], files };
  let runs = 0;
  const ran = [];
  const check = async (exit, output = "") => {
    const before = await records.consult(asked);
    if (before.answer) return { answered: before.answer };
    runs += 1;
    ran.push(before.narrow ? before.narrow.runArgv.slice(2) : files);
    const record = await records.record({ ...asked, key: before.key },
      { command: asked.argv.join(" "), exit, runId: `chk_${runs}`, output, runnerCommand: ["node", "--test"], narrowed: before.narrow ?? null });
    return { record, line: before.narrow?.line ?? "" };
  };

  const failed = await check(1, B_FAILS);
  assert.deepEqual(failed.record.failing.files, ["b.test.js"], "which named file failed, from the runner's own output");

  const rerun = await check(0);
  assert.match(rerun.line, new RegExp(`rerunning only the 1 test file of 2 that failed last time \\(check ${failed.record.runId}\\): b\\.test\\.js\\. `
    + "The whole set runs once at the end", "u"));
  assert.deepEqual(ran, [files, ["b.test.js"]], "the failed file alone");

  const whole = await check(0);
  assert.equal(whole.line, "");
  assert.deepEqual(ran.at(-1), files, "a failed-only pass is no pass of the whole check: it runs them all once");
  assert.ok((await check(0)).answered);
  assert.equal(runs, 3, "and that pass of all of them answers the next");
});

test("a failed browser check asked again runs only its failing tests by Playwright's location; a crashed run runs whole", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, {
    "package.json": JSON.stringify({ scripts: { "test:e2e": "playwright test" } }), "e2e/[id].spec.ts": "test('opens', () => {});\n"
  });
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  const asked = { session: {}, argv: ["npm", "run", "test:e2e"], cwd: session, treeRoot: session, narrowable: true, command: ["npm", "run", "test:e2e"] };
  let runs = 0;
  const check = async (exit, output = "") => {
    const before = await records.consult(asked);
    if (before.answer) return { answered: before.answer };
    runs += 1;
    const record = await records.record({ ...asked, key: before.key },
      { command: asked.argv.join(" "), exit, runId: `chk_${runs}`, output, runnerCommand: asked.command, narrowed: before.narrow ?? null });
    return { record, narrow: before.narrow ?? null };
  };

  const failed = await check(1, PLAYWRIGHT_FAILS);
  assert.deepEqual(failed.record.failing.tests, ["e2e/[id].spec.ts:9:1", "e2e/[id].spec.ts:20:3"]);
  const rerun = await check(0, "  2 passed (2.0s)\n");
  assert.deepEqual(rerun.narrow.runArgv, ["npm", "run", "test:e2e", "--", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$:9:1", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$:20:3"]);
  assert.equal(rerun.narrow.line, `rerunning only the 2 tests that failed last time (check ${failed.record.runId}): e2e/[id].spec.ts:9:1 `
    + "e2e/[id].spec.ts:20:3. All of its tests run once at the end: the plan's final check, or this check asked again once this run passes.");
  // The next ask after a passing rerun runs everything: a narrowed pass is no pass of the check.
  const next = await check(1, "Error: Process from config.webServer was not able to start. Exit code: 1\n");
  assert.equal(next.narrow, null, "after a passing rerun, the whole check");
  // A crashed run, whose output names no failing test, runs whole again.
  assert.equal((await check(1, PLAYWRIGHT_FAILS)).narrow, null, "after a crash, the whole check");
  // A test file changed since the failed run runs whole: its tests' lines may have moved.
  await appendFile(path.join(session, "e2e/[id].spec.ts"), "test('signs off', () => {});\n");
  assert.deepEqual((await check(0)).narrow.runArgv, ["npm", "run", "test:e2e", "--", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$"]);
});

test("a run that took over half as long again and over 30 s more than its command's last pass there says so, warning only", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, { "app.js": "export const value = 1;\n" });
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  let runs = 0;
  const run = async (argv, durationMs, extra = {}) => {
    runs += 1;
    // Each run on another tree: the warning compares a command's runs on any tree.
    await appendFile(path.join(session, "app.js"), "\n");
    return records.record({ session: {}, argv, cwd: session, treeRoot: session },
      { command: argv.join(" "), exit: 0, runId: `chk_${runs}`, durationMs, where: "ada (4 CPUs)", ...extra });
  };
  const first = await run(VERIFY, 60_000);
  assert.equal(first.warning, undefined);
  const slow = await run(VERIFY, 100_000);
  assert.equal(slow.warning, `this run took 100.0 s, over half as long again as its last pass (60.0 s on ada (4 CPUs), check chk_1, ${first.at}): `
    + "something it runs may have grown slow.");
  assert.equal((await run(VERIFY, 140_000)).warning, undefined, "under half as long again as the last pass, 100 s");
  // A short check half as long again, by under 30 s: noise.
  await run(["npm", "test"], 20_000);
  assert.equal((await run(["npm", "test"], 45_000)).warning, undefined);
  // Elsewhere, or a run of only what failed: nothing to compare.
  assert.equal((await run(VERIFY, 400_000, { where: "this host" })).warning, undefined);
  assert.equal((await run(VERIFY, 400_000, { narrowed: { after: "chk_1", files: ["a.test.js"] } })).warning, undefined);
});

test("the check policy answers a check the host gave as it asked it, records its run, and counts a whole entry toward the suite", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  const stateRoot = path.join(root, "state");
  await repository(session, { "app.js": "export const value = 1;\n" });
  const store = { readSessionSourceDescriptor: async () => ({ sessionId: "session-1", metadata: { source_path: session } }), readSession: async () => ({}) };
  const policy = createCheckPolicy({
    project: {
      createSessionStore: async () => store,
      createRuntimeWithoutSource: async () => ({ stateRoot }),
      projectInspectionEnvironment: async () => ({ SHOP_NAME: "Shop" })
    },
    stack: async () => ({ verification: [{ label: "unit", argv: ["npm", "test"] }] })
  });
  const asked = { check: null, files: [], argv: ["make", "test"], cwd: session, treeRoot: session };
  const before = await policy.namedCheckRecord("session-1", asked);
  assert.equal(before.run, true);
  const recorded = await policy.recordNamedCheck("session-1", { ...asked, key: before.key, command: "make test", exit: 0, runId: "chk_1" });
  assert.match(recorded.tree, /^[a-f0-9]{64}$/u, "Vibe64 works out the tree itself");
  assert.equal((await policy.namedCheckRecord("session-1", asked)).answer.runId, "chk_1");
  // A whole run of the Stack's only entry, asked as the host asked it: the full test suite passed.
  await policy.recordWholeRun("session-1", { check: ["npm", "test"], argv: ["npm", "test"], cwd: session, treeRoot: session, command: "npm test", exit: 0, runId: "chk_2" });
  assert.ok(await readFullTestSuitePass(stateRoot));
});

test("Vibe64's own plan runs answer passes and are recorded: an item's run reruns only its failed files, the final check gets its passed parts", async (t) => {
  const root = await scratch(t);
  // A session's own clone, as Vibe64 manages it.
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "tests/a.test.js": "export {};\n", "tests/b.test.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  const calls = [];
  const planned = [];
  let exit = 1;
  const host = {
    async runNamedFiles({ files, runArgv }) {
      calls.push(["named", files]);
      planned.push(runArgv);
      const output = exit ? B_FAILS.replace("test at b.test.js", "test at tests/b.test.js") : "ℹ pass 2\n";
      return { command: `vibe64-helper check -- node --test -- ${files.join(" ")}`, counts: null, exit, runId: `run_${calls.length}`, failedFiles: [], output };
    },
    async runWhole({ answered = {} }) {
      calls.push(["whole", Object.keys(answered)]);
      const part = answered.unit ? { label: "unit", ...answered.unit } : { label: "unit", command: "vibe64-helper check -- node --test", exit: 0, counts: null, runId: `run_${calls.length}` };
      return { command: part.command, counts: null, exit: 0, runId: part.runId, parts: [part] };
    },
    async runQuickCheck() {
      calls.push(["quick"]);
      const part = { label: "jskit check", command: "vibe64-helper check -- npx --no jskit check", exit: 0, counts: null, runId: `run_${calls.length}` };
      return { ...part, parts: [part] };
    },
    endPlanCheck() {}
  };
  const runner = createRecordedCheckRunner(host, { records, stack: async () => ({ verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [] }) });
  assert.equal(typeof runner.endPlanCheck, "function", "the host's own operations stay");
  const item = { session, label: "unit", files: ["tests/a.test.js", "tests/b.test.js"], cwd: source };

  await runner.runNamedFiles(item);
  exit = 0;
  await runner.runNamedFiles(item);
  assert.deepEqual(calls.at(-1), ["named", ["tests/b.test.js"]], "the item's failed file alone");
  assert.deepEqual(planned.at(-1), ["node", "--test", "tests/b.test.js"], "planned for that file alone");
  await runner.runNamedFiles(item);
  assert.deepEqual(calls.at(-1), ["named", item.files], "after a pass of only what failed, every file once");
  const answered = await runner.runNamedFiles(item);
  assert.equal(calls.length, 3, "that pass answers the next");
  assert.deepEqual([answered.exit, answered.runId], [0, "run_3"]);

  await runner.runWhole({ session });
  await runner.runWhole({ session });
  assert.deepEqual(calls.slice(-2), [["whole", []], ["whole", ["unit"]]], "a part that passed on exactly what it checks is answered");
  await runner.runQuickCheck({ session });
  const quick = await runner.runQuickCheck({ session });
  assert.equal(calls.filter(([kind]) => kind === "quick").length, 1);
  assert.equal(quick.parts[0].label, "jskit check");
});
