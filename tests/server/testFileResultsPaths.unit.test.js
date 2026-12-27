import assert from "node:assert/strict";
import test from "node:test";

import { fixVerdict, readTestResults } from "../../packages/vibe64-genesis/src/server/testFileResults.js";
import { RUNNER_OUTPUTS } from "./testFileResultsOutputs.js";

// F70, 27 Dec 2026: a fix check runs on another machine, in a tree whose folder isn't the editor's, and often from a
// part's own folder (public's runs in `public/`). jskit test's JUnit report names each file by its absolute path there,
// vitest and Playwright relative to their own folder; the named files are relative to the project's tree. Every printed
// path is matched to the one named file it ends with, on whole folders, or refused when two named files could be it:
// "ran none of" a file that ran, as every server fix check answered, is never a verdict.

const capture = (label) => RUNNER_OUTPUTS.find((entry) => entry.label === label);
const jskit = capture("jskit test's spec and JUnit reports of one file");
const vitest = capture("vitest's verbose report of two files");
const playwright = capture("Playwright's list report of two files");
// The editor's folder for the session's tree, which the run's report never names.
const EDITOR = "/home/dev/shop/sessions/s1/source";
const named = (file) => `public/${file}`;
const filed = (tests, rename) => tests.map((test) => ({ ...test, file: rename(test.file) }));

for (const [where, root] of [
  ["the run's tree on a test machine", "/home/dev/trees/shop/s1/source"],
  ["a check's copy of the tree", "/home/dev/checks/run-7/copy"]
]) {
  test(`jskit test's JUnit report from ${where}, run in the part's folder: its tests are the named file's`, () => {
    const output = jskit.output.replaceAll(jskit.cwd, `${root}/public`);
    const files = jskit.files.map(named);
    const results = readTestResults({ runner: "jskit test", output, files, cwd: EDITOR });
    assert.deepEqual(results, { known: true, tests: filed(jskit.expected.tests, named) });
    assert.deepEqual(fixVerdict({ want: "red", files, results, runner: "jskit test" }), { ok: true });
    // Without a folder at all, the same.
    assert.deepEqual(readTestResults({ runner: "jskit test", output, files }), results);
  });
}

test("a JUnit file given as a file:// URL or with Windows separators is the named file it ends with", () => {
  const files = jskit.files.map(named);
  const expected = { known: true, tests: filed(jskit.expected.tests, named) };
  for (const prefix of [`file://${jskit.cwd}/public`, "C:\\trees\\shop\\public"]) {
    const output = jskit.output.replace(/file="[^"]*\/tests\/a\.test\.js"/gu, () =>
      `file="${prefix.includes("\\") ? `${prefix}\\tests\\a.test.js` : `${prefix}/tests/a.test.js`}"`);
    assert.notEqual(output, jskit.output);
    assert.deepEqual(readTestResults({ runner: "jskit test", output, files, cwd: EDITOR }), expected, prefix);
  }
});

test("a path that ends with a named file's name but not its folders is not that file", () => {
  const output = jskit.output.replaceAll(jskit.cwd, "/home/dev/trees/shop/s1/source/public/my");
  const files = jskit.files.map(named);
  const results = readTestResults({ runner: "jskit test", output, files, cwd: EDITOR });
  assert.equal(fixVerdict({ want: "red", files, results, runner: "jskit test" }).refusal.code, "no_named_test_ran");
});

test("vitest's and Playwright's paths from the part's own folder are the named files under it", () => {
  const vitestFiles = vitest.files.map(named);
  assert.deepEqual(readTestResults({ runner: "vitest", output: vitest.output, files: vitestFiles, cwd: EDITOR }),
    { known: true, tests: filed(vitest.expected.tests, named) });
  const playwrightFiles = playwright.files.map(named);
  assert.deepEqual(readTestResults({ runner: "playwright test", output: playwright.output, files: playwrightFiles, cwd: EDITOR }),
    { known: true, tests: filed(playwright.expected.tests, named) });
});

test("a printed path two named files could both be is refused, never given to the first", () => {
  // Two parts' folders each hold tests/c.vitest.js: vitest's `tests/c.vitest.js` is either.
  const files = ["public/tests/c.vitest.js", "online/tests/c.vitest.js", "public/tests/d.vitest.js"];
  const results = readTestResults({ runner: "vitest", output: vitest.output, files, cwd: EDITOR });
  assert.equal(results.known, false);
  assert.match(results.reason, /tests\/c\.vitest\.js.*public\/tests\/c\.vitest\.js.*online\/tests\/c\.vitest\.js/u);
  assert.equal(fixVerdict({ want: "red", files, results, runner: "vitest" }).refusal.code, "results_unreadable");
  // An absolute path two named files are tails of, its tree's folder unknown.
  const output = jskit.output.replaceAll(jskit.cwd, "/home/dev/trees/shop/s1/source/public");
  const both = readTestResults({ runner: "jskit test", output, files: ["tests/a.test.js", "public/tests/a.test.js"], cwd: EDITOR });
  assert.equal(both.known, false);
  // The run's own folder, when it is the editor's, places it exactly.
  const local = readTestResults({ runner: "jskit test", output, files: ["tests/a.test.js", "public/tests/a.test.js"], cwd: "/home/dev/trees/shop/s1/source" });
  assert.deepEqual(local, { known: true, tests: filed(jskit.expected.tests, named) });
});

test("a file that held no node:test test, named by its path from the part's folder, is no test of the named file", () => {
  const files = ["public/tests/empty.test.js"];
  const spec = (name) => `✔ ${name} (76.855782ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n`;
  const results = readTestResults({ runner: "jskit test", output: spec("tests/empty.test.js"), files, cwd: EDITOR });
  assert.deepEqual(results, { known: true, tests: [] });
  assert.equal(fixVerdict({ want: "green", files, results, runner: "jskit test" }).refusal.code, "no_named_test_ran");
  // A test merely called by the file's name, with no folder, is a test.
  assert.deepEqual(readTestResults({ runner: "jskit test", output: spec("empty.test.js"), files, cwd: EDITOR }),
    { known: true, tests: [{ file: files[0], name: "empty.test.js", outcome: "passed" }] });
});
