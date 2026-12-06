import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import {
  completePlan, end, finish, implement, implementAndReview, noticeTexts, planHistory, planWith, request, requestOf, tickItems, writePlan
} from "../fixtures/assistantPlanFlow.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { afterPlanBase, rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";

// A plan's one automatic step: its implementing turn reports it finished, the server checks every item is built, and
// one Senior turn reviews and deslops the plan's changes and completes it. Nothing else starts at a turn's end: no plan
// check, no review of an unfinished plan, no pass, and nothing decided again at a later turn's end.

/** A plan of three items, the first built. */
const openPlan = "Status: active\n# Threads\n\n- [~] Store threads\n- [ ] Replies join\n- [ ] Old messages\n\n## Technical details\nUse Redis.\n";
const builtPlan = (text) => text.replace(/- \[ \]/gu, "- [~]");
const reviewSends = (f) => f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.");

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

test("a finish report while an item is still - [ ] is refused in every mode, and nothing starts", async (t) => {
  for (const mode of ["auto", "senior", "junior"]) {
    const f = await fixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(f.context, openPlan);
    await f.service.send("session-1", request, f.context);
    await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
      assert.equal(error.code, "vibe64_assistant_workflow_plan_items_open", mode);
      assert.match(error.message, /1 of 3 are; still - \[ \]: item 2, “Replies join”, and item 3, “Old messages”\./u);
      return true;
    });
    // complete is the finish report only from a Senior implementing its plan; Auto's Junior and a Junior chat never complete.
    const completeCode = { senior: "vibe64_assistant_workflow_plan_items_open", auto: "vibe64_assistant_workflow_completion_senior_only",
      junior: "vibe64_assistant_workflow_plan_handoff_required" }[mode];
    await assert.rejects(reportOutcome(f, "complete", { involved: true }), { code: completeCode }, `${mode} complete`);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.sends.length, 1, `${mode}: nothing starts after a refused report`);
  }
});

test("a Junior chat's finished plan goes to the Review and Deslop on Senior, and only that turn may complete the plan", async (t) => {
  const f = await fixture(t, { mode: "junior" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await assert.rejects(completePlan(f, "junior"), /Only Senior/u);
  await assert.rejects(completePlan(f, "senior"), { code: "vibe64_work_plan_review_completes" });
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.length], ["review", true, 2]);
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
});

test("a lesson's Auto plan reported finished never starts its Review and Deslop by itself: it waits for the person's Continue", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  // A lesson's runtime is bound to its learner's attempt: Deslop never rewrites a learner's code by itself.
  f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  assert.equal(f.state().reviewsPlan, false);
  await finish(f, "handoff");
  assert.equal(f.sends.length, 1, "nothing starts at the turn's end");
  assert.equal(f.state().status, "waiting");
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
  await writePlan(quiet, builtPlan, "senior");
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

/** The person steers a message into the request's running turn, which takes it: the outcome it reported goes stale. */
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
  assert.equal(f.state().outcome, undefined, "its reported outcome is stale");
}

test("a steer during an unfinished plan never starts the review, at that turn's end or any later one", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, openPlan);
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "continue", { involved: true });
  // The person steers the running turn, and the turn ends without reporting again.
  await steerIn(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(reviewSends(f).length, 0, "no review at the steered turn's end");
  // Every item built meanwhile, by another turn that reports nothing, and that turn ends too: still no review.
  await writePlan(f, builtPlan, "junior");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  await f.service.afterTurn("session-1", end({ turnId: "another-turn" }), f.context);
  assert.equal(reviewSends(f).length, 0, "nothing is decided again at a later turn's end");
  assert.equal(f.state().status, "waiting", "the request waits for the person's Continue");
});

test("a steer after a finish report makes it stale: the turn's end and later ones start nothing, and the plan's Continue starts the review once", async (t) => {
  for (const mode of ["auto", "senior"]) {
    const f = await fixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(f.context, planWith());
    await f.service.send("session-1", request, f.context);
    await reportOutcome(f, "handoff", { involved: true });
    await steerIn(f, "Wait, also check the surname.");
    const sent = f.sends.length;
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    await f.service.afterTurn("session-1", end({ turnId: "another-turn" }), f.context);
    assert.equal(f.sends.length, sent, `${mode}: the stale report starts nothing`);
    assert.notEqual(f.state().status, "working", mode);
    await f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan.", passAction: "continue", submissionKind: "send" }, f.context);
    assert.equal(f.sends.length, sent + 1, `${mode}: the plan's Continue starts it`);
    assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask, f.sends.at(-1).selection.modelId],
      ["review", true, "review", f.assignments.senior.modelId], mode);
  }
});

test("a finish report at the step limit or the stall rule prepares the Review and Deslop itself, which the person's Continue starts", async (t) => {
  for (const limit of [{ steps: 8 }, { stalledTurns: 1, progress: false }]) {
    const { progress = true, ...saved } = limit;
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await publishPlanFixture(f.context, planWith());
    await f.service.send("session-1", request, f.context);
    f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), ...saved });
    await finish(f, "handoff", { progress });
    const label = JSON.stringify(saved);
    assert.equal(f.sends.length, 1, `${label}: nothing starts by itself`);
    assert.deepEqual([f.state().status, f.state().stage, f.state().planReview], ["waiting", "review", true], label);
    // Continue costs no extra implementation turn: it starts the review.
    await f.service.send("session-1", { ...request, reviewAction: "retry" }, f.context);
    assert.equal(reviewSends(f).length, 1, label);
    assert.equal(f.sends.length, 2, label);
    assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId, label);
  }
});

test("the person's answer to the Review and Deslop's question or reported wait goes straight back to it on Senior, never through Router", async (t) => {
  const question = "The check is in place.\n\n[1] Shall I also check the surname?\nPossible answers:\n- Yes, check it\n- Not now";
  for (const waits of ["question", "wait"]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await implement(f);
    const { followup } = f.state();
    if (waits === "wait") await reportOutcome(f, "wait", { involved: true, explanation: "Needs the person's choice." });
    const text = waits === "question" ? question : "Which surname rule?";
    f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: followup.messageId, text: "Review" },
      assistant: { text }, messages: [{ role: "assistant", text }] }];
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, f.state().stage, f.state().planReview], ["waiting", "review", true], waits);
    const [helpers, sent] = [f.helperCalls(), f.sends.length];
    await f.service.send("session-1", { messageId: "reply-1", message: "Yes, check it.", submissionKind: "send" }, f.context);
    assert.equal(f.helperCalls(), helpers, `${waits}: Router never classifies the answer`);
    assert.equal(f.sends.length, sent + 1, waits);
    assert.deepEqual([f.state().messageId, f.state().stage, f.state().planReview], ["reply-1", "review", true], waits);
    assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId, `${waits}: on Senior`);
  }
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

test("a finish report recovered across a restart after a message of the person's own waits for their Continue", async (t) => {
  const person = { user: { messageId: "person-1", text: "Hold on, I want to try it myself first." }, messages: [{ role: "assistant", text: "Sure." }] };
  const f = await recoveredFinish(t, { tail: [person] });
  assert.equal(reviewSends(f).length, 0, "the person's message is newer than the turn: nothing starts by itself");
  assert.deepEqual([f.state().status, f.state().stage, f.state().delivery, f.state().followup?.owed],
    ["waiting", "review", "pending", undefined]);
  await f.service.send("session-1", { messageId: request.messageId, message: request.message, reviewAction: "retry" }, f.context);
  assert.equal(reviewSends(f).length, 1, "the person's Continue starts it");
});

test("the plan gaining items during its Review and Deslop refuses completion; the review's handoff returns it to implementation, and the next finish report starts a fresh review", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await writePlan(f, (text) => text.replace("- [~] Required-name validation", "- [x] Required-name validation\n- [ ] Blank surname"), "senior");
  await assert.rejects(completePlan(f), { code: "vibe64_work_plan_items_unproven" });
  await assert.rejects(reportOutcome(f, "complete", { involved: true }), { code: "vibe64_assistant_workflow_plan_changed_in_review" });
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().resolvedMode], ["implementation", "junior"]);
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), { code: "vibe64_assistant_workflow_plan_items_open" });
  await writePlan(f, (text) => text.replace("- [ ] Blank surname", "- [~] Blank surname"), "junior");
  await finish(f, "handoff");
  assert.equal(reviewSends(f).length, 2, "a fresh review after the next finish report");
});

test("a Review and Deslop that can't start at the turn's end (another turn runs) waits for Continue, never for a later turn's end", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "handoff", { involved: true });
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: "someone-elses-turn" } });
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "request-1", text: "Execute the plan" },
    assistant: { text: "Done." }, messages: [{ role: "assistant", text: "Done." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.agent.sessionState = native;
  assert.equal(reviewSends(f).length, 0);
  assert.deepEqual([f.state().status, f.state().stage, f.state().planReview], ["waiting", "review", true]);
  assert.equal(f.state().followup?.owed, undefined, "not owed: nothing decides it again");
  await f.service.afterTurn("session-1", end({ turnId: "someone-elses-turn" }), f.context);
  assert.equal(reviewSends(f).length, 0, "a later turn's end starts nothing");
  // The person's Continue starts it.
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", reviewAction: "retry", submissionKind: "send" }, f.context);
  assert.equal(reviewSends(f).length, 1);
});

test("the plan's Continue at a built plan nothing reviews starts its Review and Deslop; while an item is open it is refused", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(f.context, openPlan);
  await assert.rejects(f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan.", passAction: "continue",
    submissionKind: "send" }, f.context), { code: "vibe64_assistant_routing_plan_not_finished" });
  await writePlan(f, builtPlan, "senior");
  await f.service.send("session-1", { messageId: "continue-2", message: "Continue the plan.", passAction: "continue", submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId);
  // With no base in the session's history, Genesis's whole-app run of Deslop ends the message.
  assert.equal(requestOf(f.sends.at(-1)), "Deslop the whole app.");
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
