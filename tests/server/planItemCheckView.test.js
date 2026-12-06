import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlanPage, writeItemCheck } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

// The plan page shows each item's recorded check. When the run before the plan's changes reused the session's
// installed dependencies though the base's lockfile differs, the record says so, and the page passes it on.

const PLAN = "Status: active\n# Shop launch\n\n" +
  "- [~] Console message\n  Depends on: none\n  Tests: `tests/console.test.js`\n" +
  "- [~] Credit grants\n  Depends on: none\n  Tests: `tests/credits.test.js`\n";

test("the plan page passes on a check's note about the dependencies before the change, only when it has one", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, PLAN);
  const at = new Date().toISOString();
  const dependencies = "base dependencies differ from the session's (package-lock.json)";
  await writeItemCheck(f.context, { item: 1, title: "Console message", files: ["tests/console.test.js"], at, passed: true,
    command: "node --test tests/console.test.js", exit: 0, red: { exit: 1, command: "node --test tests/console.test.js", dependencies } });
  await writeItemCheck(f.context, { item: 2, title: "Credit grants", files: ["tests/credits.test.js"], at, passed: true,
    command: "node --test tests/credits.test.js", exit: 0, red: { exit: 1, command: "node --test tests/credits.test.js" } });
  const page = await readWorkPlanPage(f.context);
  assert.deepEqual(page.itemChecks.map((entry) => [entry.item, entry.red]), [
    [1, { exit: 1, command: "node --test tests/console.test.js", dependencies }],
    [2, { exit: 1, command: "node --test tests/credits.test.js" }]
  ]);
});
