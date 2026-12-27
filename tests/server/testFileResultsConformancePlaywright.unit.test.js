import assert from "node:assert/strict";
import { after, test } from "node:test";

import { RUNNER_TEST_MS, bin, fixtureProject, proofRun, shown } from "./testFileResultsConformanceHelpers.js";

// playwright test, run for real on a tiny project (specs that use no page, so no browser) before and after a fix of
// `tests/e2e/fix.spec.mjs`: red ok before it, green ok after it, and a refusal for a named file it runs no test of (one
// its config doesn't match, an empty spec), through its plan's results reader (`--reporter=list`).

const FIX_SPEC = (expected) => [
  'import { expect, test } from "@playwright/test";',
  'import { total } from "../../src/total.js";',
  `test("total adds the parts", () => { expect(total([1, 2])).toBe(${expected}); });`,
  'test.skip("is skipped", () => {});',
  ""
].join("\n");
const COMMON = {
  "playwright.config.mjs": 'export default { testDir: "tests/e2e", testMatch: "**/*.spec.mjs", workers: 1, retries: 0 };\n',
  "tests/e2e/fix.spec.mjs": FIX_SPEC(3),
  "tests/e2e/other.spec.mjs": 'import { test } from "@playwright/test";\ntest("other passes", () => {});\n',
  "tests/e2e/helper.js": "export const helper = 1;\n",
  "tests/e2e/empty.spec.mjs": ""
};
const before = fixtureProject("results-playwright-before", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a - b;\n" });
const fixed = fixtureProject("results-playwright-after", { ...COMMON, "src/total.js": "export const total = ([a, b]) => a + b;\n" });
after(() => {
  before.remove();
  fixed.remove();
});
const argv = [bin("playwright"), "test"];

test("playwright test: red ok before the fix, green ok after it, over one file and two", { timeout: RUNNER_TEST_MS }, async () => {
  const [red, green] = await Promise.all([
    proofRun({ argv, files: ["tests/e2e/fix.spec.mjs"], root: before.root, want: "red" }),
    proofRun({ argv, files: ["tests/e2e/fix.spec.mjs", "tests/e2e/other.spec.mjs"], root: fixed.root, want: "green" })
  ]);
  assert.deepEqual(red.verdict, { ok: true }, shown(red));
  assert.deepEqual(red.results.tests.map(({ file, outcome }) => `${file} ${outcome}`).sort(),
    ["tests/e2e/fix.spec.mjs failed", "tests/e2e/fix.spec.mjs skipped"], shown(red));
  assert.deepEqual(green.verdict, { ok: true }, shown(green));
});

// One Playwright run at a time in a project: each clears the project's test-results folder as it starts.
for (const file of ["tests/e2e/helper.js", "tests/e2e/empty.spec.mjs"]) {
  test(`playwright test: ${file}, of which it runs no test, is refused, red or green`, { timeout: RUNNER_TEST_MS }, async () => {
    for (const want of ["red", "green"]) {
      const run = await proofRun({ argv, files: [file], root: fixed.root, want });
      assert.equal(run.verdict.ok, false, shown(run));
      assert.equal(run.verdict.refusal?.code, "no_named_test_ran", shown(run));
    }
  });
}
