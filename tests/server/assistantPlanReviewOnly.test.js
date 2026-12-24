import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import {
  completePlan, end, finish, implement, implementAndReview, noticeTexts, planHistory, planWith, request, requestOf, tickItems, writePlan, startPlan } from "../fixtures/assistantPlanFlow.js";
import { manageWorkPlan, readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState, planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { afterPlanBase, rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { conversationActorMetadata, conversationReviewActorMetadata } from "../../packages/vibe64-terminals/src/server/conversationActor.js";

// A plan's one automatic step: its implementing turn reports it finished, the server checks every item is proven, and
// one Senior turn reviews and deslops the plan's changes and completes it. Nothing else starts at a turn's end: no plan
// check, no review of an unfinished plan, no pass, and nothing decided again at a later turn's end.

/** A plan of three items, the first built. */
const openPlan = "Status: active\n# Threads\n\n- [~] Store threads\n- [ ] Replies join\n- [ ] Old messages\n\n## Technical details\nUse Redis.\n";
// Every item built and proven: only proven items go to Review and Deslop.
const provenPlan = (text) => text.replace(/- \[[ ~]\]/gu, "- [x]");
const reviewSends = (f) => f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.");
// The person's message at a plan waiting for them (shared/planState.js): it carries the plan on as its next turn.
const goOn = (messageId = "next-1") => ({ messageId, message: "Go on.", submissionKind: "send" });
// The person's Resume of a paused plan.
const resume = (messageId = "resume-1") => ({ messageId, message: "Resume", planAction: "resume", submissionKind: "send" });
// Where the plan's record leaves it: working, checking, waiting or paused (planRunState).
const planState = async (f) => planRunState(await readPlanState(f.context));

test("a plan its implementing turn reports finished gets one Review and Deslop on Senior, with Genesis's two requests last, which completes it", async (t) => {
  const saves = [];
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true, onPlanCompleted: async () => {
    saves.push((await planHistory(f)).length);
    return "Saved.";
  } });
  await implement(f);
  assert.equal(f.sends.length, 2, "the finish report starts exactly one more turn");
  const review = f.sends[1];
  assert.equal(review.selection.modelId, f.assignments.senior.modelId, "Senior runs it");
  assert.equal(review.input.displayMessage, "Senior reviews and deslops the plan's changes.");
  assert.equal(review.input.genesisTask, "review");
  assert.equal(review.trigger, "follow-up:plan-review", "the session timeline names the step that started it");
  const base = await afterPlanBase(f.context.session);
  const paragraphs = review.input.message.split("\n\n");
  assert.equal(paragraphs.at(-2), `Review: the changes since base commit ${base}, judged against the whole app.`);
  assert.equal(requestOf(review), `Deslop: the changes since base commit ${base}, judged against the whole app.`);
  assert.match(review.input.message, /The plan's Review and Deslop/u);
  assert.doesNotMatch(review.input.message, /Passes item|plan's passes/u, "the plan runs no passes");
  // Done needs the plan completed: every item proven, then completed with the plan helper.
  await tickItems(f);
  await assert.rejects(reportOutcome(f, "complete", { involved: true }), { code: "vibe64_assistant_workflow_plan_incomplete" });
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(f.sends.length, 2, "nothing runs after it");
  assert.equal(await readWorkPlan(f.context), null, "the completed plan is archived");
  assert.deepEqual(saves, [1], "saved once, after the archive");
  assert.equal(f.state().wholeChecks, undefined, "nothing asks the person after it");
  assert.ok(!noticeTexts(f).some((text) => /full test suite/u.test(text)));
});

// Inside a running Master pass, a pass plan's Review and Deslop is Genesis's one review of the run's changes, diff by
// diff: no Deslop request and no promise to save, and its completion saves nothing, since Save waits for the Master
// pass's end. Its final check follows the chat's "Run full test suite after plan" switch, as for any plan (the owner,
// 23 Dec 2026: no special case for the Master pass).
test("inside a running Master pass, a pass plan's Review and Deslop is one diff review, its final check follows the chat's switch, and it saves nothing", async (t) => {
  const saves = [];
  const checks = [];
  const checkRunner = {
    runWhole: async () => { checks.push("whole"); return { command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" }; },
    runNamedFiles: async ({ runArgv }) => { checks.push("named"); return { command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" }; }
  };
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true, checkRunner, onPlanCompleted: async () => {
    saves.push("saved");
    return "Saved.";
  } });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await f.source.commit("Required-name validation");
  // The request is the Master pass's, still running (masterPassRecord.js runningMasterPass).
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), task: "master-pass" });
  await finish(f, "handoff");
  const review = f.sends.at(-1);
  const base = await afterPlanBase(f.context.session);
  assert.equal(requestOf(review), "The run's own changes are checked by one review: every change since the commit the run " +
    `started from, diff by diff. That commit is ${base}: start from git diff ${base}.`);
  assert.doesNotMatch(review.input.message, /Deslop: the changes since/u, "no Deslop request");
  assert.doesNotMatch(review.input.message, /Review: the changes since/u, "no separate Review request");
  assert.doesNotMatch(review.input.message, /saves the work|Whether to save/u, "no line about saving");
  // Sent as Genesis's review task, the turn commits its own fixes as the pass's deep run does: nothing is left for a
  // Save, which waits for the Master pass's end.
  assert.ok(review.input.message.includes("Commit your own fixes as this pass's deep run says, in small commits; " +
    "leave none uncommitted. Never push or deploy."), "the review commits its own fixes");
  assert.match(review.input.message, /Vibe64 runs them once after this turn, as the plan's final check/u, "the switch is on: its final check runs");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the completed plan is archived");
  assert.deepEqual(checks, ["whole"], "the chat's switch is on, so the plan's final check runs, as for any plan");
  assert.deepEqual(saves, [], "no automatic save inside the Master pass");
});

// Item 9: the same switch off. Inside a running Master pass, a pass plan's Review and Deslop promises no final check,
// none runs (a host without a quick check), and the plan is Done without it, saving nothing.
test("inside a running Master pass with the chat's full test suite off, a pass plan's Review and Deslop runs no final check", async (t) => {
  const saves = [];
  const checks = [];
  const checkRunner = {
    runWhole: async () => { checks.push("whole"); return { command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" }; },
    runNamedFiles: async ({ runArgv }) => { checks.push("named"); return { command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" }; }
  };
  const f = await fixture(t, { mode: "auto", fullTestSuite: false }, { readyPlan: false, source: true, checkRunner, onPlanCompleted: async () => {
    saves.push("saved");
    return "Saved.";
  } });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await f.source.commit("Required-name validation");
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), task: "master-pass" });
  await finish(f, "handoff");
  const review = f.sends.at(-1);
  assert.equal(review.input.genesisTask, "review");
  assert.doesNotMatch(review.input.message, /as the plan's final check/u, "the switch is off: no final check is promised");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the completed plan is archived");
  assert.deepEqual(checks, [], "the chat's switch is off, so no final check runs");
  assert.ok(noticeTexts(f).includes("The full test suite is off for this chat: the plan is Done without it."));
  assert.deepEqual(saves, [], "no automatic save inside the Master pass");
});

// 11 Dec 2026: the owner saw "Why couldn't the final check run?" in their own bubble and asked who wrote it. A message
// Vibe64 sends the AI by itself is sent as Vibe64's (the chat shows it as Vibe64's row); the person's own stays theirs.
test("a follow-up Vibe64 sends by itself is sent as Vibe64's, the person's own message as theirs", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  const [own, review] = f.sends;
  assert.notEqual(own.input.turnMetadata?.actorId, "app", "the person's request is theirs");
  assert.deepEqual([review.input.turnMetadata.actorId, review.input.turnMetadata.actorDisplayName], ["app", "Vibe64"]);
  // However the chat entry's sender is reckoned from the person who sent the request, Vibe64's mark stands.
  const person = await conversationActorMetadata({ vibe64User: { username: "kim", displayName: "Kim" } });
  assert.deepEqual({ ...person, ...conversationReviewActorMetadata({ actorId: "app" }) }, { actorId: "app", actorDisplayName: "Vibe64" });
  assert.deepEqual({ ...person, ...conversationReviewActorMetadata({}) }, person);
});

// 19 Dec 2026: the person's answers to a waiting plan's questions carried the plan on into its Review and Deslop, and the
// chat showed them as Vibe64's Status row: every turn routed as a review was reckoned the app's. A review is Vibe64's only
// when Vibe64 sent it (its actorId "app"); the person's own message that a review runs on stays theirs.
test("the person's own message that a plan's review runs on stays theirs", async () => {
  const person = await conversationActorMetadata({ vibe64User: { username: "kim", displayName: "Kim" } });
  const review = { assistantRouting: { requestedMode: "senior", resolvedMode: "review", reason: "review", parentMessageId: "" } };
  assert.deepEqual({ ...person, ...conversationReviewActorMetadata(review) }, person);
  assert.deepEqual(conversationReviewActorMetadata({ ...review, actorId: "app" }), { actorId: "app", actorDisplayName: "Vibe64" });
});

test("a finish report while an item is still - [ ] is refused in every mode, and nothing starts", async (t) => {
  for (const mode of ["auto", "senior", "junior"]) {
    const f = await fixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(f.context, openPlan);
    await f.service.send("session-1", request, f.context);
    // Asked to build it, the turn starts the plan (plan start): a finish report is the plan's once it has started.
    await startPlan(f);
    await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
      assert.equal(error.code, "vibe64_assistant_workflow_plan_items_open", mode);
      assert.match(error.message, /1 of 3 built, 0 proven\. Still - \[ \]: item 2, “Replies join”, and item 3, “Old messages”\. Built, not yet proven: item 1, “Store threads”\./u);
      return true;
    });
    // complete is the finish report from any turn implementing its plan, at any level (the owner, 22 Dec 2026), and is
    // refused the same way while an item is open.
    await assert.rejects(reportOutcome(f, "complete", { involved: true }), { code: "vibe64_assistant_workflow_plan_items_open" }, `${mode} complete`);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.sends.length, 1, `${mode}: nothing starts after a refused report`);
  }
});

test("a Junior chat's finished plan goes to the Review and Deslop on Senior, and only that turn may complete the plan", async (t) => {
  const f = await fixture(t, { mode: "junior" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await assert.rejects(completePlan(f, "junior"), { code: "vibe64_work_plan_review_completes" });
  await assert.rejects(completePlan(f, "senior"), { code: "vibe64_work_plan_review_completes" });
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.length], ["review", true, 2]);
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
});

test("a lesson's Auto plan reported finished never starts its Review and Deslop by itself: the plan waits for the learner there", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  // A lesson's runtime is bound to its learner's attempt: Deslop never rewrites a learner's code by itself.
  f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  assert.equal(f.state().reviewsPlan, false);
  await finish(f, "handoff");
  assert.equal(f.sends.length, 1, "nothing starts at the turn's end");
  assert.equal(await planState(f), "waiting");
  const { waiting } = await readPlanState(f.context);
  assert.equal(waiting.why, "its Review and Deslop needs your message to start");
  assert.match(waiting.message, /doesn't start by itself in this chat: your next message starts it/u);
  // The way on is the one every chat has (7 Dec 2026: a lesson's stopped plan had none): the learner's next message
  // starts it, on Senior, and nothing else does.
  await f.service.send("session-1", goOn(), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.length], ["review", true, 2]);
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
  assert.equal(await planState(f), "working");
  // Outside Auto, a lesson's plan is implemented too (the owner, 23 Dec 2026): the learner's message there carries it on.
  const g = await fixture(t, { mode: "junior" }, { readyPlan: false });
  g.context.runtime.learningScope = f.context.runtime.learningScope;
  await publishPlanFixture(g.context, openPlan);
  await writePlanState(g.context, { on: true, phase: "building",
    waiting: planWaiting({ kind: "ended", why: "you stopped the AI's turn", message: "Stopped at your request." }) });
  await g.service.send("session-1", goOn(), g.context);
  assert.deepEqual([g.state().stage, g.state().resolvedMode, g.state().reviewsPlan, g.sends.length], ["implementation", "junior", false, 1]);
});

test("a built plan's request that is not about the plan (no plan revisions reported) starts nothing at the turn's end", async (t) => {
  for (const mode of ["auto", "senior"]) {
    const f = await fixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(f.context, planWith());
    await f.service.send("session-1", { ...request, message: "Fix the footer's typo." }, f.context);
    await finish(f, "handoff", { involved: false });
    assert.deepEqual([f.state().status, f.sends.length], ["complete", 1], mode);
    assert.equal(f.passReads.count, 0, `${mode}: an ordinary message never reads Genesis's pass list`);
  }
});

test("a turn outside a plan, a plan's ticks or edits without a finish report, and a plain answer start nothing at the turn's end", async (t) => {
  // No plan at all: the work ends with its turn.
  const none = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await none.service.send("session-1", request, none.context);
  await none.service.afterTurn("session-1", end(none.state()), none.context);
  assert.equal(none.sends.length, 1);
  // A built plan whose turn reported nothing (it ticked the last item and ended): no review starts by itself.
  const quiet = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(quiet.context, openPlan);
  await quiet.service.send("session-1", request, quiet.context);
  await writePlan(quiet, provenPlan, "senior");
  await quiet.service.afterTurn("session-1", end(quiet.state()), quiet.context);
  assert.equal(quiet.sends.length, 1, "ticks alone start nothing");
  // Auto's implementation that reports continue on an unfinished plan goes on with the same request, never a review.
  const auto = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(auto.context, openPlan);
  await auto.service.send("session-1", request, auto.context);
  await finish(auto, "continue");
  assert.equal(auto.state().stage, "implementation");
  assert.equal(reviewSends(auto).length, 0);
});

/** The person steers a message into the request's running turn, which takes it: the outcome it reported stands. */
async function steerIn(f, message = "Also handle edits.") {
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  try {
    await f.service.send("session-1", { messageId: `steer-${f.sends.length}`, message, submissionKind: "steer" }, f.context);
  } finally {
    f.agent.sessionState = native;
  }
  assert.equal(f.state().turnId, turnId, "the steer joined the running turn");
  assert.equal(f.state().outcome?.turnId, turnId, "its reported outcome stands until the AI reports again");
}

test("a steer during an unfinished plan never starts the review, at that turn's end or any later one", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, openPlan);
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await reportOutcome(f, "continue", { involved: true });
  // The person steers the running turn, and the turn ends without reporting again.
  await steerIn(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(reviewSends(f).length, 0, "no review at the steered turn's end");
  // Every item built meanwhile, by another turn that reports nothing, and that turn ends too: still no review.
  await writePlan(f, provenPlan, "junior");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  await f.service.afterTurn("session-1", end({ turnId: "another-turn" }), f.context);
  assert.equal(reviewSends(f).length, 0, "nothing is decided again at a later turn's end");
  // That turn reported nothing: nothing moves (the owner, 22 Dec 2026), and the person reads that the AI stopped.
  assert.deepEqual([await planState(f), requestView(f.state())], ["working", "unreported"]);
});

// Item 32, 8 Dec 2026: a message sent between the plan's turns (its implementing turn has reported and ended, and its
// next turn is not prepared yet) never stops the plan: it joins that next turn, the Review and Deslop here.
test("a message between the plan's turns joins its Review and Deslop as accepted steering; the plan builds on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await reportOutcome(f, "handoff", { involved: true });
  await f.service.send("session-1", { messageId: "between-1", message: "Also check the surname.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 1, "no request of its own");
  assert.equal(await planState(f), "working");
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "request-1", text: "Execute the plan" },
    assistant: { text: "Done." }, messages: [{ role: "assistant", text: "Done." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(reviewSends(f).length, 1, "the Review and Deslop starts as it would have");
  assert.match(reviewSends(f)[0].input.message,
    /Accepted steering: \[\{"messageId":"between-1","text":"Also check the surname\."\}\]/u);
  assert.equal(await planState(f), "working");
});

// The plan's review, second round (23 Dec 2026): a Review and Deslop that reports continue hears only to continue from
// where it stopped, but a message that joined between its turns still reaches it, as accepted steering.
test("a message between two Review and Deslop turns reaches the next one beside its continue", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f);
  assert.equal(reviewSends(f).length, 1);
  await reportOutcome(f, "continue", { involved: true });
  await f.service.send("session-1", { messageId: "between-1", message: "Also check the surname.", submissionKind: "send" }, f.context);
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId, text: "Review" },
    assistant: { text: "Half reviewed." }, messages: [{ role: "assistant", text: "Half reviewed." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const next = f.sends.at(-1).input.message;
  assert.equal(f.sends.length, 3, "the review goes on in one more turn");
  assert.match(next, /Continue the plan's Review and Deslop from where it stopped\./u);
  assert.match(next, /Accepted steering: \[\{"messageId":"between-1","text":"Also check the surname\."\}\]/u);
});

// Item 10: a Review and Deslop the person's Continue carries on (its turn ended without saying where it got) hears
// only to continue from where it stopped, never the whole brief again, and keeps the record of when it was sent.
test("the person's Continue of a Review and Deslop sends only “continue” and keeps its record of being sent", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f);
  assert.equal(reviewSends(f).length, 1);
  const marker = f.metadata.plan_review_commit;
  assert.match(marker, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, "the review is recorded as sent, with no snapshot of the working tree");
  // The review edits a file, then its turn ends without a report.
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { reviewed: true };\n");
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId, text: "Review" },
    assistant: { text: "Half reviewed." }, messages: [{ role: "assistant", text: "Half reviewed." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(requestView(f.state()), "unreported", "the turn ended without saying where it got");
  await f.service.send("session-1", { messageId: f.state().messageId, reviewAction: "retry" }, f.context);
  assert.equal(f.sends.length, 3, "Continue sends one more turn");
  const continued = f.sends.at(-1).input.message;
  assert.match(continued, /(?:^|\n\n)Continue the plan's Review and Deslop from where it stopped\.$/u);
  assert.doesNotMatch(continued, /Original request:|Review: the changes since|Deslop: the changes since/u, "never the whole brief again");
  assert.equal(f.metadata.plan_review_commit, marker, "it is not sent again");
});

// Item 31 (8 Dec 2026, the owner: "A plan continues when a person speaks"): until then the steer's turn end stopped
// the plan and waited for its Continue. The AI's report stands until it reports again (one truth, 22 Dec 2026), so a
// finish report the person steered after starts the Review and Deslop at the turn's end, with the steer in it.
test("a steer after a finish report keeps it: the turn's end starts the Review and Deslop, which reads the steer", async (t) => {
  for (const mode of ["auto", "senior"]) {
    const f = await fixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(f.context, planWith());
    await f.service.send("session-1", request, f.context);
    await startPlan(f);
    await reportOutcome(f, "handoff", { involved: true });
    await steerIn(f, "Wait, also check the surname.");
    const sent = f.sends.length;
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    await f.service.afterTurn("session-1", end({ turnId: "another-turn" }), f.context);
    assert.equal(f.sends.length, sent + 1, `${mode}: one Review and Deslop`);
    assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask, f.sends.at(-1).selection.modelId],
      ["review", true, "review", f.assignments.senior.modelId], mode);
    assert.match(f.sends.at(-1).input.message, /Wait, also check the surname\./u, mode);
    assert.equal(await planState(f), "working", mode);
  }
});

// 11 Dec 2026, public's "general": the Review and Deslop completed the plan and reported, then the person asked "Are you
// doing anything right now?" into its still-open turn (a background command of the AI held it), which made the report
// stale; the turn's end ran the review again. The plan's own state decides: completed, its final check runs.
test("a Review and Deslop that completed the plan with its final reply goes to the final check, even when a message made its report stale", async (t) => {
  for (const steered of [false, true]) {
    const saves = [];
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, onPlanCompleted: async () => {
      saves.push(1);
      return "Saved.";
    } });
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    await reportOutcome(f, "complete", { involved: true });
    if (steered) await steerIn(f, "Are you doing anything right now?");
    // The review's own reply is there, and the steer's answer after it.
    const own = { user: { messageId: f.state().followup.messageId, text: "Senior reviews and deslops the plan's changes." },
      assistant: { text: "The plan is complete." }, messages: [{ role: "assistant", text: "The plan is complete." }] };
    const answered = (f.state().steering || []).map(({ messageId }) => ({ user: { messageId, text: "Are you doing anything right now?" },
      assistant: { text: "No, I'm finished." }, messages: [{ role: "assistant", text: "No, I'm finished." }] }));
    f.context.runtime.store.readConversationTail = async () => [own, ...answered];
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    await f.service.afterTurn("session-1", end({ turnId: "another-turn" }), f.context);
    assert.equal(reviewSends(f).length, 1, `steered ${steered}: the review never runs again`);
    assert.equal(await readWorkPlan(f.context), null, `steered ${steered}: the completed plan is archived after its check`);
    assert.deepEqual(saves, [1], `steered ${steered}: saved once`);
  }
});

test("a finish report at the stall rule leaves the plan waiting, and the person's next message starts its Review and Deslop", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stalledTurns: 1 });
  await finish(f, "handoff", { progress: false });
  assert.equal(f.sends.length, 1, "nothing starts by itself");
  assert.equal((await readPlanState(f.context)).waiting.kind, "stalled");
  // The person's message costs no extra implementation turn: it starts the review, which leads with their words.
  await f.service.send("session-1", goOn(), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask], ["review", true, "review"]);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
  assert.match(f.sends[1].input.message, /\[Vibe64: The person's message comes first: answer it or do what it asks, then carry on with the plan\.\]\n\nGo on\./u);
});

test("the Review and Deslop's message covers the session's connected repositories, each named", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  const commit = "a".repeat(40);
  f.metadata.connected_copies = JSON.stringify(Object.fromEntries(["ui-kit", "billing"].map((name) => [name,
    { repository: `example/${name}`, branch: "main", path: `/work/connected/${name}`, baseCommit: commit, canonicalCommit: commit }])));
  await implement(f);
  const [review] = reviewSends(f);
  assert.match(review.input.message, /its connected repositories, this session's own copies at `\.\.\/connected\/ui-kit` and `\.\.\/connected\/billing`/u);
  assert.match(review.input.message, /Say in your final reply which repositories it covered\./u);
});

test("one finish report starts the review exactly once, however often its turn's end is seen", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  const reviewed = f.state();
  await f.service.afterTurn("session-1", end({ turnId: "turn-1" }), f.context);
  await f.service.afterTurn("session-1", end({ turnId: "turn-1" }), f.context);
  await f.service.reconcile("session-1", f.context);
  assert.equal(reviewSends(f).length, 1);
  assert.equal(f.state().turnId, reviewed.turnId);
});

/**
 * Auto's Junior reports the plan finished, then the server restarts before it sees the turn end: the next server's
 * recovery finds the turn ended, its finish report recorded, and decides the Review and Deslop no earlier server sent.
 * @param {{ tail?: object[], steering?: object[] }} [after] what the chat holds after the turn's own message and answer;
 *   steering: the request's accepted steering of that turn
 */
async function recoveredFinish(t, { tail = [], steering = [] } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "handoff", { involved: true });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), steering });
  const own = { user: { messageId: request.messageId, text: request.message }, assistant: { text: "Every item is built." },
    messages: [{ role: "assistant", text: "Every item is built." }] };
  f.context.runtime.store.readConversationTail = async () => [own, ...tail];
  f.context.session.agentRuns = [{ id: "codex_app_server", state: "completed", turnId: f.state().turnId }];
  await f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2" } }).reconcile("session-1", f.context);
  return f;
}

test("a finish report whose turn ended across a restart starts its Review and Deslop once at the next server's recovery, steered turn too", async (t) => {
  for (const steering of [[], [{ messageId: "steer-1", text: "Keep the old link too." }]]) {
    const tail = steering.map((steer) => ({ user: steer, messages: [{ role: "assistant", text: "Kept it." }] }));
    const f = await recoveredFinish(t, { tail, steering });
    assert.equal(reviewSends(f).length, 1, `steered: ${steering.length}`);
    assert.deepEqual([f.state().status, f.state().stage, f.state().planReview], ["working", "review", true]);
    // Recovery again, as a page opening the session does: the review already runs, so nothing more starts.
    await f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-3" } }).reconcile("session-1", f.context);
    assert.equal(reviewSends(f).length, 1, "exactly one review");
  }
});

test("the plan gaining items during its Review and Deslop refuses completion; the review's handoff returns it to implementation, and the next finish report starts a fresh review", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await writePlan(f, (text) => text.replace("- [x] Required-name validation", "- [x] Required-name validation\n- [ ] Blank surname"), "senior");
  await assert.rejects(completePlan(f), { code: "vibe64_work_plan_items_unproven" });
  await assert.rejects(reportOutcome(f, "complete", { involved: true }), { code: "vibe64_assistant_workflow_plan_changed_in_review" });
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().resolvedMode], ["implementation", "junior"]);
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), { code: "vibe64_assistant_workflow_plan_items_open" });
  await writePlan(f, (text) => text.replace("- [ ] Blank surname", "- [x] Blank surname"), "junior");
  await finish(f, "handoff");
  assert.equal(reviewSends(f).length, 2, "a fresh review after the next finish report");
});

// PR-C02JR2DT (a project, 10 Dec 2026): a review rewrote the plan's items and completed it; complete was refused as a plan
// change ("report continue"), and continue and handoff as "no longer active", so the turn could report nothing and the
// plan stopped. The refusals name the way out: the review reopens the current plan, then reports continue.
test("a Review and Deslop that changed the plan and completed it is told to reopen it, and once reopened its continue is accepted", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await tickItems(f);
  await writePlan(f, (text) => text.replace("- [x] Required-name validation", "- [x] Required-name validation\n- [x] Blank surname"), "senior");
  await completePlan(f);
  await assert.rejects(reportOutcome(f, "complete", { involved: true }),
    { code: "vibe64_assistant_workflow_plan_changed_in_review", message: /reopen it with the plan helper/u });
  await assert.rejects(reportOutcome(f, "continue", { involved: true }),
    { code: "vibe64_assistant_workflow_plan_inactive", message: /reopen it with the plan helper/u });
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "reopen", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  assert.equal((await readWorkPlan(f.context)).status, "active");
  await reportOutcome(f, "continue", { involved: true });
  assert.equal(f.state().outcome.decision, "continue");
});

test("a Review and Deslop that can't start at the turn's end (another turn runs) leaves the plan waiting, never waits for a later turn's end", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await reportOutcome(f, "handoff", { involved: true });
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: "someone-elses-turn" } });
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "request-1", text: "Execute the plan" },
    assistant: { text: "Done." }, messages: [{ role: "assistant", text: "Done." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.agent.sessionState = native;
  assert.equal(reviewSends(f).length, 0);
  assert.equal(await planState(f), "waiting");
  await f.service.afterTurn("session-1", end({ turnId: "someone-elses-turn" }), f.context);
  assert.equal(reviewSends(f).length, 0, "a later turn's end starts nothing");
  // The person's next message starts it.
  await f.service.send("session-1", goOn(), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask], ["review", true, "review"]);
});

test("Resume at a paused built plan starts its Review and Deslop; a plan that never ran has nothing to resume", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(f.context, openPlan.replace("- [~] Store threads", "- [ ] Store threads"));
  await assert.rejects(f.service.send("session-1", resume("resume-0"), f.context), (error) => {
    assert.deepEqual([error.code, error.delivery, error.message],
      ["vibe64_assistant_routing_plan_not_running", "not-sent", "There's no paused plan to resume."]);
    return true;
  });
  await writePlan(f, provenPlan, "senior");
  await writePlanState(f.context, { on: false, phase: "building" });
  await f.service.send("session-1", resume(), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId);
  assert.equal(await planState(f), "working", "Resume turned it on");
});

// The owner, 13 Dec 2026: a pass's whole-app run now reads every file and records the pass, so the plan's Review and
// Deslop never falls back to it. With no base in the session's history (every plan has recorded its starting commit
// since 8 Dec), it sends no Genesis request, and its turn hears why and says so.
test("a plan with no starting commit gets a Review and Deslop with no Genesis request and never a whole-app pass, and says why", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  assert.equal(await afterPlanBase(f.context.session), "", "the session's history names no base");
  await publishPlanFixture(f.context, openPlan);
  await writePlan(f, provenPlan, "senior");
  await writePlanState(f.context, { on: false, phase: "building" });
  await f.service.send("session-1", resume(), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  const { message } = f.sends.at(-1).input;
  assert.doesNotMatch(message, /the whole app\.|Review the whole app|Deslop the whole app|changes since base commit/u, "no Genesis request at all");
  assert.match(message, /\[Vibe64: This plan has no recorded starting commit, so Vibe64 sends no Genesis request for its Review and Deslop: run neither pass over the whole app, and say in your final reply that the plan had no starting commit\. Review and deslop the plan's changes yourself as this message says\.\]/u);
  assert.match(message, /The plan's Review and Deslop/u, "the turn still reviews and deslops the plan's changes");
});

test("implementAndReview: the review's Done archives the plan once, and a later turn starts nothing", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementAndReview(f);
  const sent = f.sends.length;
  f.context.runtime.store.readConversationTail = async () => [{ user: { text: "Please propose validation." },
    messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
  await f.service.send("session-1", { messageId: "later", message: "Thanks", submissionKind: "send" }, f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, sent + 1, "only the person's own message's turn");
  assert.equal((await planHistory(f)).length, 1);
});

test("the base: a plan becoming current records HEAD only when none is recorded, a finished plan moves it to HEAD, and a commit the source lost or a rebase left behind falls back to the merge base", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { source: true, readyPlan: false });
  const { store } = f.context.runtime;
  const { session } = f.context;
  assert.equal(await afterPlanBase(session), f.source.canonical, "with none recorded: where the session's work leaves the canonical history");
  const first = await f.source.commit();
  await rememberAfterPlanBase(store, session, { onlyWhenUnset: true });
  assert.equal(f.metadata.after_plan_base, first);
  await f.source.commit();
  await rememberAfterPlanBase(store, session, { onlyWhenUnset: true });
  assert.equal(f.metadata.after_plan_base, first, "a recorded base stays when another plan becomes current");
  assert.equal(await afterPlanBase(session), first);
  f.metadata.after_plan_base = "f".repeat(40);
  assert.equal(await afterPlanBase(session), f.source.canonical, "a recorded commit the source no longer has is never used");
  // A Save that reconciles rebases the session's work onto newer canonical history: the recorded
  // commit still exists, outside HEAD's history, where a diff from it would hold others' work too.
  const git = (...args) => execFileSync("git", args, { cwd: f.source.source, encoding: "utf8" }).trim();
  f.metadata.after_plan_base = await f.source.head();
  git("reset", "--quiet", "--hard", f.source.canonical);
  git("commit", "--quiet", "--allow-empty", "-m", "Work saved by others");
  f.metadata.canonical_commit = git("rev-parse", "HEAD");
  await f.source.commit("The session's work, rebased");
  assert.equal(await afterPlanBase(session), f.metadata.canonical_commit, "a recorded commit a rebase left behind is never used");
  await rememberAfterPlanBase(store, session);
  assert.equal(f.metadata.after_plan_base, await f.source.head(), "a finished plan moves it to HEAD");
  f.metadata.after_plan_base = "";
  delete f.metadata.canonical_commit;
  assert.equal(await afterPlanBase(session), "", "no base");
});
