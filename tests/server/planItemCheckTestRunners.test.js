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
// Stack that lists `lint` before its tests an item's red and green runs linted the item's tests and ran none of them:
// its red "passed" before the change, and its green passed without a test run. An item's runs are a test runner's.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n\n## Technical details\nCheck in form.js.\n";
const LINT_FIRST = {
  verification: [{ label: "lint", argv: ["eslint"] }, { label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}
};

/** A host's runner: a lint passes; a test run passes where form.js refuses a blank name. Each run's label and command kept. */
function runner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles(request) {
      runs.push({ label: request.label, red: request.red, runArgv: request.runArgv });
      const form = await readFile(path.join(request.cwd, "form.js"), "utf8");
      const passed = request.label === "lint" || form.includes("required");
      return { command: request.runArgv.join(" "), counts: null, exit: passed ? 0 : 1, runId: `run-${runs.length}`,
        output: testRunOutput({ files: request.label === "lint" ? [] : request.files, passes: passed }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: null, exit: 0, runId: "whole-1" };
    }
  };
}

test("an item's red and green run its tests with the Verification's test runner, never a lint part listed before it", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
  // The base refuses no blank name; the test exists there, so the red run runs it there.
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
  assert.deepEqual(host.runs, [
    { label: "unit", red: false, runArgv: ["node", "--test", "tests/form.test.js"] },
    { label: "unit", red: true, runArgv: ["node", "--test", "tests/form.test.js"] }
  ]);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.equal(result.check.red.exit, 1, "its test fails before the change");
  assert.equal(result.check.ranWith, "unit: node --test");
  assert.equal(result.check.red.ranWith, "unit: node --test");
});

// 27 Dec 2026, the lead's rollout decision: a runner of the project's own (`listed with`) that declares no `results like`
// is judged by its exit, as before F44, and its record says so by name, so a release of the editor carries F44 before any
// Stack adds the declaration.
test("an item run by a runner of the project's own with no results like is judged by its exit, and its record says so", async (t) => {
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
  // Its output is no report Vibe64 reads: only its exit says how its tests went.
  const silent = { ...host, runNamedFiles: async (request) => ({ ...await host.runNamedFiles(request), output: "ok\n" }) };
  const own = { verification: [{ label: "application", argv: ["npm", "test"] }], scripts: {},
    testFiles: [{ label: "application", argv: ["node", "tooling/run-tests.mjs"], listWith: ["--list"] }] };
  const { plan } = await planCommands(f, { checkRunner: silent, planCheckStack: async () => own });

  const result = await plan({ operation: "check", item: 1 });
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual([result.check.exit, result.check.red.exit], [0, 1]);
  assert.deepEqual(result.check.notes, ["application declares no results like: judged by its exit code"]);
});

// 26 Dec 2026: a Vitest part owns the files its config includes (JSKIT's `test: { include: ["tests/client/**/*.vitest.js"] }`
// in vite.config.mjs), read from the config as it writes them, so a check of named files gives them to it, never to Node.
test("a Vitest part's files are those its config's test.include writes as plain text, from vitest.config before vite.config", async (t) => {
  const { vitestInclude } = await import("../../packages/vibe64-terminals/src/server/planItemChecks.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const root = await mkdtemp(path.join(os.tmpdir(), "vitest-include-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await vitestInclude(root, ["vitest", "run"]), null, "no config: nothing known");
  await writeFile(path.join(root, "vite.config.mjs"), "export default defineConfig({\n  plugins: [vue()],\n  test: {\n"
    + "    include: [\"tests/client/**/*.vitest.js\", './tests/shared/*.vitest.js'],\n    environment: \"jsdom\"\n  },\n"
    + "  optimizeDeps: { include: [\"vuetify/components/**\"] }\n});\n");
  assert.deepEqual(await vitestInclude(root, ["vitest", "run"]), ["tests/client/**/*.vitest.js", "tests/shared/*.vitest.js"]);
  await writeFile(path.join(root, "vitest.config.ts"), "export default { test: { include: INCLUDE } };\n");
  assert.equal(await vitestInclude(root, ["vitest", "run"]), null, "vitest.config is read first, and an include that isn't plain text places nothing");
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "unit.mjs"), "export default { test: { include: ['unit/**/*.test.js'] } };\n");
  // Its patterns are from the root, the folder it runs in, wherever the config is; a config that moves the root places nothing.
  assert.deepEqual(await vitestInclude(root, ["vitest", "run", "--config", "config/unit.mjs"]), ["unit/**/*.test.js"]);
  assert.deepEqual(await vitestInclude(root, ["vitest", "-c", "config/unit.mjs"]), ["unit/**/*.test.js"]);
  await writeFile(path.join(root, "config", "unit.mjs"), "export default { root: 'app', test: { include: ['unit/**/*.test.js'] } };\n");
  assert.equal(await vitestInclude(root, ["vitest", "--config=config/unit.mjs"]), null);
});
