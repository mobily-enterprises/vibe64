import assert from "node:assert/strict";
import test from "node:test";
import { readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { ASSISTANT_FULL_TEST_SUITE_MESSAGE, CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { agentMessageActionInputValidator, agentMessageInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import { completePlan, finish, implement, planWith, tickItems } from "../fixtures/assistantPlanFlow.js";

// Item 18 (8 Dec 2026): Run on the full test suite's reminder sends one Main chat request on Senior that runs the
// project's whole Verification once and reports it, fixing nothing. It is refused while the plan's own suite runs, and
// wherever a plan's rules refuse a whole run (planItemChecks.js wholeCheckRefusal).

const run = (messageId = "suite-1") => ({ messageId, message: "Run the full test suite", fullTestSuite: true, submissionKind: "send" });
// The person pressed Run: the refusal speaks to them, never with the AI's plan-check instructions (8 Dec 2026 review).
const WHOLE_RUN_REFUSED = "This chat's plan is still being built: run the full test suite once its items are built, or after it ends.";
const PASSED = { command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" };

/** A host's check runner whose whole run waits until the test answers it. */
function heldRunner() {
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  return {
    started: started.promise,
    answer: (value) => answer.resolve(value),
    async runWhole() {
      started.resolve();
      return answer.promise;
    },
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: null, exit: 0, runId: "named-1", failedFiles: [] })
  };
}

test("with no plan, Run goes to Senior in its own request with the full test suite's message, in an Auto chat too", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  const sent = await f.service.send("session-1", run(), f.context);
  assert.equal(sent.delivered, true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].selection.modelId, f.assignments.senior.modelId, "Senior runs it");
  assert.equal(f.router.classifyInputs.length, 0, "Router never classifies it");
  assert.ok(f.sends[0].input.message.endsWith(`\n\n${ASSISTANT_FULL_TEST_SUITE_MESSAGE}`), f.sends[0].input.message);
  const state = f.state();
  assert.equal(state.resolvedMode, "senior");
  assert.equal(state.reviewsPlan, false, "it never reports a plan finished");
  assert.equal(state.input.fullTestSuite, true, "the request keeps what it is");
  assert.equal(state.input.displayMessage, "Run the full test suite", "the chat shows the person's words");
  assert.equal(await readPlanState(f.context), null, "no plan state is recorded");
});

test("the send route and action take fullTestSuite, which the reminder's Run sends", async () => {
  const { messageId: _id, ...body } = run();
  for (const [name, validated] of [
    ["route", await agentMessageInputValidator.schema.patch(body)],
    ["action", await agentMessageActionInputValidator.schema.create({ sessionId: "session-1", ...body })]
  ]) {
    assert.deepEqual(validated.errors, {}, name);
    assert.equal(validated.validatedObject.fullTestSuite, true, name);
  }
});

test("the full test suite's message checks the environment first, fixes nothing and names no host's commands", () => {
  assert.ok(ASSISTANT_FULL_TEST_SUITE_MESSAGE.startsWith("Run the project's full test suite once on the current code: each entry of its " +
    "Verification once, every entry even after one fails, as this host's guidance says to run checks."));
  assert.ok(ASSISTANT_FULL_TEST_SUITE_MESSAGE.includes(CHECK_ENVIRONMENT_FIRST));
  assert.match(ASSISTANT_FULL_TEST_SUITE_MESSAGE, /Fix nothing\. Report each part, pass or fail with counts, and each failing part's first error lines\./u);
  assert.doesNotMatch(ASSISTANT_FULL_TEST_SUITE_MESSAGE.replace(CHECK_ENVIRONMENT_FIRST, ""), /vibe64-helper|npm |npx /u);
});

// W34, 29 Dec 2026: a saved plan nobody started made every turn "a plan's turn", and a bug fix beside it could not run
// its lint. Only a plan being built refuses a whole run.
test("Run goes ahead beside a saved plan that hasn't started, and starts nothing of the plan", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  // An item not yet built and no state recorded: the plan is saved, not started.
  await publishPlanFixture(f.context, planWith().replace("- [x] Required-name", "- [ ] Required-name"));
  assert.equal(await readPlanState(f.context), null);
  const sent = await f.service.send("session-1", run(), f.context);
  assert.equal(sent.delivered, true);
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0].input.message.endsWith(`\n\n${ASSISTANT_FULL_TEST_SUITE_MESSAGE}`), f.sends[0].input.message);
  assert.equal(await readPlanState(f.context), null, "the plan is still not started");
});

test("Run is refused while the plan builds, with the plan's reason, and the plan goes on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  assert.equal((await readPlanState(f.context))?.phase, "building");
  const sends = f.sends.length;
  await assert.rejects(f.service.send("session-1", run(), f.context), {
    code: "vibe64_assistant_routing_full_test_suite_refused", delivery: "not-sent", message: WHOLE_RUN_REFUSED
  });
  assert.equal(f.sends.length, sends);
  const record = await readPlanState(f.context);
  assert.deepEqual([record?.on, record?.phase, record?.waiting], [true, "building", undefined], "the plan goes on, waiting for nobody");
});

test("Run is refused while the plan's own full test suite runs, and that check runs on", async (t) => {
  const runner = heldRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  // The Review and Deslop's end starts the final check, and ends once the check does.
  const checking = finish(f, "complete");
  // The held check ends however the test does; routing's close waits for it.
  t.after(async () => {
    runner.answer(PASSED);
    await checking;
    await f.service.close();
  });
  await runner.started;
  assert.equal((await readPlanState(f.context))?.phase, "checking");
  const sends = f.sends.length;
  await assert.rejects(f.service.send("session-1", run(), f.context), {
    code: "vibe64_assistant_routing_plan_running", delivery: "not-sent",
    message: "The plan is waiting on background commands (its full test suite): run the full test suite once it stops."
  });
  assert.equal(f.sends.length, sends);
  const record = await readPlanState(f.context);
  assert.deepEqual([record?.on, record?.phase, record?.waiting], [true, "checking", undefined], "the check goes on");
});
