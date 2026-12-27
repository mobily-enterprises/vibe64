import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { passCommandText } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { provePass } from "../../packages/vibe64-terminals/src/server/passProof.js";

// F67, 27 Dec 2026: a fix check whose spec imports a helper's export the fix adds (holdScriptHolding, from
// src/chunks.js) was refused as having run nothing: on the red side, without the fix, the part's listing failed
// to load the spec (Playwright's `--list` exited 1), and the host refused the check before any run. That failure is the
// one the fix cures: the red run counts it as the spec's failed test, showing the listing's error. A green listing that
// fails, and a red one that fails for anything but the named spec's own load error, are still refused.
// The helper is outside the test locations: a helper under them is laid on the red tree as HEAD holds it (testLocation.js).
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
const SPEC = "tests/e2e/chunks.spec.ts";
// A browser part of the project's own that lists with Playwright, as this project's `public browser` is.
const BROWSER = ["node", "tooling/browser-checks.mjs"];
const STACK = {
  verification: [{ label: "browser", argv: BROWSER }],
  testFiles: [{ label: "browser", argv: BROWSER, listWith: ["--list"] }],
  scripts: {},
  browserSuites: []
};
const SPEC_SOURCE = 'import { test } from "@playwright/test";\nimport { holdScriptHolding } from "../../src/chunks.js";\n'
  + 'test("a held script stays held", () => holdScriptHolding());\n';
// Playwright 1.61's `test --list` of a spec whose import its helper lacks (a real listing's stderr, then its stdout).
const MISSING_EXPORT = "\nSyntaxError: The requested module '../../src/chunks.js' does not provide an export named 'holdScriptHolding'\n\n"
  + "Error: No tests found.\nMake sure that arguments are regular expressions matching test files.\n"
  + "Listing tests:\nTotal: 0 tests in 0 files\nbrowser: Playwright did not list its specs (exited 1).\n";
const CONFIG_THROWS = "Error: config broke\n    at file:///work/playwright.config.ts:3:7\n";

/** A session's source whose fix commit adds the helper's export and the spec that uses it. */
async function world(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-proof-listing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "tests", "e2e"), { recursive: true });
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  git(sourceRoot, "init", "-q");
  await writeFile(path.join(sourceRoot, "src", "chunks.js"), "export const other = 1;\n");
  git(sourceRoot, "add", "-A");
  git(sourceRoot, "commit", "-qm", "Before the fix");
  const parent = git(sourceRoot, "rev-parse", "HEAD");
  await writeFile(path.join(sourceRoot, "src", "chunks.js"), "export const other = 1;\nexport const holdScriptHolding = () => true;\n");
  await writeFile(path.join(sourceRoot, SPEC), SPEC_SOURCE);
  git(sourceRoot, "add", "-A");
  git(sourceRoot, "commit", "-qm", "Hold a script");
  const fix = git(sourceRoot, "rev-parse", "HEAD");
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, parent, fix };
}

/**
 * A host's check runner whose listing fails, as Playwright's does, where the folder's helper lacks the spec's import
 * (`failing(red, held)` chooses the listing's output, "" for none), refusing the check with the failed listing as
 * docs/host-check-runner-contract.md has it; else the spec runs and passes.
 */
function listingRunner({ failing = (red, held) => (held ? "" : MISSING_EXPORT), exit = 1 } = {}) {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ cwd, red }) {
      const held = (await readFile(path.join(cwd, "src", "chunks.js"), "utf8")).includes("holdScriptHolding");
      const failed = failing(red, held);
      runs.push({ red, listed: !failed });
      if (failed) {
        return { refusal: { reason: "nothing was run: browser's runner did not list its files", fix: "", listing: { exit, output: failed, runId: `refused-${runs.length}` } } };
      }
      return { command: "node tooling/browser-checks.mjs -- tests/e2e/chunks.spec.ts", counts: null, exit: 0, runId: `ran-${runs.length}`, output: "1 passed\n" };
    }
  };
}

const prove = ({ session, fix, parent, runner }) =>
  provePass(session, [SPEC], { commit: fix, parent, head: fix }, { runner, stack: async () => STACK });

test("a red listing that fails because the named spec can't load is its failed test, proven red with the listing's error shown", async (t) => {
  const { session, parent, fix } = await world(t);
  const runner = listingRunner();
  const proved = await prove({ session, fix, parent, runner });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual(runner.runs.map(({ red, listed }) => [red, listed]), [[false, true], [true, false]]);
  assert.deepEqual([proved.red.exit, proved.red.runId, proved.verdicts.red.ok, proved.verdicts.red.proven], [1, "refused-2", true, true]);
  assert.deepEqual(proved.red.loadFailed, [{ file: SPEC,
    lines: ["SyntaxError: The requested module '../../src/chunks.js' does not provide an export named 'holdScriptHolding'"] }]);
  // The fix check's result shows the error the listing failed with.
  const text = passCommandText("fix check", { n: 1, commit: fix, head: fix, mode: proved.mode, state: "proven", loadFailed: proved.red.loadFailed,
    red: { exit: 1, ref: "refused-2" }, green: { exit: 0, ref: "ran-1" } });
  const shown = `Before the fix, ${SPEC} failed to load, so its listing failed:\n  SyntaxError: The requested module '../../src/chunks.js'`;
  assert.ok(text.includes(shown), text);
});

test("a green listing that fails is refused, whatever the error; so is a red one whose failure isn't the spec's own", async (t) => {
  const { session, parent, fix } = await world(t);
  // Green: its listing fails with the spec's own load error, which proves nothing on the green side.
  const green = listingRunner({ failing: () => MISSING_EXPORT });
  const refusedGreen = await prove({ session, fix, parent, runner: green });
  assert.equal(refusedGreen.refusal?.reason, "nothing was run: browser's runner did not list its files", JSON.stringify(refusedGreen));
  assert.deepEqual(green.runs.map(({ red }) => red), [false], "no red run after a green listing that failed");
  // Red: a config that throws, or a runner that isn't there, is no failure of the spec's.
  for (const [failing, exit] of [[(red, held) => (held ? "" : CONFIG_THROWS), 1], [(red, held) => (held ? "" : "sh: 1: node: not found\n"), 127]]) {
    const runner = listingRunner({ failing, exit });
    const refused = await prove({ session, fix, parent, runner });
    assert.equal(refused.refusal?.reason, "nothing was run: browser's runner did not list its files", JSON.stringify(refused));
    assert.deepEqual(runner.runs.map(({ red, listed }) => [red, listed]), [[false, true], [true, false]]);
  }
});
