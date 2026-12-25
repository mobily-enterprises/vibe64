// The project's check records (checkRecords.js), which every check a host runs and every run of Vibe64's own plan meet:
// a check that passed is never run again on exactly what it checked (the owner, 9 Dec 2026: "if a test has passed, and
// the code hasn't changed, it must NOT run again"), a failed check asked again runs only what failed ("it should only
// ever redo the test that failed. The full pass will then catch any cross-breakage."), and a check that grows slow says
// so. A host's check runner asks these rules and reports to them; it keeps none of its own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

test("a slow run's growth warning rounds to whole seconds before it splits them into minutes, never 60 s of a minute", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, { "app.js": "export const value = 1;\n" });
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  let runs = 0;
  const run = async (durationMs) => {
    runs += 1;
    await appendFile(path.join(session, "app.js"), "\n");
    return records.record({ session: {}, argv: VERIFY, cwd: session, treeRoot: session },
      { command: VERIFY.join(" "), exit: 0, runId: `chk_${runs}`, durationMs, where: "ada (4 CPUs)" });
  };
  const first = await run(119_600);
  const slow = await run(299_600);
  assert.equal(slow.warning, `this run took 5 min 0 s, over half as long again as its last pass (119.6 s on ada (4 CPUs), check chk_1, ${first.at}): `
    + "something it runs may have grown slow.");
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
  const whole = { check: null, files: [], argv: ["npm", "test"], cwd: session, treeRoot: session };
  const { key } = await policy.namedCheckRecord("session-1", whole);
  // Review, 10 Dec 2026: the entry run from a folder below the checkout's root (cd packages/web && npm test) is no run of
  // the entry as declared: it counts toward no full test suite.
  const below = path.join(session, "packages", "web");
  await mkdir(below, { recursive: true });
  const elsewhere = { ...whole, cwd: below };
  const { key: belowKey } = await policy.namedCheckRecord("session-1", elsewhere);
  await policy.recordWholeRun("session-1", { ...elsewhere, check: ["npm", "test"], key: belowKey, command: "npm test", exit: 0, runId: "chk_below" });
  assert.equal(await readFullTestSuitePass(stateRoot), null);
  assert.equal((await policy.namedCheckRecord("session-1", whole)).run, true, "nor answers the entry at the root");
  await policy.recordWholeRun("session-1", { ...whole, check: ["npm", "test"], key, command: "npm test", exit: 0, runId: "chk_2" });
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

/** A session's checks over a scratch repository: records, and a check that consults, runs (by `run`) and records. */
async function checks(t, files, { copiesOf = () => [], values = {}, warn } = {}) {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, files);
  const stateRoot = path.join(root, "state");
  const records = createCheckRecords({ stateRoot: async () => stateRoot, environment: async () => values, copiesOf, ...(warn ? { warn } : {}) });
  let runs = 0;
  const check = async (asked, { exit = 0, output = "", during = async () => {} } = {}) => {
    const full = { session: {}, cwd: session, treeRoot: session, ...asked };
    const before = await records.consult(full);
    if (before.answer) return { answered: before.answer, before };
    runs += 1;
    await during();
    const record = await records.record({ ...full, key: before.key },
      { command: full.argv.join(" "), exit, runId: `chk_${runs}`, output, runnerCommand: full.command, narrowed: before.narrow ?? null });
    return { record, before };
  };
  return { root, session, stateRoot, records, check, runs: () => runs };
}

// Review, 10 Dec 2026: a whole check is run only through its Test files entry's runner, never as a command of several
// parts given the files (npm run verify -- <file> sent it to one part).
test("a failed whole check runs only its failing files through its Test files entry, and whole when its command has several parts", async (t) => {
  const { check } = await checks(t, {
    "package.json": JSON.stringify({ scripts: { verify: "jskit verify", "test:server": "jskit test" } }), "b.test.js": "export {};\n"
  });
  const verify = { argv: ["npm", "run", "verify"], narrowable: true };
  await check({ ...verify, command: ["npm", "run", "verify"] }, { exit: 1, output: B_FAILS });
  assert.equal((await check({ ...verify, command: ["npm", "run", "verify"] }, { exit: 1, output: B_FAILS })).before.narrow, undefined,
    "its own command, of several parts: whole");
  const entry = await check({ ...verify, command: ["npm", "run", "test:server"] }, { exit: 0 });
  assert.deepEqual(entry.before.narrow.runArgv, ["npm", "run", "test:server", "--", "b.test.js"], "its Test files entry's runner, of the failing file");
});

// Review, 10 Dec 2026: a failing file the check didn't name was dropped, and the named ones that failed rerun alone.
test("a failure in a file the check didn't name (a helper, the code under test) runs the check whole", async (t) => {
  const { check } = await checks(t, { "a.test.js": "export {};\n", "b.test.js": "export {};\n", "helpers/db.js": "export {};\n" });
  const named = { argv: [...VERIFY, "--", "a.test.js", "b.test.js"], narrowable: true, command: ["node", "--test"], files: ["a.test.js", "b.test.js"] };
  const helper = B_FAILS.replace("test at b.test.js:3:1", "test at b.test.js:3:1\ntest at helpers/db.js:9:1");
  await check(named, { exit: 1, output: helper });
  assert.equal((await check(named)).before.narrow, undefined);
});

// Review, 10 Dec 2026: Playwright names a file from its test folder, so the file Vibe64 hashed was never there, and a
// changed spec's old lines ran.
test("a failing file named from the runner's test folder is found in the checkout, and one that can't be read counts as changed", async (t) => {
  const { session, check } = await checks(t, {
    "package.json": JSON.stringify({ scripts: { "test:e2e": "playwright test" } }), "tests/e2e/[id].spec.ts": "test('opens', () => {});\n"
  });
  const browser = { argv: ["npm", "run", "test:e2e"], narrowable: true, command: ["npm", "run", "test:e2e"] };
  await check(browser, { exit: 1, output: PLAYWRIGHT_FAILS });
  await appendFile(path.join(session, "tests/e2e/[id].spec.ts"), "test('signs off', () => {});\n");
  assert.deepEqual((await check(browser, { exit: 1, output: PLAYWRIGHT_FAILS })).before.narrow.runArgv,
    ["npm", "run", "test:e2e", "--", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$"], "the changed spec whole, not its old lines");
  // A failing spec no file of the checkout is: it can't be read, so it counts as changed.
  const elsewhere = PLAYWRIGHT_FAILS.replaceAll("e2e/[id].spec.ts", "e2e/gone.spec.ts");
  await check(browser, { exit: 1, output: elsewhere });
  assert.deepEqual((await check(browser)).before.narrow.runArgv, ["npm", "run", "test:e2e", "--", "(?:^|/)e2e/gone\\.spec\\.ts$"]);
});

// Review, 10 Dec 2026: a run reported without the key it was asked under kept a pass of whatever was there when reported.
test("a run reported without the key it was asked under, or whose connected copies can't be read, keeps no pass", async (t) => {
  const { session, records, runs } = await checks(t, { "app.js": "export const value = 1;\n" });
  const asked = { session: {}, argv: ["npm", "test"], cwd: session, treeRoot: session };
  await records.record(asked, { command: "npm test", exit: 0, runId: "chk_unkeyed" });
  assert.equal((await records.consult(asked)).run, true, "no pass without the key");
  let readable = true;
  const unreadable = await checks(t, { "app.js": "export {};\n" }, {
    copiesOf: () => {
      if (!readable) throw new Error("the connected copies' records can't be read");
      return [];
    }
  });
  readable = false;
  await unreadable.check({ argv: ["npm", "test"] });
  await unreadable.check({ argv: ["npm", "test"] });
  assert.equal(unreadable.runs(), 2, "with its copies unknown, nothing is keyed: it runs each time");
  assert.equal(runs(), 0);
});

test("the key reads a checkout from its repository's top, its root's .env files, and a whole entry's run asked another way", async (t) => {
  const { root, records, check, runs } = await checks(t, {});
  const repo = path.join(root, "repo");
  await repository(repo, { "app/package.json": "{}\n", "app/main.js": "export {};\n" });
  // The app's .env is ignored, as an app's usually is.
  await writeFile(path.join(repo, ".git", "info", "exclude"), "app/.env\n");
  const app = path.join(repo, "app");
  const asked = { argv: ["npm", "test"], cwd: app, treeRoot: app };
  await check(asked);
  await appendFile(path.join(app, "main.js"), "// changed\n");
  await check(asked);
  assert.equal(runs(), 2, "a change inside a checkout below its repository's top runs it again");
  await writeFile(path.join(app, ".env"), "SHOP=1\n");
  await check(asked);
  await check(asked);
  assert.equal(runs(), 3, "a new .env at its root runs it again, once");
  // An .env that links elsewhere is keyed by what it links to.
  await rm(path.join(app, ".env"));
  await writeFile(path.join(root, "shared.env"), "SHOP=1\n");
  await symlink(path.join(root, "shared.env"), path.join(app, ".env"));
  await check(asked);
  assert.equal(runs(), 3, "a link to the same content is the same input");
  await writeFile(path.join(root, "shared.env"), "SHOP=2\n");
  await check(asked);
  assert.equal(runs(), 4, "a change to the file it links to runs it again");
  // A whole entry run through a managed runner answers the entry as declared.
  const managed = { session: {}, argv: ["vibe64-helper", "playwright", "npm-run", "test"], cwd: app, treeRoot: app };
  const before = await records.consult(managed);
  await records.record({ ...managed, key: before.key }, { command: "managed", exit: 0, runId: "chk_managed", entry: ["npm", "run", "test"] });
  assert.equal((await records.consult({ ...managed, argv: ["npm", "run", "test"] })).answer?.runId, "chk_managed");
});

// Review, 10 Dec 2026: a records file was moved aside by whichever read found it unreadable, outside the lock.
test("a records file that can't be read is moved aside only by the next record, under the lock, with a warning", async (t) => {
  const warnings = [];
  const { stateRoot, records, check } = await checks(t, { "app.js": "export {};\n" }, { warn: (text) => warnings.push(text) });
  const file = path.join(stateRoot, "checks", "check-runs.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "{ not json");
  // An old one moved aside over a week ago goes as another is moved aside.
  await writeFile(`${file}.unreadable-1000`, "old");
  assert.deepEqual(await records.readRecords(), []);
  await check({ argv: ["npm", "test"] }, { during: async () => {
    assert.equal(await readFile(file, "utf8"), "{ not json", "asking moves nothing");
    assert.deepEqual(warnings, []);
  } });
  assert.match(warnings[0], /could not be read, so they were moved to \S+check-runs\.json\.unreadable-\d+ and start again empty\./u);
  assert.equal(await readFile(warnings[0].match(/moved to (\S+) and/u)[1], "utf8"), "{ not json", "kept as it was");
  assert.equal((await records.readRecords()).length, 1, "the record that moved it is the file's first");
  assert.equal(await readFile(`${file}.unreadable-1000`, "utf8").catch(() => null), null);
});

// Review, 10 Dec 2026: a record capped to its files (no tests) made the rerun builders throw, and the check unrecordable.
test("a failure of many tests keeps only their files: asked again it runs those files, then whole, and that pass answers", async (t) => {
  const { session, check, runs } = await checks(t, { "a.spec.ts": "export {};\n" });
  const many = ["  101 failed", ...Array.from({ length: 101 }, (unused, n) => `    [chromium] › a.spec.ts:${n + 1}:1 › t${n}`)].join("\n");
  await writeFile(path.join(session, "package.json"), JSON.stringify({ scripts: { e2e: "playwright test" } }));
  const browser = { argv: ["npm", "run", "e2e"], narrowable: true, command: ["npm", "run", "e2e"] };
  const ran = await check(browser, { exit: 1, output: many });
  assert.deepEqual([ran.record.failing.tests, ran.record.failing.files], [undefined, ["a.spec.ts"]]);
  assert.deepEqual((await check(browser)).before.narrow.runArgv, ["npm", "run", "e2e", "--", "(?:^|/)a\\.spec\\.ts$"]);
  assert.equal((await check(browser)).record.exit, 0, "after the narrowed pass, the whole check");
  assert.ok((await check(browser)).answered);
  assert.equal(runs(), 3);
});

test("the project's quick check keeps its pass in the records: a restarted Vibe64 answers it from there", async (t) => {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "app.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  let quick = 0;
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole() { return assert.fail("no final check runs"); },
    async runQuickCheck() {
      quick += 1;
      const part = { label: "jskit check", argv: ["npx", "--no", "jskit", "check"], command: "a command line only for the person", exit: 0, counts: null, runId: `run_${quick}` };
      return { ...part, parts: [part] };
    }
  };
  const fresh = () => createRecordedCheckRunner(host, {
    records: createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] }),
    stack: async () => ({ verification: [], testFiles: [] })
  });
  await fresh().runQuickCheck({ session });
  const answered = await fresh().runQuickCheck({ session });
  assert.equal(quick, 1, "its first run's pass, kept with the key it started under, answers the next");
  assert.deepEqual([answered.parts[0].label, answered.runId], ["jskit check", "run_1"]);
});

// E79, 8 Dec 2026 (moved from the host's runner, which kept passes of its own by the tree alone): a project's final
// check was at part 2 of 9 when a message stopped it, and Resume ran it from part 1 again on the same tree.
test("the plan's final check goes on where it stopped on exactly the same inputs; a changed tree runs every part", async (t) => {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "app.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const verification = [
    { label: "jskit check", argv: ["npm", "run", "jskit:check"] }, { label: "lint", argv: ["npm", "run", "lint"] }, { label: "unit tests", argv: ["npm", "test"] }
  ];
  let lintPasses = false;
  let next = 0;
  const ran = [];
  // A host's final check, as the contract has it: every part but those answered, each part's own run.
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole({ answered = {} }) {
      const parts = verification.map(({ label, argv }) => {
        if (answered[label]) return { label, ...answered[label] };
        ran.push(label);
        next += 1;
        return { label, command: `vibe64-helper check -- ${argv.join(" ")}`, exit: label === "lint" && !lintPasses ? 1 : 0, counts: null, runId: `chk_${next}` };
      });
      return { command: "all", counts: null, exit: parts.find((part) => part.exit !== 0)?.exit ?? 0, runId: "", parts };
    }
  };
  const runner = createRecordedCheckRunner(host, {
    records: createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] }),
    stack: async () => ({ verification, testFiles: [] })
  });
  assert.equal((await runner.runWhole({ session })).exit, 1);
  lintPasses = true;
  const resumed = await runner.runWhole({ session });
  assert.deepEqual(ran, ["jskit check", "lint", "unit tests", "lint"], "the passed parts 1 and 3 are not run again");
  assert.deepEqual(resumed.parts.map(({ label, exit, runId }) => [label, exit, runId]),
    [["jskit check", 0, "chk_1"], ["lint", 0, "chk_4"], ["unit tests", 0, "chk_3"]], "a passed part's own run stands");
  await appendFile(path.join(source, "app.js"), "// changed\n");
  await runner.runWhole({ session });
  assert.deepEqual(ran.slice(4), ["jskit check", "lint", "unit tests"], "a changed tree runs every part");
});

// Review, 10 Dec 2026: a final check stopped during part 3 (Stop, a lost test machine) answered a refusal with no parts,
// so Retry on the same tree ran parts 1 and 2 again (E79 again). The host now answers the parts finished so far.
test("a final check stopped during part 3 keeps parts 1 and 2: Retry on the same inputs answers them and runs from part 3", async (t) => {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "app.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const verification = ["one", "two", "three", "four"].map((label) => ({ label, argv: ["npm", "run", label] }));
  let stopAt = "three";
  let next = 0;
  const ran = [];
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole({ answered = {} }) {
      const parts = [];
      for (const { label, argv } of verification) {
        if (answered[label]) {
          parts.push({ label, ...answered[label] });
          continue;
        }
        ran.push(label);
        if (label === stopAt) return { refusal: { reason: "stopped", fix: "" }, parts };
        next += 1;
        parts.push({ label, command: `vibe64-helper check -- ${argv.join(" ")}`, exit: 0, counts: null, runId: `chk_${next}` });
      }
      return { command: "all", counts: null, exit: 0, runId: "", parts };
    }
  };
  const runner = createRecordedCheckRunner(host, {
    records: createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] }),
    stack: async () => ({ verification, testFiles: [] })
  });
  const stopped = await runner.runWhole({ session });
  assert.deepEqual([stopped.refusal.reason, stopped.parts.map(({ label }) => label)], ["stopped", ["one", "two"]]);
  stopAt = "";
  const retried = await runner.runWhole({ session });
  assert.deepEqual(ran, ["one", "two", "three", "three", "four"], "Retry ran from part 3");
  assert.deepEqual(retried.parts.map(({ label, runId }) => [label, runId]), [["one", "chk_1"], ["two", "chk_2"], ["three", "chk_3"], ["four", "chk_4"]]);
});

// Review, 10 Dec 2026: the check policy dropped the failure cap a host reported, so a run that reached it narrowed.
test("the check policy passes the host's failure cap on: a run that reached it is asked again whole", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, { "b.test.js": "export {};\n" });
  const store = { readSessionSourceDescriptor: async () => ({ sessionId: "session-1", metadata: { source_path: session } }), readSession: async () => ({}) };
  const policy = createCheckPolicy({
    project: {
      createSessionStore: async () => store,
      createRuntimeWithoutSource: async () => ({ stateRoot: path.join(root, "state") }),
      projectInspectionEnvironment: async () => ({})
    },
    stack: async () => ({ verification: [] })
  });
  const command = ["node", "--test"];
  const asked = { check: null, files: [], argv: command, cwd: session, treeRoot: session, narrowable: true, command, filter: [] };
  // 20 failing tests, the limit the host ran it with: its runner may have stopped there, before its other tests ran.
  const report = { argv: command, cwd: session, treeRoot: session, command: "node --test", exit: 1, runnerCommand: command,
    output: B_FAILS.replace("ℹ fail 1", "ℹ fail 20") };
  const { key } = await policy.namedCheckRecord("session-1", asked);
  await policy.recordNamedCheck("session-1", { ...report, key, runId: "chk_uncapped" });
  const narrowed = await policy.namedCheckRecord("session-1", asked);
  assert.deepEqual(narrowed.narrow?.runArgv, ["node", "--test", "b.test.js"], "without a cap, it runs only what failed");
  await policy.recordNamedCheck("session-1", { ...report, key: narrowed.key, runId: "chk_capped", failureCap: 20 });
  const capped = await policy.namedCheckRecord("session-1", asked);
  assert.deepEqual([capped.run, capped.narrow], [true, undefined], "20 failures at a cap of 20: whole");
});

// 12 Dec 2026: a plan's measurement before its changes, answered by the previous plan's final check's pass, had no times.
test("a whole part's pass keeps its runner's end-of-run report, which the pass answering it again gives; a named check's keeps none", async (t) => {
  const root = await scratch(t);
  const session = path.join(root, "session");
  await repository(session, { "b.test.js": "export {};\n" });
  const store = { readSessionSourceDescriptor: async () => ({ sessionId: "session-1", metadata: { source_path: session } }), readSession: async () => ({}) };
  const policy = createCheckPolicy({
    project: {
      createSessionStore: async () => store,
      createRuntimeWithoutSource: async () => ({ stateRoot: path.join(root, "state") }),
      projectInspectionEnvironment: async () => ({})
    },
    stack: async () => ({ verification: [] })
  });
  const command = ["node", "--test"];
  const asked = { check: null, files: [], argv: command, cwd: session, treeRoot: session, narrowable: true, command, filter: [] };
  const timeReport = "Slowest files:\n  b.test.js 4.2 s\nWall time 5.0 s\n";
  const output = `${"✔ a passes (1ms)\n".repeat(1000)}${timeReport}`;
  const report = { argv: command, cwd: session, treeRoot: session, command: "node --test", exit: 0, runnerCommand: command, output };
  const { key } = await policy.namedCheckRecord("session-1", asked);
  await policy.recordNamedCheck("session-1", { ...report, key, runId: "chk_whole", failureCap: 20 });
  const answered = await policy.namedCheckRecord("session-1", asked);
  assert.equal(answered.answer?.runId, "chk_whole");
  assert.ok(answered.answer.report.endsWith(timeReport), "the end of its output, its runner's report");
  assert.ok(answered.answer.report.length <= 8 * 1024 && answered.answer.report.startsWith("✔ a passes"), "from its first whole line");

  // A check of named files never runs with the failure limit: its pass keeps no report.
  await writeFile(path.join(session, "b.test.js"), "export const b = 1;\n");
  const named = { ...asked, argv: [...command, "b.test.js"] };
  const { key: namedKey } = await policy.namedCheckRecord("session-1", named);
  await policy.recordNamedCheck("session-1", { ...report, argv: named.argv, key: namedKey, runId: "chk_named" });
  assert.equal((await policy.namedCheckRecord("session-1", named)).answer?.report, undefined);
});

// Review, 10 Dec 2026: a final check's parts were kept only once its runner answered, so a Retry right after Stop, while
// the stopped part was still being torn down, ran the finished parts again.
test("each final-check part the host finishes is kept at once: Retry answers it though the stopped check never answered its parts", async (t) => {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "app.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const verification = ["one", "two", "three"].map((label) => ({ label, argv: ["npm", "run", label] }));
  const ran = [];
  let stopAt = "three";
  let next = 0;
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole({ answered = {}, onPartEnd }) {
      const parts = [];
      for (const { label, argv } of verification) {
        if (answered[label]) {
          parts.push({ label, ...answered[label] });
          continue;
        }
        ran.push(label);
        // Stopped: its teardown answers later, with no parts.
        if (label === stopAt) return { refusal: { reason: "stopped", fix: "" } };
        next += 1;
        const part = { label, command: `vibe64-helper check -- ${argv.join(" ")}`, exit: 0, counts: null, runId: `chk_${next}` };
        await onPartEnd?.(part);
        parts.push(part);
      }
      return { command: "all", counts: null, exit: 0, runId: "", parts };
    }
  };
  const runner = createRecordedCheckRunner(host, {
    records: createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] }),
    stack: async () => ({ verification, testFiles: [] })
  });
  assert.equal((await runner.runWhole({ session })).refusal.reason, "stopped");
  stopAt = "";
  await runner.runWhole({ session });
  assert.deepEqual(ran, ["one", "two", "three", "three"], "Retry ran from part 3");
});

// Review, 10 Dec 2026: a failed final check now helps the next ask of its part run only what failed.
test("a final check's failed part is kept with its failures: the agent's check of that part asked again runs only what failed", async (t) => {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, { "tests/b.test.js": "export {};\n" });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole() {
      const part = { label: "unit", command: "vibe64-helper check -- node --test", exit: 1, counts: null, runId: "chk_1",
        output: B_FAILS.replace("test at b.test.js", "test at tests/b.test.js") };
      return { command: part.command, counts: null, exit: 1, runId: "chk_1", parts: [part] };
    }
  };
  const runner = createRecordedCheckRunner(host, { records, stack: async () => ({ verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [] }) });
  await runner.runWhole({ session });
  const asked = { session, argv: ["node", "--test"], cwd: source, treeRoot: source, narrowable: true, command: ["node", "--test"] };
  assert.deepEqual((await records.consult(asked)).narrow?.runArgv, ["node", "--test", "tests/b.test.js"]);
});

// Review, 10 Dec 2026: a part whose output was cut to its last 256 KiB narrowed to the failures that end named, fewer
// than its host counted in the whole output.
test("a run whose host counted more failures than the end of its output names, or as many as its cap, is asked again whole", async (t) => {
  const { session, records } = await checks(t, { "b.test.js": "export {};\n" });
  const command = ["node", "--test"];
  const check = { session: {}, argv: command, cwd: session, treeRoot: session };
  const asked = { ...check, narrowable: true, command };
  const ran = async (runId, extra) => {
    const { key } = await records.consult(asked);
    await records.record({ ...check, key }, { command: "node --test", exit: 1, runId, output: B_FAILS, runnerCommand: command, ...extra });
    return records.consult(asked);
  };
  const counts = (failed) => ({ counts: { passed: 1, failed, skipped: 0 } });
  const asks = [await ran("chk_1", counts(1)), await ran("chk_2", counts(3)), await ran("chk_3", { ...counts(20), failureCap: 20 })];
  // Every failure it counted named: only that file; 3 failed with 1 named, or 20 at a cap of 20: whole.
  assert.deepEqual(asks.map((answer) => answer.narrow?.runArgv ?? (answer.run && "whole")), [[...command, "b.test.js"], "whole", "whole"]);
});

// The owner, 10 Dec 2026: "The sharding only makes sense if then only the failing tests are fixed. Otherwise it's a
// monumental waste of time." A plan's final check of three parts: a lint (no test runner of the table) and two node
// test parts, each a package script, whose failures their own reports name.
const FINAL_PARTS = [
  { label: "lint", argv: ["npm", "run", "lint"] },
  { label: "unit", argv: ["npm", "run", "test:unit"] },
  { label: "api", argv: ["npm", "run", "test:api"] }
];
const failsIn = (file) => B_FAILS.replace("test at b.test.js", `test at ${file}`);

/**
 * A session's final checks over a scratch source, through the host's runner as Vibe64 wraps it: `outcome(label, files,
 * narrowing)` says how each part the host runs ends (`files`: the failing files it was given, null for a whole run;
 * `narrowing`: the part's whole narrowing, and any other field it gives goes on the part's answer, such as its `shards`);
 * `ran` is what the host ran, `requests` what it was asked.
 */
async function finalChecks(t, outcome) {
  const root = await scratch(t);
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await repository(source, {
    "package.json": JSON.stringify({ scripts: { lint: "eslint .", "test:unit": "node --test", "test:api": "node --test" } }),
    "app.js": "export const name = 1;\n",
    "tests/unit/a.test.js": "export {};\n",
    "tests/unit/b.test.js": "export {};\n",
    "tests/api/c.test.js": "export {};\n"
  });
  const session = { sessionId: "session-1", metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } };
  const stateRoot = path.join(root, "state");
  const records = createCheckRecords({ stateRoot: async () => stateRoot, environment: async () => ({}), copiesOf: () => [] });
  const ran = [];
  const requests = [];
  let next = 0;
  const host = {
    async runNamedFiles() { return assert.fail("no item runs"); },
    async runWhole(request) {
      const { answered = {}, narrowed = {}, onPartEnd } = request;
      requests.push(request);
      const parts = [];
      for (const { label, argv } of FINAL_PARTS) {
        if (answered[label]) {
          parts.push({ label, ...answered[label] });
          continue;
        }
        // A narrowed part, as the contract has it: its declared command, `--`, then its failing files.
        const files = narrowed[label]?.files || null;
        ran.push([label, files]);
        next += 1;
        const { exit = 0, output = "", ...extra } = outcome(label, files, narrowed[label]) || {};
        const command = `vibe64-helper check -- ${[...argv, ...(files ? ["--", ...files] : [])].join(" ")}`;
        const part = { label, command, exit, counts: null, runId: `chk_${next}`, failedFiles: [], output, ...extra };
        await onPartEnd?.(part);
        parts.push(part);
      }
      return { command: "all", counts: null, exit: parts.find((part) => part.exit !== 0)?.exit ?? 0, runId: "", parts };
    }
  };
  const runner = createRecordedCheckRunner(host, { records, stack: async () => ({ verification: FINAL_PARTS, testFiles: [] }) });
  const inputs = (argv) => records.inputsOf({ session, argv, cwd: source, treeRoot: source });
  return {
    source, session, stateRoot, records, ran, requests,
    check: () => runner.runWhole({ session }),
    // Each part's pass on the tree as it is now, and whether every part has one.
    partPass: async (label) => records.passOf((await inputs(FINAL_PARTS.find((part) => part.label === label).argv)).key),
    passed: async () => records.entriesPassed((await inputs([])).tree, {}, FINAL_PARTS.map(({ argv }) => argv))
  };
}

test("a final check's failed part reruns only its failing files on the same tree; their pass completes the part, which Retry then answers", async (t) => {
  // The whole run fails, then its first rerun (a busy machine, say); the second passes.
  let unitFails = 2;
  const f = await finalChecks(t, (label) => (label === "unit" && unitFails-- > 0 ? { exit: 1, output: failsIn("tests/unit/b.test.js") } : null));
  assert.equal((await f.check()).exit, 1);
  assert.deepEqual(f.ran, [["lint", null], ["unit", null], ["api", null]]);

  await f.check();
  assert.deepEqual(Object.keys(f.requests[1].answered), ["lint", "api"]);
  assert.deepEqual(f.requests[1].narrowed, {
    unit: {
      files: ["tests/unit/b.test.js"],
      line: "rerunning only the 1 test file that failed in its last run (check chk_2): tests/unit/b.test.js. " +
        "The rest of the part passed already, so a pass of these completes it."
    }
  });
  assert.deepEqual(f.ran.slice(3), [["unit", ["tests/unit/b.test.js"]]]);
  assert.equal(await f.partPass("unit"), null, "a narrowed run that fails keeps no pass");
  assert.equal(await f.passed(), false);

  // Retry narrows again from the newest failure; its pass completes the whole run's.
  assert.equal((await f.check()).exit, 0);
  assert.deepEqual(f.requests[2].narrowed.unit.files, ["tests/unit/b.test.js"]);
  assert.match(f.requests[2].narrowed.unit.line, /\(check chk_4\)/u);
  const completed = await f.partPass("unit");
  assert.deepEqual([completed.runId, completed.narrowed.files, completed.completes], ["chk_5", ["tests/unit/b.test.js"], { after: "chk_2" }]);
  assert.equal(await f.passed(), true, "every part passed on this tree, the completed one included");

  const answered = await f.check();
  assert.deepEqual([Object.keys(f.requests[3].answered), f.ran.length], [["lint", "unit", "api"], 5], "Retry answers every part");
  assert.deepEqual(answered.parts.map(({ label, runId }) => [label, runId]), [["lint", "chk_1"], ["unit", "chk_5"], ["api", "chk_3"]]);
});

test("a fix that changed only the failing test file reruns only it; the other test part keeps its pass, the lint runs whole, and both count toward the suite", async (t) => {
  let fixed = false;
  const f = await finalChecks(t, (label) => (label === "unit" && !fixed ? { exit: 1, output: failsIn("tests/unit/b.test.js") } : null));
  await f.check();
  // The fix, committed: the failing test file alone.
  await appendFile(path.join(f.source, "tests/unit/b.test.js"), "// fixed\n");
  await git(f.source, "commit", "--quiet", "--all", "-m", "fix the test");
  fixed = true;
  assert.equal((await f.check()).exit, 0);
  assert.deepEqual(f.ran.slice(3), [["lint", null], ["unit", ["tests/unit/b.test.js"]]], "the lint reads every file: whole");
  assert.deepEqual(Object.keys(f.requests[1].answered), ["api"], "api's pass carried over");
  assert.match(f.requests[1].narrowed.unit.line, /: tests\/unit\/b\.test\.js\. Since then only failing test files changed, so the rest of the part's pass stands/u);
  const carried = await f.partPass("api");
  assert.deepEqual([carried.runId, carried.exit, carried.carried.from], ["chk_3", 0, "chk_3"]);
  assert.equal((await f.partPass("unit")).completes.after, "chk_2");
  assert.equal(await f.passed(), true, "the completed and the carried parts count");

  // The full test suite record reads the same: a whole run of an entry the person's check reports completes the suite.
  const policy = createCheckPolicy({
    project: {
      createSessionStore: async () => ({ readSessionSourceDescriptor: async () => f.session, readSession: async () => ({}) }),
      createRuntimeWithoutSource: async () => ({ stateRoot: f.stateRoot }),
      projectInspectionEnvironment: async () => ({})
    },
    stack: async () => ({ verification: FINAL_PARTS })
  });
  const lint = { check: null, files: [], argv: ["npm", "run", "lint"], cwd: f.source, treeRoot: f.source };
  const { key } = await policy.namedCheckRecord("session-1", lint);
  assert.equal(await readFullTestSuitePass(f.stateRoot), null);
  await policy.recordWholeRun("session-1", { ...lint, check: lint.argv, key, command: "npm run lint", exit: 0, runId: "chk_person" });
  assert.ok(await readFullTestSuitePass(f.stateRoot));

  await f.check();
  assert.deepEqual(Object.keys(f.requests[2].answered), ["lint", "unit", "api"], "Retry answers every part");
});

test("a fix that changed the app's code reruns every part of the final check whole", async (t) => {
  let fixed = false;
  const f = await finalChecks(t, (label) => (label === "unit" && !fixed ? { exit: 1, output: failsIn("tests/unit/b.test.js") } : null));
  await f.check();
  await appendFile(path.join(f.source, "tests/unit/b.test.js"), "// fixed\n");
  await appendFile(path.join(f.source, "app.js"), "// and the code\n");
  fixed = true;
  await f.check();
  assert.deepEqual(f.ran.slice(3), [["lint", null], ["unit", null], ["api", null]]);
  assert.deepEqual([Object.keys(f.requests[1].answered), f.requests[1].narrowed], [[], {}]);
});

test("a final check's part whose report doesn't say what failed (a crash) runs whole, beside a part that reruns only what failed", async (t) => {
  let failing = true;
  const f = await finalChecks(t, (label) => {
    if (!failing) return null;
    if (label === "unit") return { exit: 1, output: failsIn("tests/unit/b.test.js") };
    return label === "api" ? { exit: 1, output: "Segmentation fault (core dumped)\n" } : null;
  });
  await f.check();
  failing = false;
  await f.check();
  assert.deepEqual(Object.keys(f.requests[1].answered), ["lint"]);
  assert.deepEqual(Object.keys(f.requests[1].narrowed), ["unit"]);
  assert.deepEqual(f.ran.slice(3), [["unit", ["tests/unit/b.test.js"]], ["api", null]]);
  assert.equal(await f.passed(), true);
});

// Plan item 15 (16 Dec 2026): a sharded part (`## Test files`' `Shards of`) the host ran as shards, one of which failed
// with a report that names no files (a crash), reruns only that shard, never the whole suite.
test("a final check's sharded part whose failed shard named no files reruns only that shard, as it ran; its pass completes the part", async (t) => {
  let failing = true;
  const f = await finalChecks(t, (label, files, narrowing) => {
    if (label !== "api") return null;
    const ran = narrowing?.shards ? narrowing.shards.failed : [1, 2, 3];
    const exit = (k) => (failing && k === 2 ? 1 : 0);
    const shards = ran.map((k) => ({ k, n: 3, exit: exit(k), runId: `shard_${k}`, counts: null }));
    return { exit: shards.some((shard) => shard.exit !== 0) ? 1 : 0, output: failing ? "Segmentation fault (core dumped)\n" : "", shards };
  });
  assert.equal((await f.check()).exit, 1);

  failing = false;
  assert.equal((await f.check()).exit, 0);
  assert.deepEqual(Object.keys(f.requests[1].answered), ["lint", "unit"]);
  assert.deepEqual(f.requests[1].narrowed, {
    api: {
      files: [],
      shards: { n: 3, failed: [2] },
      line: "rerunning only shard 2 of 3, which failed in its last run (check chk_3). The rest of the part passed already, " +
        "so a pass of it completes it."
    }
  });
  assert.equal(await f.passed(), true, "the shard's pass completes the part's");
});

// Review, 23 Dec 2026: every failed final-check part kept its tree's contents (up to 256 KiB) until 2000 newer records
// pushed it out, though only a part's newest record is ever compared, so the records file every check reads and
// rewrites grew with each failure. Counted at two sizes: the contents kept stay those of each part's newest failure.
test("a final check's failed part keeps its tree's contents only on its newest record, however many failures came before", async (t) => {
  const f = await finalChecks(t, (label) => (label === "unit" ? { exit: 1, output: failsIn("tests/unit/b.test.js") } : null));
  const keptContents = async () => {
    const { records } = JSON.parse(await readFile(path.join(f.stateRoot, "checks", "check-runs.json"), "utf8"));
    const keeping = records.filter((record) => record.contents);
    return { count: keeping.length, bytes: keeping.reduce((sum, record) => sum + JSON.stringify(record.contents).length, 0), records: keeping };
  };
  // Each check on a tree the app's code changed in: every part runs whole, and the unit part fails again.
  const failAgain = async (times) => {
    for (let index = 0; index < times; index += 1) {
      await appendFile(path.join(f.source, "app.js"), `// change ${index}\n`);
      assert.equal((await f.check()).exit, 1);
    }
  };
  await failAgain(2);
  const small = await keptContents();
  await failAgain(6);
  const large = await keptContents();
  assert.deepEqual([small.count, large.count], [1, 1], "only the unit part's newest failure keeps its tree's contents");
  assert.ok(large.bytes <= small.bytes * 1.5, `kept contents grew from ${small.bytes} to ${large.bytes} bytes`);
  const newestUnit = (await f.records.readRecords()).find((record) => record.argv.join(" ") === "npm run test:unit");
  assert.equal(large.records[0].runId, newestUnit.runId, "the newest failure keeps what the next final check compares against");
});
