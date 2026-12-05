import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { goalHarness } from "./claudeGoalTestHelpers.js";

// A request's next step a planned restart paused (here the plan's Review and Deslop) is owed: it starts by itself once
// the restart window ends, while another session's message may have its own answer turn meanwhile. The next-step card
// then offers "Don't start it", which stops only that step, and the composer's Stop is the one Stop on screen: it
// stops the running answer, and the owed step with it, so nothing starts once the answer ends. The real terminals
// service runs here (claudeGoalTestHelpers.js); only Claude is synthetic, and "Keep working" keeps its turn going.

const REQUEST_KEY = "assistant_routing_request";
const request = async h => assistantRoutingRequestForDisplay((await h.store.readSession("test")).metadata);
const interrupts = async h => (await h.trace()).filter(row => row.frame?.type === "control_request" &&
  row.frame.request?.subtype === "interrupt").length;

/**
 * A Senior chat whose request owes Senior's review, its delivery refused while another session's message answers:
 * that answer is still running.
 */
async function owedStepWhileAnotherAnswerRuns(h) {
  await h.routeAsSenior();
  const sent = await h.service.sendAgentMessage("test", { messageId: "plan-request", message: "Work" }, h.options);
  assert.equal(sent.delivered, true, JSON.stringify(sent));
  await h.waitFor(async () => !await h.turnActive() && (await request(h))?.status === "complete", "the request's turn completes");
  // Its next step, decided at that turn's end and refused because another turn came first: owed, its message unsent.
  const saved = JSON.parse(await h.store.readMetadataValue("test", REQUEST_KEY));
  const { attemptedMessageId: _attempted, turnId: _turn, outcome: _outcome, ...done } = saved;
  await h.store.writeMetadataValue("test", REQUEST_KEY, JSON.stringify({ ...done, status: "waiting", delivery: "pending",
    stage: "review", followup: { messageId: "senior-review", message: "Senior review of the plan: check every item.",
      displayMessage: "Senior reviews the plan.", owed: true } }));
  const projectMessage = { sourceProject: "shop", sourceSession: "release", messageId: "other-session-1", direction: "received" };
  const other = await h.service.sendAgentMessage("test", { messageId: "other-session-1",
    message: "From project shop (session release)\n\nKeep working on the threads report", turnMetadata: { projectMessage } }, h.options);
  assert.equal(other.delivered, true, JSON.stringify(other));
  await h.waitFor(() => h.turnActive(), "the other session's message has its own answer turn");
  const owed = await request(h);
  assert.deepEqual([owed.messageId, owed.followup?.owed, owed.status, owed.delivery, owed.stopped ?? false],
    ["plan-request", true, "waiting", "pending", false], "the review is still owed while that answer runs");
}

test("the composer's Stop while a step is owed stops the running answer, and the owed step with it", { timeout: 60_000 }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await owedStepWhileAnotherAnswerRuns(h);
    const stopped = await h.service.interruptAgentTurn("test", {}, h.options);
    assert.notEqual(stopped.ok, false, JSON.stringify(stopped));
    await h.waitFor(async () => !await h.turnActive(), async () =>
      `the person's Stop ends the running answer (Stop answered ${JSON.stringify(stopped)}; Claude got ${await interrupts(h)} interrupts)`);
    assert.equal((await request(h)).stopped, true, "the owed step never starts once the answer ends");
  });
});

test("Don't start it stops only the owed step: the answer runs on, and the composer's Stop then ends it", { timeout: 60_000 }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await owedStepWhileAnotherAnswerRuns(h);
    const skipped = await h.service.interruptAgentTurn("test", { reason: "cancel-routing" }, h.options);
    assert.equal(skipped.routingCancelled, true, JSON.stringify(skipped));
    assert.equal((await request(h)).stopped, true, "the owed step is stopped");
    assert.equal(await interrupts(h), 0, "Claude is not interrupted: the answer runs on");
    assert.equal(await h.turnActive(), true);
    await h.service.interruptAgentTurn("test", {}, h.options);
    await h.waitFor(async () => !await h.turnActive(), async () =>
      `the composer's Stop ends the running answer (Claude got ${await interrupts(h)} interrupts)`);
  });
});
