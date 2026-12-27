import assert from "node:assert/strict";
import { after, test } from "node:test";

import { RUNNER_TEST_MS, bin, fixtureProject, proofRun, shown } from "./testFileResultsConformanceHelpers.js";

// vitest, run for real on a tiny project before and after a fix of `tests/client/fix.vitest.js` (F42's kind of file):
// red ok before it, green ok after it, and a refusal for a named file it runs no test of (one its config doesn't
// include, an empty file), through its plan's results reader (`--reporter=verbose`).

const FIX_TEST = (expected) => [
  'import { describe, expect, it } from "vitest";',
  'import { total } from "../../src/total.js";',
  'describe("total", () => {',
  `  it("adds the parts", () => { expect(total([1, 2])).toBe(${expected}); });`,
  '  it.skip("is skipped", () => {});',
  "});",
  ""
].join("\n");
const COMMON = {
  "vitest.config.mjs": 'export default { test: { include: ["tests/**/*.vitest.js"], pool: "threads" } };\n',
  "tests/client/fix.vitest.js": FIX_TEST(3),
  "tests/client/other.vitest.js": 'import { it } from "vitest";\nit("other passes", () => {});\n',
  "tests/client/helper.js": "export const helper = 1;\n",
  "tests/client/empty.vitest.js": ""
};
const before = fixtureProject("results-vitest-before", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a - b;\n" });
const fixed = fixtureProject("results-vitest-after", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a + b;\n" });
after(() => {
  before.remove();
  fixed.remove();
});
const argv = [bin("vitest"), "run"];

test("vitest: red ok before the fix, green ok after it, over one file and two", { timeout: RUNNER_TEST_MS }, async () => {
  const red = await proofRun({ argv, files: ["tests/client/fix.vitest.js"], root: before.root, want: "red" });
  assert.deepEqual(red.verdict, { ok: true }, shown(red));
  assert.deepEqual(red.results.tests.map(({ file, outcome }) => `${file} ${outcome}`).sort(),
    ["tests/client/fix.vitest.js failed", "tests/client/fix.vitest.js skipped"], shown(red));
  const green = await proofRun({ argv, files: ["tests/client/fix.vitest.js", "tests/client/other.vitest.js"], root: fixed.root, want: "green" });
  assert.deepEqual(green.verdict, { ok: true }, shown(green));
});

test("vitest: a named file it runs no test of is refused, red or green", { timeout: RUNNER_TEST_MS }, async () => {
  const cases = ["tests/client/helper.js", "tests/client/empty.vitest.js"].flatMap((file) => ["red", "green"].map((want) => ({ file, want })));
  const runs = await Promise.all(cases.map(({ file, want }) => proofRun({ argv, files: [file], root: fixed.root, want })));
  for (const run of runs) {
    assert.equal(run.verdict.ok, false, shown(run));
    assert.equal(run.verdict.refusal?.code, "no_named_test_ran", shown(run));
  }
});
