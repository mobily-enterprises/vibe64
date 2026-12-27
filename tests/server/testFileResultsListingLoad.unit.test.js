import assert from "node:assert/strict";
import test from "node:test";

import { namedFilesPlan } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";
import { listingLoadFailures } from "../../packages/vibe64-genesis/src/server/testFileResults.js";

// F67, 27 Dec 2026: a pass's red side was refused as having run nothing when its spec imported a helper's export the red
// tree lacks, so Playwright's `--list` exited 1, though that failure is the one the fix cures. A failed listing is the
// named files' own failure only when every error it printed names a named file, a module one imports, or a name one
// imports from such a module. The outputs are Playwright 1.61's `test --list` (stderr then stdout), captured from real
// listings of a spec of a testDir `tests/e2e` (its locations are from that folder), the check's folder /work.

const SPEC = "tests/e2e/chunks.spec.ts";
const SOURCE = 'import { test } from "@playwright/test";\nimport { holdScriptHolding, other as kept } from "./chunks.js";\nimport "./setup.js";\n'
  + 'test("holds", () => holdScriptHolding());\n';
const LISTED = "Listing tests:\nTotal: 0 tests in 0 files\n";
const NO_TESTS = "Error: No tests found.\nMake sure that arguments are regular expressions matching test files.\n"
  + "You may need to escape symbols like \"$\" or \"*\" and quote the arguments.\n";
const MISSING_EXPORT = "\nSyntaxError: The requested module './chunks.js' does not provide an export named 'holdScriptHolding'\n\n"
  + `${NO_TESTS}${LISTED}`;
const HELPER_THROWS = "\nError: setup exploded\n\n   at setup.js:1\n\n> 1 | throw new Error(\"setup exploded\");\n    |       ^\n"
  + "    at /work/tests/e2e/setup.js:1:7\n" + `${LISTED}\n${NO_TESTS}`;
const SPEC_THROWS = "\nError: boom at top\n\n   at chunks.spec.ts:2\n\n  1 | import { test } from \"@playwright/test\";\n"
  + "> 2 | throw new Error(\"boom at top\");\n    at /work/tests/e2e/chunks.spec.ts:2:7\n" + `${LISTED}\n${NO_TESTS}`;
const CONFIG_THROWS = "Error: config broke\n    at file:///work/playwright.config.ts:3:7\n"
  + "    at ModuleJobSync.#evaluateSync (node:internal/modules/esm/module_job:702:24)\n";
const OTHER_SPEC_THROWS = "\nError: boom at top\n\n   at other.spec.ts:2\n    at /work/tests/e2e/other.spec.ts:2:7\n" + `${LISTED}\n${NO_TESTS}`;
const load = (output, { exit = 1, files = [SPEC], source = SOURCE } = {}) =>
  listingLoadFailures({ output, exit, files, sources: { [SPEC]: source }, cwd: "/work" });

test("a listing that failed because the named spec can't load is that spec's failure, with its error's lines", () => {
  assert.deepEqual(load(MISSING_EXPORT), [{
    file: SPEC, lines: ["SyntaxError: The requested module './chunks.js' does not provide an export named 'holdScriptHolding'"]
  }], "the export it imports from its own helper, which names neither file");
  const [helper] = load(HELPER_THROWS);
  assert.equal(helper.file, SPEC, "a module the spec imports that throws");
  assert.deepEqual(helper.lines.slice(0, 2), ["Error: setup exploded", "   at setup.js:1"]);
  assert.equal(load(SPEC_THROWS)?.[0]?.file, SPEC, "the spec itself throws");
  // Node's own form of a missing relative module: its importer is named.
  assert.equal(load(`Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/tests/e2e/gone.js' imported from /work/${SPEC}\n`)?.[0]?.file, SPEC);
});

test("a failed listing that isn't the named spec's own load error stays a listing that failed", () => {
  for (const [why, output, options] of [
    ["the config throws", CONFIG_THROWS],
    ["the runner isn't there", "sh: 1: playwright: not found\n", { exit: 127 }],
    ["only Playwright's no tests found, the names matching no spec", `${NO_TESTS}${LISTED}`],
    ["another spec throws", OTHER_SPEC_THROWS],
    ["the spec's error and another's", `${MISSING_EXPORT}${OTHER_SPEC_THROWS}`],
    ["an export the spec doesn't import", MISSING_EXPORT.replaceAll("holdScriptHolding", "elsewhere")],
    ["an export of a module the spec doesn't import", MISSING_EXPORT.replace("./chunks.js", "./other.js")],
    ["a package, not a module of the tree", `Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@playwright/test' imported from /work/${SPEC}\n`],
    ["a listing that exited 0", MISSING_EXPORT, { exit: 0 }],
    ["a listing with no exit", MISSING_EXPORT, { exit: null }]
  ]) {
    assert.equal(load(output, options), null, why);
  }
});

test("the runners whose listing loads the files read its load errors; the others' failed listing is only that", () => {
  const plan = (argv, more = {}) => namedFilesPlan({ argv, files: [SPEC], ...more });
  const listing = { output: MISSING_EXPORT, exit: 1, sources: { [SPEC]: SOURCE }, cwd: "/work" };
  for (const planned of [plan(["npx", "playwright", "test"]), plan(["node", "tooling/browser.mjs"], { listWith: ["--list"] })]) {
    assert.equal(planned.loadFailures(listing)?.[0]?.file, SPEC, planned.runner);
  }
  assert.equal(plan(["npx", "jskit", "test"]).loadFailures(listing), null, "jskit test lists its files without loading them");
});
