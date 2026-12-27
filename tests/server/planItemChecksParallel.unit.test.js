// Checks of different plan items run at once, each going to the host's check runner, which places it (a free
// test-machine slot); a second check of the same item joins the one running (24 Dec 2026, the owner: "plan checks of
// several items run in parallel on free test-machine slots, never one at a time per session"). Each item's runs and
// its end name the item, so a host that keeps a run's place for the check's next run keeps each item's apart.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";

const PLAN = "Status: active\n# Two forms\n\nBoth forms refuse a blank name.\n\n" +
  "- [~] The first form refuses a blank name\n  Depends on: none\n  Tests: `tests/first.test.js`\n" +
  "- [~] The second form refuses a blank name\n  Depends on: none\n  Tests: `tests/second.test.js`\n\n" +
  "## Technical details\nCheck in each form.\n";
const NODE = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };
// How long a run waits for the other item's run to start: a bound only, never reached when the checks run at once.
const OTHER_RUN_BOUND_MS = 5_000;

/**
 * A host's runner whose runs each wait, up to OTHER_RUN_BOUND_MS, until runs of two items have started, then pass; it
 * notes how many ran at once at most, each run's item and files, and each end.
 */
function runner() {
  const calls = [];
  let running = 0;
  let mostAtOnce = 0;
  let bothStarted;
  const both = new Promise((resolve) => {
    bothStarted = resolve;
  });
  return {
    calls,
    mostAtOnce: () => mostAtOnce,
    async runNamedFiles(request) {
      calls.push({ call: "run", item: request.item, files: request.files, itemCheck: request.itemCheck });
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      if (new Set(calls.filter(({ call }) => call === "run").map(({ files }) => files.join())).size === 2) bothStarted();
      let timer;
      await Promise.race([both, new Promise((resolve) => {
        timer = setTimeout(resolve, OTHER_RUN_BOUND_MS);
      })]);
      clearTimeout(timer);
      running -= 1;
      return { command: request.runArgv.join(" "), counts: { passed: 1 }, exit: 0, runId: `run-${request.files.join()}`,
        output: testRunOutput({ files: request.files, passes: true }) };
    },
    async runWhole() {
      return { command: "npm run verify", counts: null, exit: 0, runId: "whole-1" };
    },
    async endPlanCheck({ session, item }) {
      calls.push({ call: "end", sessionId: session.sessionId, item });
    }
  };
}

test("two items' checks run at once, a second check of one item joins its running check, and each names its item", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  // Both test files are new in the plan: each fails on the base without a run, so each item's check is one run.
  await mkdir(path.join(f.source.source, "tests"), { recursive: true });
  await writeFile(path.join(f.source.source, "tests", "first.test.js"), "// the first form refuses a blank name\n");
  await writeFile(path.join(f.source.source, "tests", "second.test.js"), "// the second form refuses a blank name\n");
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const host = runner();
  const { plan } = await planCommands(f, { checkRunner: host, planCheckStack: async () => NODE });

  const [first, second, again] = await Promise.all([1, 2, 1].map((item) => plan({ operation: "check", item })));

  assert.equal(host.mostAtOnce(), 2, "the second item's run started before the first item's ended");
  assert.deepEqual([first.check.passed, second.check.passed], [true, true], JSON.stringify([first, second]));
  assert.deepEqual(again, first, "the same item's second call answers its running check's result");
  const runs = host.calls.filter(({ call }) => call === "run").sort((left, right) => left.item - right.item);
  assert.deepEqual(runs, [
    { call: "run", item: 1, files: ["tests/first.test.js"], itemCheck: true },
    { call: "run", item: 2, files: ["tests/second.test.js"], itemCheck: true }
  ], "one run for each item, item 1's second call starting none");
  const ends = host.calls.filter(({ call }) => call === "end").sort((left, right) => left.item - right.item);
  assert.deepEqual(ends, [{ call: "end", sessionId: "session-1", item: 1 }, { call: "end", sessionId: "session-1", item: 2 }]);
});

test("the plan guidance says different items' checks run at once, each on a free place the host gives", () => {
  assert.ok(workPlanInstructions().includes("Checks of different items run at once, each on a free place the host gives it (a test-machine slot): "
    + "check every built item together, never one after another."));
});
