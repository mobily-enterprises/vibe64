import assert from "node:assert/strict";
import { after, test } from "node:test";

import { namedFilesPlan } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";
import { RUNNER_TEST_MS, bin, fixtureProject, proofRun, runArgv, shown } from "./testFileResultsConformanceHelpers.js";

// node --test and jskit test, run for real on a tiny project before and after a fix of `tests/fix.test.js`: red ok
// before it, green ok after it, and a refusal for a named file they run no test of (a module holding none, an empty
// file). And a Stack whose lint part comes before its tests (F42, 26 Dec 2026: a fix check linted the test file and
// answered "red run exited 0"): the lint's run is no proof, however it ends; the red comes from the test runner.

const FIX_TEST = (expected) => [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'import { total } from "../src/total.js";',
  `test("total adds the parts", () => { assert.equal(total([1, 2]), ${expected}); });`,
  'test.skip("a test that is skipped", () => {});',
  ""
].join("\n");
const COMMON = {
  "tests/fix.test.js": FIX_TEST(3),
  "tests/other.test.js": 'import test from "node:test";\ntest("other passes", () => {});\n',
  "tests/helper.js": "export const helper = 1;\n",
  "tests/empty.test.js": "",
  "eslint.config.mjs": 'export default [{ files: ["**/*.js"] }];\n'
};
// Before the fix total() subtracts: the fix's test fails there.
const before = fixtureProject("results-node-before", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a - b;\n" });
const fixed = fixtureProject("results-node-after", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a + b;\n" });
after(() => {
  before.remove();
  fixed.remove();
});

const RUNNERS = [
  { name: "node --test", argv: ["node", "--test"] },
  { name: "jskit test", argv: [bin("jskit"), "test"] }
];

for (const { name, argv } of RUNNERS) {
  test(`${name}: red ok before the fix, green ok after it`, { timeout: RUNNER_TEST_MS }, async () => {
    const files = ["tests/fix.test.js"];
    const [red, green] = await Promise.all([
      proofRun({ argv, files, root: before.root, want: "red" }),
      // Green over two files: each ran a test, every one passed.
      proofRun({ argv, files: ["tests/fix.test.js", "tests/other.test.js"], root: fixed.root, want: "green" })
    ]);
    assert.deepEqual(red.verdict, { ok: true }, shown(red));
    assert.deepEqual(red.results.tests.map(({ file, outcome }) => `${file} ${outcome}`).sort(),
      ["tests/fix.test.js failed", "tests/fix.test.js skipped"], shown(red));
    assert.deepEqual(green.verdict, { ok: true }, shown(green));
    assert.deepEqual(green.results.tests.map(({ file, outcome }) => `${file} ${outcome}`).sort(),
      ["tests/fix.test.js passed", "tests/fix.test.js skipped", "tests/other.test.js passed"], shown(green));
  });

  test(`${name}: a named file it runs no test of is refused, red or green`, { timeout: RUNNER_TEST_MS }, async () => {
    const cases = ["tests/helper.js", "tests/empty.test.js"].flatMap((file) => ["red", "green"].map((want) => ({ file, want })));
    const runs = await Promise.all(cases.map(({ file, want }) => proofRun({ argv, files: [file], root: fixed.root, want })));
    for (const run of runs) {
      assert.equal(run.verdict.ok, false, shown(run));
      assert.ok(["no_named_test_ran", "results_unreadable"].includes(run.verdict.refusal?.code), shown(run));
    }
  });
}

test("node --test: a file holding no node:test test passes as a test named by its path, and is no test of its own", { timeout: RUNNER_TEST_MS }, async () => {
  const run = await proofRun({ argv: ["node", "--test"], files: ["tests/helper.js"], root: fixed.root, want: "red" });
  // The exit code alone says it passed: the verdict says it ran nothing.
  assert.equal(run.ran.exit, 0, shown(run));
  assert.deepEqual(run.verdict.refusal, { code: "no_named_test_ran", reason: "runner node --test ran none of tests/helper.js" });
});

test("a lint part before the tests: its run of the named file is no proof; the test runner's run is", { timeout: RUNNER_TEST_MS }, async () => {
  const files = ["tests/fix.test.js"];
  const lint = await proofRun({ argv: [bin("eslint")], files, root: before.root, want: "red" });
  assert.equal(lint.plan.results.proof, false);
  // It lints the file and passes, as the red run F42 saw "exited 0".
  assert.equal(lint.ran.exit, 0, shown(lint));
  assert.equal(lint.verdict.refusal?.code, "not_a_test_runner", shown(lint));
  const tests = await proofRun({ argv: ["node", "--test"], files, root: before.root, want: "red" });
  assert.deepEqual(tests.verdict, { ok: true }, shown(tests));
});

test("the plan keeps the runner's command as it was; its results command adds the reports, which change no exit", { timeout: RUNNER_TEST_MS }, async () => {
  const plan = namedFilesPlan({ argv: ["node", "--test"], files: ["tests/fix.test.js"] });
  assert.deepEqual(plan.runArgv, ["node", "--test", "tests/fix.test.js"]);
  assert.deepEqual(plan.resultsArgv, ["node", "--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=junit", "--test-reporter-destination=stderr", "tests/fix.test.js"]);
  const [plain, reported] = await Promise.all([runArgv(plan.runArgv, before.root), runArgv(plan.resultsArgv, before.root)]);
  assert.equal(plain.exit, 1);
  assert.equal(reported.exit, 1);
  // Its spec report is the plain run's, the JUnit report beside it.
  assert.match(reported.output, /✖ total adds the parts/u);
  assert.match(reported.output, /<testcase name="total adds the parts"/u);
});
