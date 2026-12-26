import assert from "node:assert/strict";
import test from "node:test";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { fixture } from "../fixtures/assistantRouting.js";
import { end, finish, implement } from "../fixtures/assistantPlanFlow.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { manageWorkPlan, readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantPlanRole } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";

// PR-98VF80KQ (a Genesis session, 25 Dec 2026): a plan's Review and Deslop turn ended without completing the plan, and
// nothing could finish it: the plan command refused the plan's `complete` as "This turn belongs to no running request of
// this chat". However that turn ended, the person's Retry of it or their next message runs the plan's own Review and
// Deslop again, whose turn alone completes the plan; another session's message never does.

const reviewSends = (f) => f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.");
const goOn = (messageId = "next-1", extra = {}) => ({ messageId, message: "Please finish the plan.", submissionKind: "send", ...extra });
// The conversation as the review's own turn left it: its reply, with no report.
const reviewReplied = (f) => {
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId, text: "Review" },
    assistant: { text: "Half reviewed." }, messages: [{ role: "assistant", text: "Half reviewed." }] }];
};

/** The plan command's `complete`, in the role the plan command gives the chat's running request (agentSessionCommand.js). */
async function completeAsRunningTurn(f) {
  await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "" }, assistantPlanRole(f.state()));
  return readWorkPlan(f.context);
}

/** The plan built and its Review and Deslop started, then that review's turn ending without completing it. */
async function reviewEnded(t, how) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f);
  assert.equal(reviewSends(f).length, 1);
  if (how === "unreported") {
    reviewReplied(f);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(requestView(f.state()), "unreported");
  } else if (how === "waits") {
    await finish(f, "wait", { waitsFor: "the person's word on the naming" });
    assert.equal(planRunState(await readPlanState(f.context)), "waiting");
  } else if (how === "stalled") {
    f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stalledTurns: 1 });
    await finish(f, "continue", { progress: false });
    assert.equal((await readPlanState(f.context)).waiting?.kind, "stalled");
  }
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan is not completed");
  return f;
}

test("the person's Retry of a Review and Deslop turn that ended unreported runs that review again, which completes the plan", async (t) => {
  const f = await reviewEnded(t, "unreported");
  const sent = f.sends.length;
  await f.service.send("session-1", { messageId: f.state().messageId, reviewAction: "retry" }, f.context);
  assert.equal(f.sends.length, sent + 1, "one more turn");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(assistantPlanRole(f.state()), "review", "the plan command acts as the plan's review");
  assert.equal((await completeAsRunningTurn(f)).status, "completed");
});

for (const how of ["unreported", "waits", "stalled"]) {
  test(`the person's next message after a Review and Deslop turn that ended ${how} runs the plan's review, which completes the plan`, async (t) => {
    const f = await reviewEnded(t, how);
    const sent = f.sends.length;
    await f.service.send("session-1", goOn(), f.context);
    assert.equal(f.sends.length, sent + 1, "one turn");
    assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask], ["review", true, "review"]);
    assert.match(f.sends.at(-1).input.message, /Please finish the plan\./u, "the person's words lead it");
    assert.equal(assistantPlanRole(f.state()), "review");
    assert.equal((await completeAsRunningTurn(f)).status, "completed");
  });
}

test("another session's message never runs a plan's Review and Deslop that ended: the plan waits for the person", async (t) => {
  const f = await reviewEnded(t, "waits");
  const sent = f.sends.length;
  const fromProject = goOn("project-1", { turnMetadata: { projectMessage: { sessionId: "session-2", title: "Other" } } });
  await f.service.send("session-1", fromProject, f.context).catch(() => null);
  assert.notEqual(f.state().planReview === true && f.state().messageId === "project-1", true, "never the plan's review");
  assert.notEqual(assistantPlanRole(f.state()), "review");
  await assert.rejects(completeAsRunningTurn(f), (error) => ["vibe64_work_plan_read_only", "vibe64_work_plan_review_completes"].includes(error.code));
  assert.ok(f.sends.length <= sent + 1);
  assert.equal((await readWorkPlan(f.context)).status, "active");
});
