import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { manageWorkPlan, readWorkPlan, writeItemCheck } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PLAN_ITEMS_TOGETHER, assistantPlanReviewMessage } from "@local/vibe64-runtime/shared/assistantFinishing";

// A plan runs to the end, in order: it stays in Implementation until every item is proven,
// a plan change saved while it is being implemented lets the implementation go on, and a question or Stop leaves it
// waiting for the person, whose next message carries it on.

const end = (state, result = "completed") => ({ payload: { agentRun: { active: false, state: result, providerTurnId: state.turnId } } });
async function finish(f, decision, options = {}) {
  await reportOutcome(f, decision, { involved: true, ...options });
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.followup?.messageId || state.messageId, text: "Execute the plan" },
    assistant: { text: "Actual final explanation." }, messages: [{ role: "assistant", text: "Actual final explanation." }] }];
  await f.service.afterTurn("session-1", end(state), f.context);
}
const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);
// Status first, where a write keeps it; the summary names the agreed required-field rule the Router fixture expects.
const PLAN = "Status: active\n# Contact threads\n\nOne thread per contact; the agreed required-field rule stays.\n\n- [ ] Store threads in Redis\n- [ ] Replies join their thread\n" +
  "- [ ] Old messages move over\n\n## Technical details\nGroup messages by contact id.\n";
async function writePlan(f, change, role) {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "write", text: change(plan.text), expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "" }, role);
}
/** Implement plan: the person's go-ahead for the plan as it stands, which Junior implements. */
async function implement(f) {
  await publishPlanFixture(f.context, PLAN);
  const plan = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: plan.revision }, f.context);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.junior.modelId);
  assert.deepEqual([f.state().stage, f.state().planInvolved], ["implementation", true]);
}

test("Junior hands a plan change to Senior while implementing; once Senior saves it, Junior's implementation goes on in a new turn", async (t) => {
  for (const ending of ["handoff", "wait"]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await implement(f);
    // Junior finds the first item wrong for this project and hands the change to Senior.
    const { plan } = await planCommands(f);
    await plan({ operation: "handoff" });
    assert.equal(f.state().planHandoff.implementing, true);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.sends.length, 2);
    const senior = f.sends[1];
    assert.equal(senior.selection.modelId, f.assignments.senior.modelId);
    assert.equal(senior.input.displayMessage, "Senior changes the plan.");
    assert.match(senior.input.message, /Change the plan: the plan is being implemented/u);
    assert.match(senior.input.message, /once your change to it is saved, report handoff with the returned revisions, and Vibe64 continues the implementation/u);
    assert.ok(noticeTexts(f).includes("Senior is changing the plan. Implementation continues once the change is saved."), noticeTexts(f).join("\n"));
    assert.deepEqual([f.state().stage, f.state().resumeImplementation], ["planning", true]);
    await writePlan(f, (text) => text.replace("Store threads in Redis", "Store threads in the existing database"), "senior");
    await finish(f, ending, ending === "wait" ? { explanation: "1. Keep the old threads? Recommended: yes." } : {});
    if (ending === "wait") {
      // A wait stops it: nothing starts until the next message carries it on.
      assert.equal(f.sends.length, 2);
      assert.deepEqual([f.state().status, f.state().stage], ["complete", "planning"]);
      continue;
    }
    assert.equal(f.sends.length, 3, "the implementation goes on without the person asking");
    const junior = f.sends[2];
    assert.equal(junior.selection.modelId, f.assignments.junior.modelId);
    assert.equal(junior.input.displayMessage, "Continue implementation.");
    assert.match(junior.input.message, /Senior has changed it, so read it again and work its remaining items\. Split the plan finely: its items are small and name their real dependencies/u);
    assert.match(junior.input.message, /Auto workflow stage: implementation\./u);
    assert.deepEqual([f.state().stage, f.state().resolvedMode, f.state().workflow, f.state().planInvolved, f.state().resumeImplementation],
      ["implementation", "junior", true, true, undefined]);
    assert.ok(noticeTexts(f).some((text) => text.startsWith("Plan changed. Implementation continues.")), noticeTexts(f).join("\n"));
  }
});

test("the person's message after Stop carries the implementation on from the plan as it now is, answered first", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  // The stopped turn had built the first item: the plan changed since the request started.
  await writePlan(f, (text) => text.replace("- [ ] Store threads", "- [~] Store threads"), "junior");
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().stopped], ["complete", true]);
  await f.service.send("session-1", { messageId: "next-1", message: "Keep going, but skip the old messages.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 2);
  assert.deepEqual([f.state().status, f.state().stage, f.state().planInvolved], ["working", "implementation", true]);
  assert.equal(f.state().input.planRevision, (await readWorkPlan(f.context)).revision);
  // E75, 8 Dec 2026: resumed after a message, the AI took it for the fix of a failed check. The person's words come first,
  // and nothing says anything failed.
  assert.match(f.sends.at(-1).input.message, /\[Vibe64: The person's message comes first: answer it or do what it asks, then carry on with the plan\.\]\n\nKeep going, but skip the old messages\.\n\nContinue implementing the plan/u);
  assert.doesNotMatch(f.sends.at(-1).input.message, /resumed the plan where it stopped/u);
});

test("the plan stays in Implementation until every item is proven: Junior's handoff with an item not built, or only built, is refused, naming each, and starts no review", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await writePlan(f, (text) => text.replace("- [ ] Replies join", "- [x] Replies join").replace("- [ ] Old messages", "- [~] Old messages"), "junior");
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_items_open");
    assert.match(error.message, /^The plan stays in Implementation until every item is proven \(- \[x\]\): 2 of 3 built, 1 proven\. Still - \[ \]: item 1, “Store threads in Redis”\. Built, not yet proven: item 3, “Old messages move over”\./u);
    assert.ok(error.message.includes(PLAN_ITEMS_TOGETHER));
    assert.match(error.message, /Split the plan finely/u);
    return true;
  });
  // The owner, 9 Dec 2026: only proven things go to Review and Deslop. Every item built, one not proven: the report is
  // refused, the turn hears which item and how to prove it, and the plan goes on building.
  await writePlan(f, (text) => text.replace("- [ ] Store threads", "- [x] Store threads"), "junior");
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_items_unproven");
    assert.match(error.message, /^The plan stays in Implementation until every item is proven \(- \[x\]\): 3 of 3 built, 2 proven\. Built, not yet proven: item 3, “Old messages move over”\. /u);
    assert.match(error.message, /run vibe64-helper plan check --item N and full-tick it \(- \[x\]\) once its check passes; where no automated check can cover it, write under it " {2}Checked: by hand — /u);
    return true;
  });
  assert.deepEqual([f.state().stage, f.state().status, f.state().planReview, f.sends.length], ["implementation", "working", undefined, 1]);
  // Proven, the same report starts the plan's Review and Deslop.
  await writePlan(f, (text) => text.replace("- [~] Old messages", "- [x] Old messages"), "junior");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.sends.length], ["review", 2]);
  assert.equal(f.sends[1].input.displayMessage, "Senior reviews and deslops the plan's changes.");
});

test("a plan an earlier editor sent to its Review and Deslop with items only built goes back to its implementation on the person's message, which hears which items to prove and why", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await writePlan(f, (text) => text.replaceAll("- [ ]", "- [x]").replace("- [x] Old messages", "- [~] Old messages"), "junior");
  // The review that rule would have started waits for the person, who goes on.
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  await f.service.send("session-1", { messageId: "next-1", message: "Go on.", submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().stage, f.state().planReview], ["implementation", undefined]);
  const message = f.sends.at(-1).input.message;
  assert.match(message, /\[Vibe64: Every item is built, but the plan's Review and Deslop starts only once every item is proven \(- \[x\]\)\. Prove these now: item 3, “Old messages move over”\. /u);
  assert.match(message, /Continue implementing the plan \(3 of 3 built, 0 tested\)/u);
});

// 21 Dec 2026: after Senior added items to a plan whose items 1-13 had passed their checks, the next turn read
// "13 of 15 built, 0 tested": the line the turn hears counted no recorded check at all. It counts each built item whose
// recorded check still describes it, so a rewrite keeps an unchanged item's proof and drops only a changed item's.
test("the turn that carries a plan on counts the items whose recorded checks passed, across a rewrite that adds items", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  await writePlan(f, (text) => text.replace("- [ ] Store threads", "- [~] Store threads").replace("- [ ] Replies", "- [~] Replies"), "junior");
  const at = new Date().toISOString();
  for (const [item, title] of [[1, "Store threads in Redis"], [2, "Replies join their thread"]]) {
    await writeItemCheck(f.context, { item, title, files: [], at, passed: true, command: "node --test", exit: 0 });
  }
  const goOn = async (messageId) => {
    const running = f.state();
    await f.service.stop("session-1", f.context);
    await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
    await f.service.send("session-1", { messageId, message: "Go on.", submissionKind: "send" }, f.context);
    return f.sends.at(-1).input.message;
  };
  await writePlan(f, (text) => text.replace("- [ ] Old messages move over\n", "- [ ] Old messages move over\n- [ ] Threads show in the inbox\n"), "senior");
  assert.match(await goOn("next-1"), /Continue implementing the plan \(2 of 4 built, 2 tested/u);
  // A changed item loses its proof; the unchanged one keeps it.
  await writePlan(f, (text) => text.replace("Replies join their thread", "Replies join their contact's thread"), "senior");
  assert.match(await goOn("next-2"), /Continue implementing the plan \(2 of 4 built, 1 tested/u);
});

test("Junior works independent items at the same time; no step of the plan runs the whole-project checks, and its Review and Deslop is a review", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f);
  const message = f.sends[0].input.message;
  assert.ok(message.includes(PLAN_ITEMS_TOGETHER), "the implementing turn is told to split the plan's items, and each item, into subagents");
  assert.match(message, /each with its own helper or subagent, and inside each item split again into subagents\./u);
  assert.doesNotMatch(message, /in the plan's order/u);
  assert.match(message, /No step of a plan runs the whole-project checks \(such as one whole run of the test suite\): not an implementation turn and not the plan's Review and Deslop\. Once the plan is reported finished and its Review and Deslop has completed it, Vibe64 runs them once itself as the plan's final check/u);
  assert.doesNotMatch(message, /final checks/u);
  // The plan's Review and Deslop, as its turn receives it, reads the changes and runs their focused tests, never the whole run.
  await writePlan(f, (text) => text.replaceAll("- [ ]", "- [x]"), "junior");
  await finish(f, "handoff");
  const review = f.sends.at(-1).input.message;
  assert.match(review, /The plan's Review and Deslop: /u);
  assert.match(review, /check the plan's changes against Plan and Progress: that they make sense and do what each item says\. Verify EVERY checklist item against the code as it is now/u);
  assert.match(review, /run the focused tests for what changed/u);
  assert.match(review, /Run no whole-project checks, such as one whole run of the test suite/u);
  assert.match(review, /Every item reached this turn proven \(- \[x\]\): its recorded check passed, or its Checked line says how it was proven by hand\./u);
  assert.doesNotMatch(review, /final checks|Run the plan's|whole run of the test suite\. No implementation turn/u);
  assert.ok(review.includes(assistantPlanReviewMessage()), "the review's own message");
});
