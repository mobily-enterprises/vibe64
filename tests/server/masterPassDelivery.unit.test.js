import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, finish, planWith, startPlan, tickItems } from "../fixtures/assistantPlanFlow.js";
import { runningMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";

// A Master pass review, 23 Dec 2026 (F1): a running Master pass that waited for the person, whose next
// message the AI's engine refused before it was sent (JSKIT's conversation_busy), was left with its delivery "sending",
// so the next status check's reconcile read it as preparation interrupted, refused it ("Preparation was interrupted.
// Send a message to go on.") and ended the whole Master pass, recording it in its passes. A refused reply or step leaves
// the Master pass open and waiting for the person, its delivery settled, and a later reconcile leaves it alone.

const MASTER_PASS = "Master pass the whole app.";
const BUSY = { ok: false, delivered: false, code: "conversation_busy", error: "The conversation is busy." };

/** A fixture whose Master pass ends are counted: Genesis's record of an ended Master pass (masterPassRecord.js). */
async function masterPassFixture(t, preferences, options = {}) {
  const ended = [];
  const f = await fixture(t, preferences, { ...options, finishMasterPass: async (_context, masterPass) => {
    ended.push(masterPass);
    return { recorded: [], commit: null };
  } });
  return { f, ended };
}

/** The delivery is settled, the request open, still the Master pass, waiting for the person's reply. */
function assertWaiting(state, label) {
  assert.ok(!["routing", "sending"].includes(state.delivery), `${label}: delivery settled, not ${state.delivery}`);
  assert.equal(state.status, "working", `${label}: the request is open`);
  assert.equal(state.awaitingAnswer, true, `${label}: it waits for the person`);
  assert.equal(runningMasterPass(state), true, `${label}: still the running Master pass`);
}

test("the person's reply to a waiting Master pass, refused before it was sent, leaves it waiting through the next reconcile", async (t) => {
  const { f, ended } = await masterPassFixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "master-1", message: MASTER_PASS, genesisTask: "master-pass", submissionKind: "send" }, f.context);
  // Its AI asked the person (waitInMasterPass): the request stays the open Master pass, waiting for their reply.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), awaitingAnswer: true });
  f.rejectAdmission(BUSY);
  await f.service.send("session-1", { messageId: "reply-1", message: "Yes, go on.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 1, "nothing reached the AI");
  assertWaiting(f.state(), "refused");
  assert.equal(f.state().delivery, "accepted", "nothing was attempted, so the Master pass's own turn stays its delivery");
  assert.equal(f.state().error, "The conversation is busy.", "it says why");
  await f.service.reconcile("session-1", f.context);
  assertWaiting(f.state(), "after reconcile");
  assert.deepEqual(ended, [], "the Master pass never ended, so nothing recorded it");
  // The person's next reply carries it on.
  f.rejectAdmission(null);
  await f.service.send("session-1", { messageId: "reply-2", message: "Go on now.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 2);
  assert.ok(f.sends[1].input.message.includes("[Vibe64: The person's message comes first: answer it or do what it asks, then " +
    "carry on with the Master pass.]\n\nGo on now.\n\n"), "the Master pass's next turn leads with the person's reply");
  assert.equal(runningMasterPass(f.state()), true);
  assert.deepEqual(ended, []);
});

test("a reply refused after it may have left waits for Check delivery as uncertain, never sent twice, the Master pass open", async (t) => {
  const { f, ended } = await masterPassFixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "master-1", message: MASTER_PASS, genesisTask: "master-pass", submissionKind: "send" }, f.context);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), awaitingAnswer: true });
  // The engine took the prompt (onPromptSending), then its answer was lost.
  f.failAdmission();
  await f.service.send("session-1", { messageId: "reply-1", message: "Yes, go on.", submissionKind: "send" }, f.context);
  assertWaiting(f.state(), "lost");
  assert.equal(f.state().delivery, "uncertain", "its message may have left");
  assert.ok(f.state().attemptedMessageId, "the attempt is kept for Check delivery");
  await f.service.reconcile("session-1", f.context);
  assertWaiting(f.state(), "after reconcile");
  assert.deepEqual(ended, []);
});

// The same class elsewhere: the engine took the reply's prompt, then proved it refused it (onPromptRejected), whose save
// moved the request to refused, ending the Master pass before the dispatch's refusal reached carryMasterPass.
test("a reply whose prompt the engine refused (onPromptRejected) leaves the Master pass waiting, never ended", async (t) => {
  const { f, ended } = await masterPassFixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "master-1", message: MASTER_PASS, genesisTask: "master-pass", submissionKind: "send" }, f.context);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), awaitingAnswer: true });
  f.rejectPrompt(BUSY);
  await f.service.send("session-1", { messageId: "reply-1", message: "Yes, go on.", submissionKind: "send" }, f.context);
  assertWaiting(f.state(), "rejected");
  assert.equal(f.state().delivery, "accepted", "proved never sent");
  assert.equal(f.state().attemptedMessageId, undefined);
  await f.service.reconcile("session-1", f.context);
  assertWaiting(f.state(), "after reconcile");
  assert.deepEqual(ended, [], "the Master pass never ended");
});

test("a Master pass's next turn refused after a pass plan is done leaves the Master pass waiting through the next reconcile", async (t) => {
  const { f, ended } = await masterPassFixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send" }, f.context);
  await startPlan(f);
  await f.source.commit("Required-name validation");
  // The request is the Master pass's, still running, as in assistantPlanReviewOnly.test.js.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), task: "master-pass" });
  await finish(f, "handoff");
  const sent = f.sends.length;
  await tickItems(f);
  await completePlan(f);
  // The plan's final check passes, and the Master pass's next turn (continueMasterPass) is refused unsent (refusedStep).
  f.rejectAdmission(BUSY);
  await finish(f, "complete");
  assert.equal(f.sends.length, sent, "the next turn never reached the AI");
  assertWaiting(f.state(), "refused step");
  await f.service.reconcile("session-1", f.context);
  assertWaiting(f.state(), "after reconcile");
  assert.deepEqual(ended, [], "the Master pass never ended");
});
