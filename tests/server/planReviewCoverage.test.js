import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { assistantPlanReviewMessage } from "@local/vibe64-runtime/shared/assistantFinishing";

// 22 Dec 2026, a project: a plan's items were ticked proven while parts of their wording were unmet. The plan's Review and
// Deslop now records in Progress, under ## Item coverage, what checks each part of every item, and Vibe64 refuses to
// complete the plan while an item has no line there. Plan-writing guidance asks for items a test can check whole.

// Every item proven; a fenced example is no item.
const PLAN = "# Contact threads\n\n- [x] Store threads\n- [x] Replies join their thread\n- [x] Old messages keep their thread\n\n" +
  "## Technical details\n\n```md\n- [ ] Example only\n```\n";
const COVERAGE_LINE = "- N: <each part of the item's wording> → <the test and assertion, or the by-hand proof, that checks it>";

async function fixture(t, text = PLAN) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "coverage-session";
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  await manageWorkPlan(context, { operation: "new", text }, "senior");
  const revisions = async () => {
    const plan = await readWorkPlan(context);
    return { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" };
  };
  return {
    context,
    progress: async (progressText) => manageWorkPlan(context, { operation: "progress-write", progressText, ...await revisions() }, "review"),
    complete: async () => manageWorkPlan(context, { operation: "complete", ...await revisions() }, "review"),
    status: async () => (await readWorkPlan(context)).status
  };
}

test("the plan's Review and Deslop can't complete a plan whose Progress has no Item coverage section, naming every item", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.complete(), (error) => {
    assert.equal(error.code, "vibe64_work_plan_coverage_missing");
    assert.match(error.message, /^Progress records no item coverage for items 1, 2, 3\. Under ## Item coverage in Progress, write one line for every item: /u);
    assert.ok(error.message.includes(COVERAGE_LINE), error.message);
    return true;
  });
  // Lines like the section's elsewhere in Progress are not it.
  await f.progress("# Progress\n\n## Review\n\n- 1: Store threads → tests/server/threads.test.js\n- 2: Replies → tests/server/threads.test.js\n" +
    "- 3: Old messages → tests/server/threads.test.js\n");
  await assert.rejects(f.complete(), { code: "vibe64_work_plan_coverage_missing", message: /for items 1, 2, 3\./u });
  assert.equal(await f.status(), "active");
});

test("a partial Item coverage section refuses completion, naming only the items it misses", async (t) => {
  const f = await fixture(t);
  await f.progress("# Progress\n\n## Item coverage\n\n- 1: threads are stored → threads.test.js “stores a thread”\n" +
    "- 2:\n- 3: old messages keep their thread → threads.test.js “reads a thread saved before replies”\n\n" +
    "## Deslop\n\n- 2: replies join → nothing, under another heading\n");
  await assert.rejects(f.complete(), (error) => {
    assert.equal(error.code, "vibe64_work_plan_coverage_missing");
    assert.match(error.message, /^Progress records no item coverage for item 2\. /u);
    return true;
  });
  assert.equal(await f.status(), "active");
});

test("an Item coverage line for every item lets the plan's Review and Deslop complete the plan", async (t) => {
  const f = await fixture(t);
  await f.progress("# Progress\n\nReview fixed nothing.\n\n## Item coverage\n\n- 1: threads are stored → threads.test.js “stores a thread”\n" +
    "- 2: replies join their thread → threads.test.js “a reply joins its thread”\n" +
    "### Older records\n- 3: old messages keep their thread → threads.test.js “reads a thread saved before replies”\n");
  assert.equal((await f.complete()).status, "completed");
});

test("a fenced # line inside the Item coverage section doesn't end it", async (t) => {
  const f = await fixture(t);
  await f.progress("# Progress\n\n## Item coverage\n\n- 1: threads are stored → threads.test.js “stores a thread”\n" +
    "```sh\n# run the threads tests\nnpm test -- tests/server/threads.test.js\n```\n" +
    "- 2: replies join their thread → threads.test.js “a reply joins its thread”\n" +
    "- 3: old messages keep their thread → threads.test.js “reads a thread saved before replies”\n");
  assert.equal((await f.complete()).status, "completed");
});

test("a fenced - N: line in the Item coverage section is no coverage, so completion is refused naming its item", async (t) => {
  const f = await fixture(t);
  await f.progress("# Progress\n\n## Item coverage\n\n- 1: threads are stored → threads.test.js “stores a thread”\n" +
    "~~~md\n- 2: replies join their thread → an example line, not a record\n~~~\n" +
    "- 3: old messages keep their thread → threads.test.js “reads a thread saved before replies”\n");
  await assert.rejects(f.complete(), (error) => {
    assert.equal(error.code, "vibe64_work_plan_coverage_missing");
    assert.match(error.message, /^Progress records no item coverage for item 2\. /u);
    assert.deepEqual(error.params.items, [2]);
    return true;
  });
  assert.equal(await f.status(), "active");
});

// 24 Dec 2026: a pass's plan holds only its work (its batches and fixes) and its files are its ledger's, so a plan that
// still has a `Deep run:` line is no exception: its items need their coverage like any plan's.
test("a plan with a Deep run: line needs its Item coverage like any plan: no parts are proven by reads any more", async (t) => {
  const f = await fixture(t, "# Security pass\n\nDeep run: Make the app secure.\n\n- [x] Part 1: server\n  Files: `src/server/`\n" +
    "- [x] Part 2: client\n  Files: `src/client/`\n");
  await assert.rejects(f.complete(), { code: "vibe64_work_plan_coverage_missing" });
  await f.progress("# Progress\n\n## Item coverage\n\n- 1: the server → read whole by its batch\n- 2: the client → read whole by its batch\n");
  assert.equal((await f.complete()).status, "completed");
});

test("the plan's Review and Deslop is told to write the Item coverage line for every item and to fix a part nothing checks", () => {
  for (const fullTestSuite of [true, false]) {
    const message = assistantPlanReviewMessage({ fullTestSuite });
    assert.ok(message.includes(`In Progress, under ## Item coverage, write for every item one line: ${COVERAGE_LINE}.`), `fullTestSuite: ${fullTestSuite}`);
    assert.match(message, /A part no test or proof checks is a defect: fix it \(write the test, run the item's check\) before completing/u);
  }
});

test("plan-writing guidance asks for one checkable behaviour per item and tests of stored data shaped as earlier releases stored it", () => {
  const guidance = workPlanInstructions();
  assert.ok(guidance.includes("Give each item one behaviour a test can check whole; split an item whose parts need different tests."));
  assert.ok(guidance.includes("A test of code that reads stored records or definitions includes ones shaped as earlier releases stored them " +
    "(older labels, missing newer fields)."));
});
