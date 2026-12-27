import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lintProofs } from "../../tooling/pass-lint-proofs.mjs";

// 26 Dec 2026, the operator: from 23 Dec a fix check's runs could lint its test files instead of running them, so the
// operator lists the findings recorded as proven by such a run: from each proof's references, read as they are when
// they name their runner, else through the check records of the runs they name.
const STACK = {
  verification: [{ label: "lint", argv: ["npm", "run", "lint"] }, { label: "unit", argv: ["node", "--test"] }],
  testFiles: [],
  scripts: { lint: "eslint" }
};

test("lists each proof whose red or green ran a part that lints, and those the records can't tell", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-lint-proofs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checks = path.join(root, "check-runs.json");
  const record = (runId, argv, command) => ({ kind: "check-run", runId, argv, command, exit: 0 });
  await writeFile(checks, JSON.stringify({ records: [
    record("chk_lint_red", ["npm", "run", "lint", "--", "tests/a.test.js"], "npm run lint -- tests/a.test.js"),
    record("chk_lint_green", ["npm", "run", "lint", "--", "tests/a.test.js"], "npm run lint -- tests/a.test.js"),
    record("chk_unit_red", ["node", "--test", "--", "tests/b.test.js"], "node --test tests/b.test.js"),
    record("chk_unit_green", ["node", "--test", "--", "tests/b.test.js"], "node --test tests/b.test.js")
  ] }));
  const passes = path.join(root, "passes");
  const proven = (n, red, green) => ({ n, summary: "s", tests: ["t"], state: "proven", proof: { commit: `c${n}`, red: { exit: 1, ref: red }, green: { exit: 0, ref: green }, by: "host:vibe64" } });
  await mkdir(path.join(passes, "security-pass", "done", "run-1"), { recursive: true });
  await writeFile(path.join(passes, "security-pass", "done", "run-1", "findings.jsonl"), [
    { n: 1, summary: "s", tests: ["t"], state: "open" },
    proven(1, "chk_lint_red", "chk_lint_green"),
    proven(2, "chk_unit_red", "chk_unit_green"),
    proven(3, "new-on-abc:tests/c.test.js", "chk_lint_green"),
    proven(4, "chk_gone", "chk_unit_green")
  ].map((row) => JSON.stringify(row)).join("\n"));
  await mkdir(path.join(passes, "test-pass", "run"), { recursive: true });
  await writeFile(path.join(passes, "test-pass", "run", "findings.jsonl"), [
    proven(1, "chk_9 ran unit: node --test", "chk_10 ran lint: eslint"),
    proven(2, "chk_11 ran unit: node --test new-on-abc:x", "chk_12 ran unit: node --test"),
    // Since F55 a reference ends with the mode and the commits it ran on, which name no runner.
    proven(3, "chk_13 ran lint: eslint current-tree on HEAD abc with def reverted",
      "chk_14 ran unit: node --test fallback-commit-pair at the fix def (fallback-commit-pair: def doesn't revert cleanly on HEAD abc: x; y)"),
    // Since F67 the fallback runs green on HEAD and red on the fix's parent with HEAD's tests.
    proven(4, "chk_15 ran lint: eslint fallback-parent-with-todays-tests on p4r with HEAD abc's tests (fallback-parent-with-todays-tests: x)",
      "chk_16 ran unit: node --test fallback-parent-with-todays-tests on HEAD abc (fallback-parent-with-todays-tests: x)")
  ].map((row) => JSON.stringify(row)).join("\n"));

  const { linted, unknown } = await lintProofs({ source: root, checks, passes: [passes], stack: STACK });
  assert.deepEqual(linted.map(({ pass, run, n, commit, side, linter }) => [pass, run, n, commit, side, linter]).sort(), [
    ["security-pass", "run-1", 1, "c1", "green", "eslint"],
    ["security-pass", "run-1", 1, "c1", "red", "eslint"],
    ["security-pass", "run-1", 3, "c3", "green", "eslint"],
    ["test-pass", "open", 1, "c1", "green", "eslint"],
    ["test-pass", "open", 3, "c3", "red", "eslint"],
    ["test-pass", "open", 4, "c4", "red", "eslint"]
  ]);
  assert.deepEqual(unknown.map(({ pass, n, side, why }) => [pass, n, side, why]),
    [["security-pass", 4, "red", "check chk_gone is no longer in the check records"]]);
});
