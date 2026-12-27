import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { passCommandText } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { proofTrees, provePass } from "../../packages/vibe64-terminals/src/server/passProof.js";
import { testLocation } from "../../packages/vibe64-terminals/src/server/testLocation.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// F44, 26 Dec 2026: a pass's fix proof judged its runs by their exit, so a runner that ran none of the finding's tests
// read as a red run that passed, or as a green one: case after case (F17, F18, F18b, specs sent to the Node runner, and
// F42: a vitest client file run by `node --test`, which ran none of its tests and exited 0 on the fix and its parent
// alike, "red run exited 0"). A proof's verdict now comes from the tests each run ran: red holds when a named test ran
// and failed, green when every named file ran tests that all passed, and a run that ran none of them, or whose results
// can't be read, refuses the proof.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "a@example.invalid",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "a@example.invalid"
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const NODE_SPEC = "tests/form.test.js";
const CLIENT_SPEC = "tests/client/form.vitest.js";
const BROWSER_SPEC = "tests/e2e/form.spec.ts";
// A JSKIT app's Stack: its node tests declared before its client tests, as racing's was (F42); its Vitest config includes
// the client tests (readStackChecks's `include`), so they are that part's own (F42b).
const CLIENT_STACK = {
  verification: [{ label: "node tests", argv: ["node", "--test"] },
    { label: "client tests", argv: ["npx", "vitest", "run"], include: ["tests/client/**/*.vitest.js"] }],
  testFiles: [], scripts: {}, browserSuites: []
};
const NODE_STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}, browserSuites: [] };
const BROWSER_SCRIPTS = { verify: "node --test", "test:e2e": "playwright test tests/e2e" };
const BROWSER_STACK = {
  verification: [{ label: "application", argv: ["npm", "run", "verify"] }, { label: "e2e", argv: ["npm", "run", "test:e2e"] }],
  testFiles: [], scripts: BROWSER_SCRIPTS,
  browserSuites: [{ id: "e2e", workdir: ".", argv: ["npm", "run", "test:e2e"], target: "test-app", scripts: BROWSER_SCRIPTS }]
};

/** A fix's proof as checkFix asks it, on the session's HEAD (the fix commit, unless the test names a later one). */
const prove = ({ session, commit, parent, files, head = commit, ...options }) =>
  provePass(session, files, { commit, parent, head }, options);

/** A session's source whose parent commit has a form that accepts a blank name, and a fix commit that refuses it. */
async function world(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  git(sourceRoot, "init", "-q");
  const commit = async (form, message) => {
    await writeFile(path.join(sourceRoot, "src", "form.js"), `export const form = { name: '${form}' };\n`);
    for (const file of files) {
      await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true });
      await writeFile(path.join(sourceRoot, file), "// a blank name is refused\n");
    }
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", message);
    return git(sourceRoot, "rev-parse", "HEAD");
  };
  const parent = await commit("optional", "Before the fix");
  const fix = await commit("required", "Refuse a blank name");
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, parent, fix };
}

/**
 * A host's check runner that runs each named file as the runner its command names does: a file of that runner's own
 * kind runs its one test, which passes where the form in its folder refuses a blank name; any other file runs nothing,
 * as `node --test` on a vitest file runs none of its tests and exits 0. `answer` changes an answer before it goes.
 */
function kindRunner({ answer = (given) => given, runsBrowserChecks, unloads = false } = {}) {
  const runs = [];
  const runner = {
    runs,
    async runNamedFiles({ runArgv, cwd, red, files, proof }) {
      const words = runArgv.filter((word) => !files.includes(word)).join(" ");
      const kind = words.includes("eslint") ? "eslint" : words.includes("vitest") ? "vitest" : words.includes("test:e2e") ? "playwright" : "node";
      // A linter takes any file and runs none of its tests.
      const owns = (file) => ({ eslint: /^$/u, vitest: /\.vitest\.js$/u, playwright: /\.spec\.ts$/u, node: /\.test\.js$/u })[kind].test(file);
      const passes = (await readFile(path.join(cwd, "src", "form.js"), "utf8")).includes("required");
      const ran = files.filter(owns);
      runs.push({ red, kind, files, proof, ran });
      // `unloads`: node given a vitest file fails to load it, as vitest 5's import throws under plain node.
      const unloaded = unloads && kind === "node" ? files.filter((file) => /\.vitest\.js$/u.test(file)) : [];
      const exit = (ran.length > 0 && !passes) || unloaded.length > 0 ? 1 : 0;
      return answer({ command: words, counts: null, exit, runId: `${red ? "red" : "green"}-${runs.length}`,
        output: testRunOutput({ files: ran, passes, runner: kind, unloaded }) }, { red, kind });
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
  if (runsBrowserChecks) runner.runsBrowserChecks = async () => true;
  return runner;
}

test("a fix whose vitest client file fails on its parent runs red under vitest, the part that owns it, never under node --test", async (t) => {
  const { session, parent, fix } = await world(t, [CLIENT_SPEC]);
  const runner = kindRunner();
  const proved = await prove({ session, commit: fix, parent, files: [CLIENT_SPEC], runner, stack: async () => CLIENT_STACK });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual(runner.runs.map(({ red, kind, ran }) => [red, kind, ran]), [[false, "vitest", [CLIENT_SPEC]], [true, "vitest", [CLIENT_SPEC]]],
    "its owner ran it, at the fix and on its parent; node --test, declared first, was never given it");
  assert.deepEqual([proved.green.exit, proved.red.exit, proved.verdicts.green.ok, proved.verdicts.red.ok], [0, 1, true, true]);
  // With no Vitest config that says so, no part owns it: node --test, the first part that takes it, runs none of its
  // tests, and that run proves nothing. It is never offered on to another part after it ran.
  const unowned = { ...CLIENT_STACK, verification: CLIENT_STACK.verification.map(({ include: _include, ...part }) => part) };
  const guessed = kindRunner();
  const refused = await prove({ session, commit: fix, parent, files: [CLIENT_SPEC], runner: guessed, stack: async () => unowned });
  assert.equal(refused.refusal?.code, "no_named_test_ran", JSON.stringify(refused));
  assert.deepEqual(guessed.runs.map(({ red, kind }) => [red, kind]), [[false, "node"]]);
});

// F42's root cause, 26 Dec 2026: eslint is in the runner table, and with `lint` declared before the tests a fix check's
// red and green linted the test files and ran none of their tests (red exited 0). A proof run is a test run, never a lint.
test("a Stack that declares its lint before its tests proves a fix with the tests' runner, never the linter", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  const stack = { ...NODE_STACK, verification: [{ label: "lint", argv: ["npx", "eslint"] }, ...NODE_STACK.verification] };
  const runner = kindRunner();
  const proved = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner, stack: async () => stack });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual(runner.runs.map(({ red, kind }) => [red, kind]), [[false, "node"], [true, "node"]], "eslint never ran them");
  assert.deepEqual([proved.red.exit, proved.verdicts.red.ok], [1, true]);
  // A Stack whose only part that takes them lints: refused, nothing run.
  const lintOnly = { ...NODE_STACK, verification: [{ label: "lint", argv: ["npx", "eslint"] }] };
  const linted = kindRunner();
  const refused = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: linted, stack: async () => lintOnly });
  assert.match(refused.refusal?.reason || "", /^no part of the Verification runs tests\/form\.test\.js as tests: lint only lints/u);
  assert.deepEqual(linted.runs, []);
});

// F44, 26 Dec 2026: with vitest 5, `node --test` given a vitest file fails to load it: node reports the file as one
// failing test. That failure is the file's own for red, and at the fix it fails green: never a pass.
test("a vitest file node --test fails to load never passes green at the fix: its load failure is the file's failed test", async (t) => {
  const { session, parent, fix } = await world(t, [CLIENT_SPEC]);
  const nodeOnly = { ...CLIENT_STACK, verification: [CLIENT_STACK.verification[0]] };
  const runner = kindRunner({ unloads: true });
  const proved = await prove({ session, commit: fix, parent, files: [CLIENT_SPEC], runner, stack: async () => nodeOnly });
  assert.equal(proved.red, undefined, JSON.stringify(proved));
  assert.deepEqual([proved.green.exit, proved.verdicts.green.ok], [1, false]);
  assert.deepEqual(runner.runs.map(({ red, kind }) => [red, kind]), [[false, "node"]]);
});

// A runner of the project's own (listed with its options): its results are read as the table runner its entry declares
// it prints (`results like`); undeclared, its runs are judged by their exit, as before F44, and the result says so by
// name (the lead's rollout decision, 27 Dec 2026: a release of the editor carries F44 before any Stack declares it).
test("a runner of the project's own is judged by its tests when it declares results like, else by its exit with a note", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  const own = (resultsLike) => ({ ...NODE_STACK, testFiles: [{ label: "unit", argv: ["node", "tooling/run-tests.mjs"], listWith: ["--list"],
    ...(resultsLike ? { resultsLike } : {}) }] });
  const declared = kindRunner();
  const proved = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: declared, stack: async () => own("jskit test") });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual([proved.verdicts.green.ok, proved.verdicts.red.ok], [true, true]);
  assert.equal(proved.verdicts.green.byExit, undefined, "read test by test");
  // Undeclared: no report to read, so each run's exit judges it, and the verdict names the part.
  const note = "unit declares no results like: judged by its exit code";
  const silent = kindRunner({ answer: ({ output: _output, ...given }) => given });
  const byExit = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: silent, stack: async () => own(null) });
  assert.equal(byExit.refusal, undefined, JSON.stringify(byExit.refusal));
  assert.deepEqual([byExit.green.exit, byExit.red.exit], [0, 1]);
  for (const side of ["green", "red"]) {
    assert.deepEqual([byExit.verdicts[side].ok, byExit.verdicts[side].proven, byExit.verdicts[side].byExit, byExit.verdicts[side].notes],
      [true, true, true, [note]], side);
  }
  // Its exit against the side asked is the verdict against it: a red run that exits 0 is no failing test.
  const passing = kindRunner({ answer: ({ output: _output, ...given }, { red }) => ({ ...given, exit: red ? 0 : given.exit }) });
  const notRed = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: passing, stack: async () => own(null) });
  assert.deepEqual([notRed.verdicts.red.ok, notRed.verdicts.red.proven, notRed.verdicts.red.notes], [false, true, [note]]);
  // The fix check's answer prints the note.
  const text = passCommandText("fix check", { n: 1, commit: fix, base: parent, state: "proven", red: { exit: 1, ref: "red-2" },
    green: { exit: 0, ref: "green-1" }, notes: [note] });
  assert.match(text, new RegExp(`\\nNote: ${note}\\.$`, "u"));
});

// The trees a proof runs on are chosen in one place (F55): the session's HEAD, green as it is and red with the fix
// reverted; then, when the fix doesn't revert there, still HEAD for green and the fix's parent with HEAD's tests for red
// (F67: green at the fix commit failed for want of the run's later fixes).
test("a proof's trees are proofTrees': green on HEAD, red on HEAD without the fix, then on its parent with HEAD's tests", () => {
  assert.deepEqual(proofTrees({ commit: "f1x", parent: "p4r", head: "h3ad" }).map(({ mode, green, red }) => [mode, green.commit, red]), [
    ["current-tree", "h3ad", { commit: "h3ad", revert: { commit: "f1x", parent: "p4r" }, where: "on HEAD with the fix reverted" }],
    ["fallback-parent-with-todays-tests", "h3ad", { base: "p4r", from: "h3ad", where: "on the fix's parent with HEAD's tests" }]
  ]);
});

test("a run that executes none of the named tests is refused, at the fix and on its parent, whatever it exited", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  // At the fix: the runner exits 0 having run none of them.
  const none = kindRunner({ answer: (given) => ({ ...given, exit: 0, output: testRunOutput({ files: [], passes: true }) }) });
  const atFix = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: none, stack: async () => NODE_STACK });
  assert.equal(atFix.refusal?.code, "no_named_test_ran", JSON.stringify(atFix));
  assert.match(atFix.refusal.reason, new RegExp(`^on HEAD, runner node --test ran none of ${NODE_SPEC}`, "u"));
  assert.deepEqual(none.runs.map((run) => run.red), [false], "no red run after a green run that proves nothing");
  // On the parent: green ran its test, red ran none and exited 0, as F42's red run did.
  const redNone = kindRunner({ answer: (given, { red }) => (red ? { ...given, exit: 0, output: testRunOutput({ files: [], passes: true }) } : given) });
  const onParent = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: redNone, stack: async () => NODE_STACK });
  assert.equal(onParent.refusal?.code, "no_named_test_ran", JSON.stringify(onParent));
  assert.match(onParent.refusal.reason, new RegExp(`^on HEAD with the fix reverted, runner node --test ran none of ${NODE_SPEC}`, "u"));
  assert.equal(onParent.red, undefined, "no red run answers the proof");
  // And on the parent with a failing exit: no test failed, so it proves nothing either.
  const redCrash = kindRunner({ answer: (given, { red }) => (red ? { ...given, exit: 1, output: testRunOutput({ files: [], passes: false }) } : given) });
  const crashed = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: redCrash, stack: async () => NODE_STACK });
  assert.equal(crashed.refusal?.code, "no_named_test_ran", JSON.stringify(crashed));
});

test("a run whose results can't be read refuses the proof: an exit alone proves nothing", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  const silent = kindRunner({ answer: ({ output: _output, ...given }) => given });
  const proved = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: silent, stack: async () => NODE_STACK });
  assert.equal(proved.refusal?.code, "results_unreadable", JSON.stringify(proved));
  assert.match(proved.refusal.reason, /^on HEAD, /u);
});

test("a node test fails on the parent and passes at the fix, each run judged by its tests, and both runs are a proof's", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  const runner = kindRunner();
  const proved = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner, stack: async () => NODE_STACK });
  assert.deepEqual([proved.green.exit, proved.red.exit, proved.verdicts.green.ok, proved.verdicts.red.ok], [0, 1, true, true]);
  assert.deepEqual(runner.runs.map(({ red, kind, proof }) => [red, kind, proof]), [[false, "node", true], [true, "node", true]]);
  // A red run whose tests all pass is the verdict against the fix, which the caller gives Genesis to judge.
  const passing = kindRunner({ answer: (given, { red }) => (red ? { ...given, exit: 0, output: testRunOutput({ files: [NODE_SPEC], passes: true }) } : given) });
  const notRed = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: passing, stack: async () => NODE_STACK });
  assert.deepEqual([notRed.red.exit, notRed.verdicts.red.ok, notRed.verdicts.red.proven], [0, false, true]);
});

test("a browser suite's spec runs through its suite's check where the host runs browser checks, red failing and green passing; one that runs none is refused", async (t) => {
  const { session, parent, fix } = await world(t, [BROWSER_SPEC]);
  const runner = kindRunner({ runsBrowserChecks: true });
  const proved = await prove({ session, commit: fix, parent, files: [BROWSER_SPEC], runner, stack: async () => BROWSER_STACK });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual(runner.runs.map(({ red, kind }) => [red, kind]), [[false, "playwright"], [true, "playwright"]]);
  assert.deepEqual([proved.verdicts.green.ok, proved.verdicts.red.ok], [true, true]);
  const none = kindRunner({ runsBrowserChecks: true,
    answer: (given, { red }) => (red ? { ...given, exit: 0, output: testRunOutput({ files: [], passes: true, runner: "playwright" }) } : given) });
  const refused = await prove({ session, commit: fix, parent, files: [BROWSER_SPEC], runner: none, stack: async () => BROWSER_STACK });
  assert.equal(refused.refusal?.code, "no_named_test_ran", JSON.stringify(refused));
});

// F42b, 26 Dec 2026: a fix whose tests are a browser spec, a vitest file and a node test runs each with its own runner:
// three groups, never all with the first part that takes files.
test("a fix's spec, vitest file and node test each run with their own runner: three groups, red and green", async (t) => {
  const { session, parent, fix } = await world(t, [BROWSER_SPEC, CLIENT_SPEC, NODE_SPEC]);
  const stack = { ...BROWSER_STACK, verification: [BROWSER_STACK.verification[0], CLIENT_STACK.verification[1], BROWSER_STACK.verification[1]] };
  const runner = kindRunner({ runsBrowserChecks: true });
  const files = [BROWSER_SPEC, CLIENT_SPEC, NODE_SPEC];
  const proved = await prove({ session, commit: fix, parent, files, runner, stack: async () => stack });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  const groups = (red) => runner.runs.filter((run) => run.red === red && run.ran.length > 0).map(({ kind, ran }) => [kind, ran]);
  const three = [["node", [NODE_SPEC]], ["vitest", [CLIENT_SPEC]], ["playwright", [BROWSER_SPEC]]];
  assert.deepEqual([groups(false), groups(true)], [three, three]);
  assert.deepEqual([proved.verdicts.green.ok, proved.verdicts.red.ok], [true, true]);
});

test("a proof with no session source, or on a host with no check runner, runs nothing and says why", async (t) => {
  const { session, parent, fix } = await world(t, [NODE_SPEC]);
  const runner = kindRunner();
  const sourceless = await prove({ session: { sessionId: "session-1", metadata: {} }, commit: fix, parent, files: [NODE_SPEC], runner, stack: async () => NODE_STACK });
  assert.equal(sourceless.refusal.reason, "The session has no source to run the tests in.");
  const hostless = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner: null, stack: async () => NODE_STACK });
  assert.match(hostless.refusal.reason, /^This host runs no checks for Vibe64/u);
  const unreadable = await prove({ session, commit: fix, parent, files: [NODE_SPEC], runner, stack: async () => {
    throw new Error("genesis/stack.md: ## Test files line 2 is malformed");
  } });
  assert.equal(unreadable.refusal.reason, "The fix's Stack checks can't be read: genesis/stack.md: ## Test files line 2 is malformed");
  assert.deepEqual(runner.runs, []);
});

// F67, 27 Dec 2026: a Quality pass's fix changed a Playwright spec, its helper tests/e2e/chunks.js and source; a later
// commit changed the same source lines, so the fix fell back, and on the parent only the named spec was laid: the spec
// imports holdScriptHolding from the parent's chunks.js, which lacks it, Playwright's --list exited 1 and the check was
// refused "ran nothing". Every test file the fix changed (its helpers under the test folders too) is laid on the parent
// as HEAD has it, and kept as HEAD has it when the fix is reverted on HEAD; green runs on HEAD either way.
const HELPER = "tests/e2e/chunks.js";

/**
 * A session's source whose fix commit changes BROWSER_SPEC, its helper HELPER and src/form.js; with `later`, a later
 * commit changes the same line of src/form.js, so the fix no longer reverts on HEAD.
 */
async function helperWorld(t, { later = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-proof-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  await mkdir(path.join(sourceRoot, "tests", "e2e"), { recursive: true });
  git(sourceRoot, "init", "-q");
  const write = (file, text) => writeFile(path.join(sourceRoot, file), text);
  const commit = (message) => {
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", message);
    return git(sourceRoot, "rev-parse", "HEAD");
  };
  await write("src/form.js", "export const form = { name: 'optional' };\n");
  await write(HELPER, "export const chunk = 1;\n");
  await write(BROWSER_SPEC, "import { chunk } from './chunks.js';\n");
  const parent = commit("Before the fix");
  await write("src/form.js", "export const form = { name: 'required' };\n");
  await write(HELPER, "export const chunk = 1;\nexport const holdScriptHolding = () => {};\n");
  await write(BROWSER_SPEC, "import { holdScriptHolding } from './chunks.js';\n");
  const fix = commit("Refuse a blank name");
  let head = fix;
  if (later) {
    await write("src/form.js", "export const form = { name: 'required', label: 'Name' };\n");
    head = commit("Label the name");
  }
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, parent, fix, head };
}

/**
 * A host's check runner for Playwright specs as Playwright and the host's listing take them: the listing loads each
 * spec, and an import its folder can't answer exits 1, which the host refuses (nothing ran); else the spec runs,
 * passing where src/form.js refuses a blank name.
 */
function playwrightRunner() {
  const runs = [];
  return {
    runs,
    runsBrowserChecks: async () => true,
    async runNamedFiles({ cwd, red, files }) {
      const read = (file) => readFile(path.join(cwd, file), "utf8").catch(() => "");
      const form = await read("src/form.js");
      for (const file of files) {
        for (const [, name, from] of (await read(file)).matchAll(/^import \{ (\w+) \} from '([^']+)';$/gmu)) {
          if ((await read(path.posix.join(path.posix.dirname(file), from))).includes(`export const ${name} `)) continue;
          runs.push({ red, files, form, listed: false });
          return { refusal: { reason: "e2e's runner did not list its files (npm run test:e2e -- --list exited 1), so the named files "
            + "can't be checked against it", fix: "Run the part whole" } };
        }
      }
      const passes = form.includes("required");
      runs.push({ red, files, form, listed: true });
      return { command: `npm run test:e2e -- ${files.join(" ")}`, counts: null, exit: passes ? 0 : 1,
        runId: `${red ? "red" : "green"}-${runs.length}`, output: testRunOutput({ files, passes, runner: "playwright" }) };
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
}

test("a fix that changed a spec, its helper and source, when it no longer reverts on HEAD, runs green on HEAD and red on its parent with both test files as HEAD has them", async (t) => {
  const { session, parent, fix, head } = await helperWorld(t, { later: true });
  const runner = playwrightRunner();
  const proved = await prove({ session, commit: fix, parent, head, files: [BROWSER_SPEC], runner, stack: async () => BROWSER_STACK });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, "fallback-parent-with-todays-tests");
  assert.deepEqual(runner.runs.map(({ red, listed, form }) => [red, listed, form.includes("label")]), [[false, true, true], [true, true, false]],
    "green on HEAD; the parent's listing loaded the spec with its helper");
  assert.deepEqual([proved.green.exit, proved.red.exit, proved.verdicts.green.ok, proved.verdicts.red.ok], [0, 1, true, true]);
});

test("a fix reverted on HEAD keeps its helper as HEAD has it, beside its spec: red runs and fails", async (t) => {
  const { session, parent, fix, head } = await helperWorld(t);
  const runner = playwrightRunner();
  const proved = await prove({ session, commit: fix, parent, head, files: [BROWSER_SPEC], runner, stack: async () => BROWSER_STACK });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, "current-tree");
  assert.deepEqual(runner.runs.map(({ red, listed }) => [red, listed]), [[false, true], [true, true]]);
  assert.deepEqual([proved.red.exit, proved.verdicts.red.ok], [1, true]);
});

test("a fix's test files are those under the Stack's test folders or the named tests' own, never a source file", () => {
  const browser = testLocation(BROWSER_STACK, [BROWSER_SPEC]);
  assert.deepEqual([HELPER, "tests/e2e/fixtures/user.json", "src/form.js", "playwright.config.ts"].map(browser), [true, true, false, false]);
  // A Playwright part whose folder is the source's root owns no folder whole.
  const rooted = { ...NODE_STACK, verification: [{ label: "e2e", argv: ["npx", "playwright", "test"], testDir: "." }] };
  assert.equal(testLocation(rooted, [])("src/form.js"), false);
  // A runner with no folder of its own: the named test's conventional test folder, and nothing for a test beside source.
  assert.deepEqual(["tests/helpers/db.js", "src/form.js"].map(testLocation(NODE_STACK, ["tests/server/form.test.js"])), [true, false]);
  assert.deepEqual(["src/form.js", "src/helper.js"].map(testLocation(NODE_STACK, ["src/form.test.js"])), [false, false]);
  // A Vitest part's include names its test files, never the folder they share with source.
  assert.deepEqual(["tests/client/form.vitest.js", "tests/client/setup.js"].map(testLocation(CLIENT_STACK, [])), [true, false]);
});
