import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COVERAGE_ON_HEAD, FIX_HARNESS, FIX_ON_CURRENT_TREE, proveCoverage, proveHarness, provePass } from
  "../../packages/vibe64-terminals/src/server/passProof.js";

// F91, 27 Dec 2026: a project whose Stack declares its browser specs only as a Browser suite (its Verification runs no
// Playwright) had every fix of a spec refused, "a test of the browser suite `e2e` (test target `test-app`), which an item
// check can't run", though its host ran browser checks on test machines. A host whose runner runs a suite's named files
// (`runSuiteFiles`) now proves them through the suite's own command, on the tree under test, each side read test by test
// from the suite's Playwright list report, as JSKIT's browser tests print it.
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
// The suite runs in its Workdir, `web`, whose package.json script runs Playwright with its config's testDir.
const WORKDIR = "web";
const SPEC = "web/tests/e2e/form.spec.ts";
const HELPER = "web/tests/e2e/support.js";
const FORM = "web/src/form.js";
const SCRIPTS = { "test:e2e": "playwright test" };
const STACK = {
  verification: [{ label: "application", argv: ["node", "--test"] }], testFiles: [], scripts: {},
  browserSuites: [{ id: "e2e", workdir: WORKDIR, argv: ["npm", "run", "test:e2e"], target: "test-app", scripts: SCRIPTS, testDir: "tests/e2e" }]
};
const stack = async () => STACK;
const SPEC_TEXT = 'test("a blank name is refused", async () => {});\ntest("a name is kept", async () => {});\n';
// What a web server prints before the suite's report: its build and request logs (the whole output is read, F84).
const SERVER_LOG = "[WebServer] {\"level\":30,\"msg\":\"request completed\",\"res\":{\"statusCode\":200}}\n".repeat(6000);

/**
 * JSKIT's browser tests' run of the spec's tests as Playwright's list reporter prints it, each passing where the form in
 * the folder refuses a blank name: its `[test-time]` lines, its counts, a failure's block. `brokenServer`: the run
 * ended before any test, its web server failing, with no counts.
 */
function suiteOutput({ names, passes, brokenServer = false }) {
  if (brokenServer) return `${SERVER_LOG}Error: Process from config.webServer exited early.\n`;
  const lines = names.map((name, index) => `  ${passes ? "✓" : "✘"}  ${index + 1} tests/e2e/form.spec.ts:${index + 1}:1 › ${name} (11.7s)`);
  const failures = passes ? "" : `${names.map((name, index) => `  ${index + 1}) tests/e2e/form.spec.ts:${index + 1}:1 › ${name} \n\n`
    + "    Error: expect(locator).toBeVisible() failed\n").join("\n")}\n  ${names.length} failed\n`
    + `${names.map((name, index) => `    tests/e2e/form.spec.ts:${index + 1}:1 › ${name} \n`).join("")}`;
  const counts = passes ? `  ${names.length} passed (33.9s)\n` : "";
  return `${SERVER_LOG}\n> web@0.1.0 test:e2e\n> playwright test --reporter=list tests/e2e/form.spec.ts\n\n\n`
    + `Running ${names.length} tests using 1 worker\n\n${lines.join("\n")}\n\n[test-time] Slowest ${names.length} of ${names.length} tests:\n`
    + `${names.map((name, index) => `[test-time]   11.7 s  tests/e2e/form.spec.ts:${index + 1} ${name}\n`).join("")}${failures}${counts}`;
}

/**
 * A host that runs browser checks and a suite's named files: each run reads the form and the spec's tests in the suite's
 * Workdir of the folder it is given, and answers the suite's whole output. Its Node runner fails the test if ever asked.
 * `answer` changes an answer before it goes.
 */
function suiteRunner({ answer = (given) => given } = {}) {
  const runs = [];
  return {
    runs,
    runsBrowserChecks: async () => true,
    async runNamedFiles(request) {
      assert.fail(`the Verification's Node runner was asked with ${request.files.join(", ")}`);
    },
    async runSuiteFiles(request) {
      const folder = path.join(request.cwd, request.workdir);
      const passes = (await readFile(path.join(folder, "src", "form.js"), "utf8")).includes("required");
      const text = await readFile(path.join(folder, request.files[0]), "utf8");
      const names = [...text.matchAll(/^test\("(.+?)"/gmu)].map((match) => match[1]);
      runs.push({ ...request, passes, helper: await readFile(path.join(folder, "tests", "e2e", "support.js"), "utf8").catch(() => "") });
      const given = { command: `vibe64-helper check -- vibe64-helper playwright suite e2e -- ${request.files.join(" ")}`, counts: null,
        exit: passes ? 0 : 1, runId: `${request.red ? "red" : "green"}-${runs.length}`, output: suiteOutput({ names, passes }) };
      return answer(given, { red: request.red, names, passes });
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
}

/** A session's source whose commits are `steps` (each its files' text), as the session's HEAD holds the last. */
async function world(t, steps) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-proof-suite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  git(sourceRoot, "init", "-q");
  const commits = [];
  for (const files of steps) {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true });
      await writeFile(path.join(sourceRoot, file), text);
    }
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", `step ${commits.length + 1}`);
    commits.push(git(sourceRoot, "rev-parse", "HEAD"));
  }
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, commits };
}

const form = (name) => `export const form = { name: '${name}' };\n`;
const BEHAVIOUR = [{ [FORM]: form("optional"), [SPEC]: SPEC_TEXT, [HELPER]: "// helpers\n" }, { [FORM]: form("required") }];

test("a behaviour fix of a suite's spec is proven through the suite's own command, green on HEAD and red with the fix reverted", async (t) => {
  const { session, commits: [parent, commit] } = await world(t, BEHAVIOUR);
  const runner = suiteRunner();
  const proved = await provePass(session, [SPEC], { commit, parent, head: commit }, { runner, stack });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, FIX_ON_CURRENT_TREE);
  assert.deepEqual(runner.runs.map(({ suite, workdir, files, red, proof, passes, resultsArgv }) => [suite, workdir, files, red, proof, passes, resultsArgv]),
    [false, true].map((red) => ["e2e", WORKDIR, ["tests/e2e/form.spec.ts"], red, true, !red,
      ["npm", "run", "test:e2e", "--", "--reporter=list", "tests/e2e/form.spec.ts"]]),
  "each side a proof run of the suite, its file from the suite's Workdir");
  assert.deepEqual([proved.green.ranWith, proved.green.exit, proved.red.exit], ["suite e2e: playwright test", 0, 1]);
  assert.deepEqual([proved.verdicts.green.ok, proved.verdicts.red.ok], [true, true]);
  assert.ok(Buffer.byteLength(proved.green.output) > 256 * 1024, "the report after the web server's log is read whole");
});

test("a suite's run that ran no test, its web server failing, proves nothing: the proof is refused, never red", async (t) => {
  const { session, commits: [parent, commit] } = await world(t, BEHAVIOUR);
  const runner = suiteRunner({
    answer: (given, { red }) => (red ? { ...given, output: suiteOutput({ names: [], passes: false, brokenServer: true }) } : given)
  });
  const proved = await provePass(session, [SPEC], { commit, parent, head: commit }, { runner, stack });
  assert.equal(proved.refusal?.code, "results_unreadable", JSON.stringify(proved));
  assert.match(proved.refusal.reason, /^on HEAD with the fix reverted, can't tell which tests of web\/tests\/e2e\/form\.spec\.ts ran/u);
  // Its tests cut short (`did not run`) prove nothing either.
  const cut = suiteRunner({ answer: (given, { red }) => (red ? { ...given, output: `${given.output}  1 did not run\n` } : given) });
  const refused = await provePass(session, [SPEC], { commit, parent, head: commit }, { runner: cut, stack });
  assert.equal(refused.refusal?.code, "results_unreadable", JSON.stringify(refused));
  assert.match(refused.refusal.reason, /some tests did not run/u);
});

test("a suite's spec that can't load without the fix fails its red listing, and that failure is its failed test (F67)", async (t) => {
  const steps = [
    { [FORM]: "export const other = 1;\n", [SPEC]: SPEC_TEXT, [HELPER]: "// helpers\n" },
    { [FORM]: `export const other = 1;\nexport const holdScriptHolding = () => true;\n${form("required")}`,
      [SPEC]: `import { holdScriptHolding } from "../../src/form.js";\n${SPEC_TEXT}` }
  ];
  const { session, commits: [parent, commit] } = await world(t, steps);
  const missing = "\nSyntaxError: The requested module '../../src/form.js' does not provide an export named 'holdScriptHolding'\n\n"
    + "Error: No tests found.\nListing tests:\nTotal: 0 tests in 0 files\n";
  const runner = suiteRunner({
    answer: (given, { red }) => (red ? { refusal: { reason: "nothing was run: the suite's runner did not list its files", fix: "",
      listing: { exit: 1, output: missing, runId: "listing-1" } } } : given)
  });
  const proved = await provePass(session, [SPEC], { commit, parent, head: commit }, { runner, stack });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.verdicts.red.ok, true);
  assert.deepEqual(proved.red.loadFailed.map(({ file }) => file), [SPEC], "named from the source's root, as the finding names it");
});

test("a coverage fix of a suite's spec runs green on HEAD and red with its break, read test by test for Genesis", async (t) => {
  const { session, commits: [head] } = await world(t, [{ [FORM]: form("required"), [SPEC]: SPEC_TEXT, [HELPER]: "// helpers\n" }]);
  const text = `diff --git a/${FORM} b/${FORM}\n--- a/${FORM}\n+++ b/${FORM}\n@@ -1 +1 @@\n-${form("required")}+${form("optional")}`;
  const broken = { text, sha256: createHash("sha256").update(text).digest("hex") };
  const runner = suiteRunner();
  const proved = await proveCoverage(session, [SPEC], { head, broken }, { runner, stack });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, COVERAGE_ON_HEAD);
  assert.deepEqual(runner.runs.map(({ red, proof, passes }) => [red, proof, passes]), [[false, true, true], [true, true, false]]);
  const names = [`${SPEC} > a blank name is refused`, `${SPEC} > a name is kept`];
  assert.deepEqual([proved.results.green.tests, proved.results.green.passed], [names, 2]);
  assert.deepEqual([proved.results.red.failing, proved.results.red.failed], [names, 2]);
});

test("a harness fix of a suite's helper is proven on its parent and on HEAD through the suite, the same tests both times", async (t) => {
  const steps = [
    { [FORM]: form("required"), [SPEC]: SPEC_TEXT, [HELPER]: "// a server per test\n" },
    { [HELPER]: "// one server per file\n" }
  ];
  const { session, commits: [parent, commit] } = await world(t, steps);
  const runner = suiteRunner();
  let at = 0;
  const proved = await proveHarness(session, [SPEC], { commit, parent, head: commit }, { runner, stack, now: () => (at += 1000) });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, FIX_HARNESS);
  assert.deepEqual(runner.runs.map(({ red, proof, helper }) => [red, proof, helper]),
    [[false, true, "// a server per test\n"], [false, true, "// one server per file\n"]], "the parent with its helper, then HEAD with its");
  const names = [`${SPEC} > a blank name is refused`, `${SPEC} > a name is kept`];
  assert.deepEqual([proved.results.before.runner, proved.results.before.tests, proved.results.after.tests], ["playwright test", names, names]);
});
