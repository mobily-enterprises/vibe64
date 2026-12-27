import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// An item's own check tells a host's runner that has endPlanCheck when it ends, once, after its runs, however it ends:
// a host may keep a run's place (its machine, its turn) for the check's next run until then. Its runs say they are an
// item's own check (`itemCheck`). A runner without endPlanCheck gets its requests as before.

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n\n## Technical details\nCheck in form.js.\n";
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };

/** A host's runner: a named file passes where form.js refuses a blank name; every call goes into `calls`, in order. */
function runner({ ends = true, passes = null } = {}) {
  const calls = [];
  const named = {
    calls,
    async runNamedFiles(request) {
      calls.push({ call: "run", red: request.red, itemCheck: request.itemCheck });
      const form = await readFile(path.join(request.cwd, "form.js"), "utf8");
      const passed = passes ?? form.includes("required");
      return { command: request.runArgv.join(" "), counts: null, exit: passed ? 0 : 1, runId: `run-${calls.length}`,
        output: testRunOutput({ files: request.files, passes: passed }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: null, exit: 0, runId: "whole-1" };
    }
  };
  if (!ends) return named;
  return {
    ...named,
    async endPlanCheck({ session }) {
      calls.push({ call: "end", sessionId: session.sessionId });
    }
  };
}

async function world(t, host, { onBase = false } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { name: 'required' };\n");
  await mkdir(path.join(f.source.source, "tests"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "form.test.js"), "// the blank name is refused\n");
  if (onBase) {
    // The test file exists on the commit the plan's changes start from, so the red run goes there.
    const git = async (...args) => (await promisify(execFile)("git", args, { cwd: f.source.source })).stdout.trim();
    await git("add", "--", "tests/form.test.js");
    await git("commit", "--quiet", "-m", "Before the plan", "--", "tests/form.test.js");
    await f.context.runtime.store.writeMetadataValue("session-1", "after_plan_base", await git("rev-parse", "HEAD"));
  }
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const { plan } = await planCommands(f, { checkRunner: host, planCheckStack: async () => NODE });
  return { check: (item) => plan({ operation: "check", item }) };
}

test("an item's check ends its runner's plan check once, after green and red, and its runs say they are an item's own", async (t) => {
  const host = runner();
  const { check } = await world(t, host, { onBase: true });
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(host.calls, [
    { call: "run", red: false, itemCheck: true },
    { call: "run", red: true, itemCheck: true },
    { call: "end", sessionId: "session-1" }
  ]);
});

test("an item's check ends its runner's plan check once when green fails, and when no red run is needed", async (t) => {
  const failing = runner({ passes: false });
  const failed = await world(t, failing, { onBase: true });
  assert.equal((await failed.check(1)).check.passed, false);
  assert.deepEqual(failing.calls, [{ call: "run", red: false, itemCheck: true }, { call: "end", sessionId: "session-1" }],
    "green failed: no red run, and the check ended");

  // The test file is new in the plan: it fails on the base without a run, so only green runs.
  const fresh = runner();
  const skipped = await world(t, fresh);
  assert.equal((await skipped.check(1)).check.passed, true);
  assert.deepEqual(fresh.calls, [{ call: "run", red: false, itemCheck: true }, { call: "end", sessionId: "session-1" }]);
});

test("a runner without endPlanCheck runs an item's check as before, its requests unchanged", async (t) => {
  const host = runner({ ends: false });
  const { check } = await world(t, host, { onBase: true });
  const result = await check(1);
  assert.equal(result.check.passed, true, JSON.stringify(result.check));
  assert.deepEqual(host.calls, [{ call: "run", red: false, itemCheck: undefined }, { call: "run", red: true, itemCheck: undefined }]);
});
