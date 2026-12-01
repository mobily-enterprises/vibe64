import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import {
  end, finish, implement, implementAndReview, noticeTexts, passDone, planChecked, planHistory, planWith, request, requestOf,
  tickItems, tickPass, tickReview
} from "../fixtures/assistantPlanFlow.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

// What goes on from a plan has one owner (continuePlanPasses): the end of a pass's turn, the person's Continue of a
// request waiting at one of the plan's steps, and a new message's plan Continue all decide what comes next through it,
// so none of them disagrees. The owner's screen of 1 Dec, 7:24 AM: their Senior chat's last pass, Deslop, had ticked its
// item, the person steered a question into its turn (a steer makes a reported outcome stale), and the turn that
// answered it ended without reporting again. The chat said "Deslop waits for you", and Continue was refused: "This
// plan has no pass left to run. Open the plan to check it.", so nothing could finish the plan.

const NO_OUTCOME = "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it.";
const PASSES = ["Security pass: whole app", "Deslop: whole app"];
const idle = async () => ({ turn: { active: false } });

/** The person steers a question into the request's running turn, which takes it: its reported outcome is stale. */
async function steerIn(f, message = "Why did the header change?") {
  const { turnId } = f.state();
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  try {
    await f.service.send("session-1", { messageId: `steer-${f.sends.length}`, message, submissionKind: "steer" }, f.context);
  } finally {
    f.agent.sessionState = idle;
  }
  assert.equal(f.state().turnId, turnId, "the steer joined the running turn");
}

/** The turn that answered the steer ends without reporting again: the request waits for the person's Continue. */
async function answeredAndEnded(f) {
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().error, f.state().outcome],
    ["waiting", "pending", NO_OUTCOME, undefined], "the turn's end waits for Continue");
  assert.ok(f.state().followup, "its step is prepared for Continue");
}

/** The person stops the running pass: it waits, paused, for Continue. */
async function stopped(f) {
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().stopped], ["waiting", true]);
}

/** The request's own Continue, as the chat's next step sends it, or the plan's Continue, as Colleague may. */
const continueAs = (f, how) => how === "retry"
  ? f.service.send("session-1", { messageId: f.state().messageId, message: f.state().input.message, reviewAction: "retry" }, f.context)
  : f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan's passes.", passAction: "continue", submissionKind: "send" }, f.context);

/**
 * A chat at its plan's passes, the pass running now: Auto's Junior built the plan and Senior reviewed it, or a Senior
 * chat built and reviewed its own (the owner's).
 */
async function atPasses(t, mode, passes, onPlanCompleted) {
  const f = await fixture(t, { mode }, { readyPlan: false, source: true, onPlanCompleted });
  if (mode === "auto") {
    await implementAndReview(f, passes);
  } else {
    await publishPlanFixture(f.context, planWith(passes));
    await f.service.send("session-1", request, f.context);
    await f.source.commit("Required-name validation");
    await tickItems(f, "senior");
    await finish(f, "complete");
  }
  assert.deepEqual([f.state().stage, f.state().status, f.state().pass.item], ["pass", "working", passes[0]]);
  return f;
}

/** What finishing the plan left: the request, the plan, its history, the saves and the chat's notices since `from`. */
async function finishedPlan(f, saves, from) {
  return {
    status: f.state().status,
    wholeChecks: f.state().wholeChecks,
    followup: f.state().followup,
    error: f.state().error,
    plan: await readWorkPlan(f.context),
    history: (await planHistory(f)).map(({ status }) => status),
    saves: saves.length,
    notices: noticeTexts(f).slice(from)
  };
}

/** How the plan's last pass finishes it when it reports complete and ends: completed, archived, saved, checks asked. */
async function lastPassFinished(t, mode) {
  const saves = [];
  const done = await atPasses(t, mode, PASSES, async () => { saves.push(1); return "Saved automatically."; });
  await passDone(done);
  assert.equal(done.state().pass.id, "deslop");
  const from = noticeTexts(done).length;
  await passDone(done);
  const finished = await finishedPlan(done, saves, from);
  assert.equal(finished.status, "complete");
  assert.deepEqual(finished.history, ["completed"]);
  return finished;
}

// One rule for a turn that ends without a confirmed outcome: when the plan shows its step done, the plan moves on as a
// reported completion would. A pass's step is done once its own Passes item is ticked.
for (const mode of ["senior", "auto"]) {
  test(`${mode}: the last pass ticked its item and reported complete, then a steer made that stale: its turn's end finishes the plan by itself`, async (t) => {
    const expected = await lastPassFinished(t, mode);
    const saves = [];
    const f = await atPasses(t, mode, PASSES, async () => { saves.push(1); return "Saved automatically."; });
    await passDone(f);
    await tickPass(f);
    await reportOutcome(f, "complete", { involved: true });
    await steerIn(f);
    const sent = f.sends.length;
    const from = noticeTexts(f).length;
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.sends.length, sent, "no pass runs again, and nothing else is sent");
    assert.deepEqual(await finishedPlan(f, saves, from), expected);
  });
}

test("a pass that ticked its item and ended without reporting starts the plan's next pass by itself", async (t) => {
  const f = await atPasses(t, "auto", PASSES);
  const running = f.state();
  await tickPass(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.at(-1).input.genesisTask, "deslop");
  assert.deepEqual([f.state().messageId, f.state().stage, f.state().pass.item, f.state().status],
    [running.messageId, "pass", "Deslop: whole app", "working"]);
  assert.deepEqual(noticeTexts(f).filter((text) => text.startsWith("Deslop started")), ["Deslop started: the plan's next pass (Deslop: whole app)"]);
});

for (const mode of ["senior", "auto"]) for (const how of ["retry", "the plan's Continue"]) {
  test(`${mode}: ${how} at a stopped pass whose plan has every pass ticked finishes the plan as that pass's own end does, never refused`, async (t) => {
    const expected = await lastPassFinished(t, mode);
    const saves = [];
    const f = await atPasses(t, mode, PASSES, async () => { saves.push(1); return "Saved automatically."; });
    await passDone(f);
    await tickPass(f);
    await stopped(f);
    assert.equal(f.state().pass.id, "deslop");
    const sent = f.sends.length;
    const from = noticeTexts(f).length;
    const answer = await continueAs(f, how);
    assert.deepEqual([answer.ok, answer.delivered, answer.status], [true, false, "complete"]);
    assert.equal(f.sends.length, sent, "no pass runs again, and nothing else is sent");
    assert.deepEqual(await finishedPlan(f, saves, from), expected);
  });
}

for (const mode of ["senior", "auto"]) {
  test(`${mode}: the plan's Continue with no request waiting, at a plan whose every pass is ticked, finishes it under a request completed at once`, async (t) => {
    const expected = await lastPassFinished(t, mode);
    const saves = [];
    const f = await fixture(t, { mode }, { readyPlan: false, source: true, onPlanCompleted: async () => { saves.push(1); return "Saved automatically."; } });
    await publishPlanFixture(f.context, planWith(PASSES).replace("- [~] Required-name", "- [x] Required-name").replaceAll("- [ ] ", "- [x] "));
    const answer = await continueAs(f, "the plan's Continue");
    assert.deepEqual([answer.ok, answer.delivered, answer.status], [true, false, "complete"]);
    assert.equal(f.sends.length, 0, "no AI turn");
    assert.equal(f.state().messageId, "continue-1");
    assert.deepEqual(await finishedPlan(f, saves, 0), expected);
  });
}

test("Continue at a stopped pass that ticked its item runs the plan's next pass in the same request, as the turn's end would have", async (t) => {
  const f = await atPasses(t, "auto", PASSES);
  const waiting = f.state();
  await tickPass(f);
  await stopped(f);
  await continueAs(f, "retry");
  assert.equal(f.sends.at(-1).input.genesisTask, "deslop");
  assert.equal(requestOf(f.sends.at(-1)), "Deslop the whole app.");
  assert.deepEqual([f.state().messageId, f.state().stage, f.state().pass.item, f.state().status],
    [waiting.messageId, "pass", "Deslop: whole app", "working"]);
  assert.deepEqual(noticeTexts(f).filter((text) => text.startsWith("Deslop started")), ["Deslop started: the plan's next pass (Deslop: whole app)"]);
});

test("a pass whose item is not ticked waits for Continue at its turn's end, and Continue runs the plan's first pass again", async (t) => {
  const f = await atPasses(t, "auto", PASSES);
  const waiting = f.state();
  await steerIn(f);
  await answeredAndEnded(f);
  await continueAs(f, "retry");
  assert.equal(f.sends.at(-1).input.genesisTask, "security-pass");
  assert.deepEqual([f.state().messageId, f.state().stage, f.state().pass.item, f.state().status],
    [waiting.messageId, "pass", "Security pass: whole app", "working"]);
  assert.equal(noticeTexts(f).filter((text) => text.startsWith("Security pass started")).length, 1, "the pass's start is announced once");
});

// A steer makes the outcome its turn reported stale (joinSteering), whatever the step: the turn's end then waits, and
// the person's Continue goes on with that step, never refused, unless Vibe64 moves the plan on by itself.
test("a steer after Auto's implementation reported it continues: Continue goes on with the implementation", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, planWith(["Deslop: whole app"]).replace("- [~] Required-name", "- [ ] Required-name"));
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "continue", { involved: true });
  await steerIn(f);
  await answeredAndEnded(f);
  const sent = f.sends.length;
  await continueAs(f, "retry");
  assert.equal(f.sends.length, sent + 1);
  assert.equal(f.sends.at(-1).input.displayMessage, "Continue implementation.");
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);
});

test("a steer after Auto's implementation handed off its built plan: the turn's end starts Senior's review by itself", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, planWith(["Deslop: whole app"]));
  await f.service.send("session-1", request, f.context);
  await f.source.commit("Required-name validation");
  await planChecked(f);
  await reportOutcome(f, "handoff", { involved: true });
  await steerIn(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().stage, f.state().status], ["review", "working"]);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId);
});

test("a steer after Senior's review of the plan reported complete: Continue goes on with that review", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f, ["Review: the plan's changes", "Deslop: whole app"]);
  await tickItems(f);
  await tickReview(f);
  await reportOutcome(f, "complete", { involved: true });
  await steerIn(f);
  await answeredAndEnded(f);
  const sent = f.sends.length;
  await continueAs(f, "retry");
  assert.equal(f.sends.length, sent + 1);
  // Its Review item is ticked, so the review goes on alone.
  assert.equal(f.sends.at(-1).input.displayMessage, "Senior reviews the plan.");
  assert.deepEqual([f.state().stage, f.state().status], ["review", "working"]);
});
