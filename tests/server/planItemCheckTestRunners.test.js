import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// 26 Dec 2026, the operator: from 23 Dec a Verification part that lints (bare `eslint`) took any named files, so in a
// Stack that lists `lint` before its tests an item's runs linted the item's tests and ran none of them, and passed
// without a test run. An item's run is the runner the Stack's `## Test files` maps its files to.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n\n## Technical details\nCheck in form.js.\n";
const LINT_FIRST = {
  verification: [{ label: "lint", argv: ["eslint"] }, { label: "unit", argv: ["node", "--test"] }],
  testFiles: [{ label: "unit", patterns: ["tests/**/*.test.js"], argv: ["node", "--test"] }],
  scripts: {}
};

/** A host's runner: a lint passes; a test run passes where form.js refuses a blank name. Each run's label and files kept. */
function runner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles(request) {
      runs.push({ label: request.label, files: request.files });
      const form = await readFile(path.join(request.cwd, "form.js"), "utf8");
      const passed = request.label === "lint" || form.includes("required");
      return { command: `${request.label} ${request.files.join(" ")}`, counts: null, exit: passed ? 0 : 1, runId: `run-${runs.length}`,
        output: testRunOutput({ files: request.label === "lint" ? [] : request.files, passes: passed }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: null, exit: 0, runId: "whole-1" };
    }
  };
}

test("an item's check runs its tests with the Verification's test runner, never a lint part listed before it", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'optional' };\n");
  await mkdir(path.join(f.source.source, "tests"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "form.test.js"), "// the blank name is refused\n");
  await git("add", "--", "form.js", "tests/form.test.js");
  await git("commit", "--quiet", "-m", "Before the plan", "--", "form.js", "tests/form.test.js");
  await f.context.runtime.store.writeMetadataValue("session-1", "after_plan_base", await git("rev-parse", "HEAD"));
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required' };\n");
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const host = runner();
  const { plan } = await planCommands(f, { checkRunner: host, planCheckStack: async () => LINT_FIRST });

  const result = await plan({ operation: "check", item: 1 });
  assert.deepEqual(host.runs, [{ label: "unit", files: ["tests/form.test.js"] }]);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.equal(result.check.label, "unit");
});
