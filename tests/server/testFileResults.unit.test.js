import assert from "node:assert/strict";
import test from "node:test";

import { namedFilesPlan } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";
import { RESULTS_READERS, fixVerdict, readTestResults, resultsReader } from "../../packages/vibe64-genesis/src/server/testFileResults.js";
import { RUNNER_OUTPUTS } from "./testFileResultsOutputs.js";

// The results readers on runners' real reports (captured from real runs, testFileResultsOutputs.js), and the fix
// verdict a fix check takes from them: what ran, never the exit code alone.

const passed = (file, name) => ({ file, name, outcome: "passed" });
const failed = (file, name) => ({ file, name, outcome: "failed" });
const skipped = (file, name) => ({ file, name, outcome: "skipped" });
const known = (tests) => ({ known: true, tests });

test("fixVerdict: red is a named test that ran and failed; green, every named file ran tests that all passed", () => {
  const files = ["tests/a.test.js", "tests/b.test.js"];
  const runner = "node --test";
  const verdict = (want, tests) => fixVerdict({ want, files, results: known(tests), runner });
  assert.deepEqual(verdict("red", [failed("tests/a.test.js", "x"), passed("tests/b.test.js", "y")]), { ok: true });
  assert.equal(verdict("red", [passed("tests/a.test.js", "x"), skipped("tests/b.test.js", "y")]).ok, false);
  assert.equal(verdict("red", [passed("tests/a.test.js", "x")]).refusal, undefined);
  assert.deepEqual(verdict("green", [passed("tests/a.test.js", "x"), passed("tests/b.test.js", "y"), skipped("tests/b.test.js", "z")]), { ok: true });
  const failing = verdict("green", [passed("tests/a.test.js", "x"), failed("tests/b.test.js", "y")]);
  assert.equal(failing.ok, false);
  assert.equal(failing.refusal, undefined);
  assert.match(failing.reason, /1 of 2 tests failed: tests\/b\.test\.js > y/u);
  // A named file that ran no test leaves green unproven, by name.
  assert.deepEqual(verdict("green", [passed("tests/a.test.js", "x"), skipped("tests/b.test.js", "y")]),
    { ok: false, refusal: { code: "no_named_test_ran", reason: "runner node --test ran none of tests/b.test.js" } });
});

test("fixVerdict: no named test ran is a refusal, never red or green; so are an unread report and a linter's run", () => {
  const files = ["tests/client/iconAliases.vitest.js"];
  const none = { ok: false, refusal: { code: "no_named_test_ran", reason: "runner vitest ran none of tests/client/iconAliases.vitest.js" } };
  for (const want of ["red", "green"]) {
    assert.deepEqual(fixVerdict({ want, files, results: known([]), runner: "vitest" }), none);
    // Tests of other files, or only skipped ones, are none of the named files'.
    assert.deepEqual(fixVerdict({ want, files, results: known([failed("tests/client/other.vitest.js", "x")]), runner: "vitest" }), none);
    assert.deepEqual(fixVerdict({ want, files, results: known([skipped(files[0], "x")]), runner: "vitest" }), none);
    assert.deepEqual(fixVerdict({ want, files, results: { known: false, reason: "no report", tests: [] }, runner: "vitest" }), {
      ok: false,
      refusal: { code: "results_unreadable", reason: "can't tell which tests of tests/client/iconAliases.vitest.js ran: no report" }
    });
    // F42: the lint part linted the test file and passed: no proof, whatever the results say.
    const linted = fixVerdict({ want, files, results: known([failed(files[0], "x")]), runner: "eslint" });
    assert.equal(linted.ok, false);
    assert.equal(linted.refusal.code, "not_a_test_runner");
  }
});

test("readTestResults: a linter or a runner with no reader can't say which tests ran", () => {
  assert.equal(RESULTS_READERS.eslint.proof, false);
  for (const runner of ["eslint", "pytest", "the project's own runner", ""]) {
    const results = readTestResults({ runner, output: "ok 1 - something\n", files: ["tests/a.test.js"], cwd: "/work" });
    assert.equal(results.known, false, runner);
    assert.deepEqual(results.tests, []);
    assert.ok(results.reason);
  }
});

test("each runner of the table that proves fixes has one reader; the plan carries it and its options", () => {
  assert.deepEqual(Object.keys(RESULTS_READERS).sort(), ["eslint", "jskit test", "node --test", "playwright test", "vitest"]);
  const vitest = namedFilesPlan({ argv: ["npm", "run", "test:client"], files: ["tests/client/a.vitest.js"], scripts: { "test:client": "vitest run" } });
  assert.deepEqual(vitest.runArgv, ["npm", "run", "test:client", "--", "tests/client/a.vitest.js"]);
  assert.deepEqual(vitest.resultsArgv, ["npm", "run", "test:client", "--", "--reporter=verbose", "tests/client/a.vitest.js"]);
  assert.equal(vitest.results.runner, "vitest");
  const playwright = namedFilesPlan({ argv: ["npx", "playwright", "test"], files: ["tests/e2e/a.spec.ts"] });
  assert.deepEqual(playwright.resultsArgv, ["npx", "playwright", "test", "--reporter=list", "tests/e2e/a.spec.ts"]);
  const lint = namedFilesPlan({ argv: ["npm", "run", "lint"], files: ["tests/a.test.js"], scripts: { lint: "eslint" } });
  assert.deepEqual(lint.results, { runner: "eslint", known: true, proof: false, args: [], report: RESULTS_READERS.eslint.report });
  const own = namedFilesPlan({ argv: ["npm", "run", "test:full"], files: ["tests/a.test.js"], listWith: ["--list"] });
  assert.equal(own.results.known, false);
  assert.deepEqual(own.resultsArgv, own.runArgv);
});

for (const capture of RUNNER_OUTPUTS) {
  test(`readTestResults reads ${capture.label}`, () => {
    const results = readTestResults({ runner: capture.runner, output: capture.output, files: capture.files, cwd: capture.cwd });
    assert.deepEqual(results, capture.expected);
  });
}

// 27 Dec 2026: public Vibe64's part runs server files with jskit test and client files with vitest in one run, so its
// output holds both reports. Read as `jskit test + vitest`, each reader reads its own report and ignores the other's.
test("several runners' reports in one output: each reader reads only its own, and their tests are one run's", () => {
  const capture = (label) => RUNNER_OUTPUTS.find((entry) => entry.label === label);
  const node = capture("jskit test's spec and JUnit reports of one file");
  const client = capture("vitest's verbose report of two files");
  const output = `${node.output}${client.output}`;
  const files = [...node.files, ...client.files];
  const read = (runner) => readTestResults({ runner, output, files, cwd: node.cwd });
  assert.deepEqual(read("jskit test"), node.expected, "jskit test's reader ignores vitest's report");
  assert.deepEqual(read("vitest"), client.expected, "vitest's reader ignores node's reports");
  assert.deepEqual(read("jskit test + vitest"), known([...node.expected.tests, ...client.expected.tests]));
  assert.deepEqual(resultsReader("jskit test + vitest").args, [...RESULTS_READERS["jskit test"].args, ...RESULTS_READERS.vitest.args]);
  // A run of only one runner's files: the other's report is absent, and the run is read from the one there.
  assert.deepEqual(readTestResults({ runner: "jskit test + vitest", output: client.output, files: client.files, cwd: node.cwd }), client.expected);
  assert.equal(readTestResults({ runner: "jskit test + vitest", output: "", files: client.files }).known, false);
  for (const name of ["jskit test + eslint", "vitest + vitest", "pytest + vitest", "vitest +"]) assert.equal(resultsReader(name), null, name);
});

// F91, 27 Dec 2026: a browser suite's tests of a minute or more end their list report line with minutes, `(1.6m)`, as
// Playwright prints them; that time was read as part of the test's name, so one test's name changed with its time and a
// harness proof's before and after named different tests. Shaped as JSKIT's browser tests print the report (its
// `[test-time]` lines, a two-digit run's spacing), from a project's real runs.
test("Playwright's list report names a test that ran for minutes by its title alone, whatever its time", () => {
  const files = ["tests/e2e/panel.spec.ts"];
  const titles = ["the panel opens with a pass", "the panel works with the keyboard", "the panel's services and terminal"];
  const report = (times) => `\nRunning 3 tests using 2 workers\n\n${titles.map((title, index) =>
    `  ✓   ${index + 1} tests/e2e/panel.spec.ts:${index * 90 + 52}:1 › ${title} (${times[index]})`).join("\n")}\n\n`
    + `[test-time] Slowest 3 of 3 tests:\n[test-time]   96.2 s  tests/e2e/panel.spec.ts:52 ${titles[0]}\n  3 passed (4.3m)\n`;
  const expected = known(titles.map((title) => passed(files[0], title)));
  for (const times of [["1.6m", "45.1s", "2.0m"], ["58.9s", "1.1m", "1.2h"], ["812ms", "1.0m", "59.9s"]]) {
    assert.deepEqual(readTestResults({ runner: "playwright test", output: report(times), files, cwd: "/work/tree" }), expected, times.join(", "));
  }
});
