import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";

// A live Senior chat's case (28 Nov): the person steered the plan's implementation turn, and while the steer was
// being sent the engine stopped that turn because the signed-in account had changed ("claude-interrupted", 1 s
// after the message), then started the steer as a turn of its own ("claude-starting", 13 s later). Routing filed the
// message as a steer of the plan's request, kept the stopped turn's id, and settled the request as "The
// implementation turn interrupted. Resume when ready.", so nothing moved the plan on when the new turn ended, and
// every later steer joined a request that was waiting.

const request = { messageId: "request-1", message: "Execute the plan", submissionKind: "send" };
const steer = { messageId: "steer-1", message: "How much work is left on item 6?", submissionKind: "steer" };
const ACCOUNT_CHANGED = "The signed-in Claude account changed.";
const RESUME = "Continue after the interruption.";
const end = (turnId, state = "completed", error = "") =>
  ({ payload: { agentRun: { active: false, state, error, providerTurnId: turnId } } });
const running = (turnId) => async () => ({ turn: { active: true, id: turnId } });
const idle = async () => ({ turn: { active: false } });

/** A Senior chat implementing its plan: the request's own turn, turn-1, is running. */
async function implementing(t) {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", request, f.context);
  const state = f.state();
  assert.deepEqual([state.status, state.stage, state.workflow, state.turnId], ["working", "implementation", true, "turn-1"]);
  f.agent.sessionState = running("turn-1");
  return f;
}

/** The steered turn reports continue and ends: the plan's next implementation turn starts by itself, once. */
async function assertPlanGoesOn(f) {
  assert.deepEqual([f.state().status, f.state().delivery, f.state().turnId], ["working", "accepted", "turn-2"],
    f.state().error);
  assert.equal(f.state().error, undefined);
  assert.equal(f.state().followup, undefined, "nothing waits for Continue");
  assert.deepEqual(f.state().steering.map(({ messageId }) => messageId), ["steer-1"]);
  await reportOutcome(f, "continue", { involved: true });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  assert.equal(f.sends.length, 3, "the plan's next turn");
  assert.equal(f.sends[2].input.displayMessage, "Continue implementation.");
  assert.ok(!f.sends.some(({ input }) => input.displayMessage === RESUME), "no resume on top of the steer's turn");
  assert.deepEqual([f.state().status, f.state().turnId], ["working", "turn-3"]);
  // The stopped turn's end, and the steered turn's, published again: nothing continues twice.
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  assert.equal(f.sends.length, 3);
}

test("a steer the engine started as its own turn, after stopping the plan's turn for an account change, is that step's turn: the plan goes on when it ends", async (t) => {
  const f = await implementing(t);
  // The steer is being sent, under the lock, when the engine stops turn-1; its end waits for the lock.
  const held = f.holdDispatch();
  f.deliverNextAs({ deliveryMode: "new_turn" });
  const steered = f.service.send("session-1", steer, f.context);
  await held.started;
  f.agent.sessionState = idle;
  const stopped = f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  held.release();
  await Promise.all([steered, stopped]);
  f.agent.sessionState = running("turn-2");
  await assertPlanGoesOn(f);
});

test("a steer sent while a Save holds the lock, which the engine started as its own turn, is that step's turn as well", async (t) => {
  const f = await implementing(t);
  const save = f.holdLock({ whileAssistantWorks: true });
  await save.started;
  f.deliverNextAs({ deliveryMode: "new_turn" });
  let stopped;
  try {
    // The steer goes to the engine without the lock; the stopped turn's end waits for the Save.
    await f.service.send("session-1", steer, f.context);
    f.agent.sessionState = idle;
    stopped = f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  } finally {
    save.release();
  }
  await stopped;
  f.agent.sessionState = running("turn-2");
  await assertPlanGoesOn(f);
});

test("a request its replaced turn's end already settled takes the steer's own turn as well", async (t) => {
  const f = await implementing(t);
  // turn-1's end, interrupted with nothing to say, is decided between the steer's admission, which saw turn-1
  // running, and its dispatch.
  await f.service.afterTurn("session-1", end("turn-1", "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().error],
    ["complete", "accepted", "The implementation turn interrupted. Send a message to go on."]);
  f.deliverNextAs({ deliveryMode: "new_turn" });
  await f.service.send("session-1", steer, f.context);
  f.agent.sessionState = running("turn-2");
  await assertPlanGoesOn(f);
});

test("a request the person stopped while the steer was sent stays stopped when the steer starts its own turn", async (t) => {
  const f = await implementing(t);
  const held = f.holdDispatch();
  f.deliverNextAs({ deliveryMode: "new_turn" });
  const steered = f.service.send("session-1", steer, f.context);
  await held.started;
  // The person's Stop, as it leaves the request.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stopped: true, status: "complete" });
  held.release();
  await steered;
  assert.deepEqual([f.state().stopped, f.state().status, f.state().turnId, f.state().error],
    [true, "complete", "turn-1", undefined]);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  assert.equal(f.sends.length, 2, "nothing continues a stopped plan");
  assert.deepEqual([f.state().stopped, f.state().status, f.state().error], [true, "complete", undefined]);
  assert.equal(assistantRoutingStatusLabel(f.state()), "Stopped.");
});

test("a steer that joins the running turn leaves the request's turn as it is", async (t) => {
  const f = await implementing(t);
  f.deliverNextAs({ deliveryMode: "steer", turnId: "turn-1" });
  await f.service.send("session-1", steer, f.context);
  assert.deepEqual([f.state().status, f.state().turnId], ["working", "turn-1"]);
  assert.deepEqual(f.state().steering.map(({ messageId }) => messageId), ["steer-1"]);
});

const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);

// The engine stopping a turn is an interruption like any other (7 Dec 2026): it ends the request with its reason, and
// the person's next message goes on as a new request (10 Dec 2026: a request no longer waits for Continue).
test("a plan turn its engine stopped with a reason of its own ends its request, saying so, and the person's next message starts a new one", async (t) => {
  const f = await implementing(t);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1, "nothing is sent by itself");
  assert.deepEqual([f.state().status, f.state().delivery, f.state().error, f.state().followup],
    ["complete", "accepted", "The AI engine stopped: The signed-in Claude account changed. Send a message to go on.", undefined]);
  assert.equal(f.state().interruptions.at(-1).cause, "engine");
  const notice = noticeTexts(f).find((text) => text.includes(ACCOUNT_CHANGED));
  assert.match(notice, /^The AI engine stopped at \d\d:\d\d UTC: The signed-in Claude account changed\.\nNot resumed\.$/u);
  // The same end published again decides nothing twice.
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(noticeTexts(f).filter((text) => text.includes(ACCOUNT_CHANGED)).length, 1);
  await f.service.send("session-1", { ...request, messageId: "request-2" }, f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.notEqual(f.sends[1].input.displayMessage, RESUME, "the person's own message, never a resume");
  assert.deepEqual([f.state().messageId, f.state().status, f.state().delivery, f.state().turnId, f.state().error],
    ["request-2", "working", "accepted", "turn-2", undefined]);
});

test("a plan turn the person stopped stays stopped whatever else ended it", async (t) => {
  const f = await implementing(t);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stopped: true });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1);
  assert.deepEqual([f.state().status, f.state().stopped, f.state().error], ["complete", true, undefined]);
  assert.equal(assistantRoutingStatusLabel(f.state()), "Stopped.");
});

// 28 Nov, 12:05: the person switched the workspace's Claude account while the plan's implementation turn ran. The
// engine stopped the turn for it, and every resume of the plan's request was refused: "The selected AI connection
// changed. Cancel this request and send it again." The request kept the connection it was admitted on, though Main
// chat and a goal follow the account connected now. The request now ends with the interruption, and the person's next
// message goes on the account connected now.
const switchAccount = (f, change) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { connectionIdentity: "replacement-account", ...change });
};
const seniorConnection = (f) => (f.state().decision.seniorJuniorPair?.senior ?? f.state().decision).connectionIdentity;

test("after the engine stopped a plan turn because the signed-in account changed, the person's next message goes on the account connected now", async (t) => {
  const f = await implementing(t);
  switchAccount(f);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1, "nothing is sent by itself");
  assert.equal(f.state().status, "complete");
  await f.service.send("session-1", { ...request, messageId: "request-2" }, f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.deepEqual([f.state().messageId, f.state().status, f.state().delivery, f.state().turnId], ["request-2", "working", "accepted", "turn-2"]);
  assert.equal(seniorConnection(f), "replacement-account", "the new request holds to the account connected now");
});

test("a plan's request whose new account cannot be used ends, sending nothing, and the next message goes once the account can be used", async (t) => {
  const f = await implementing(t);
  switchAccount(f, { available: false });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1, "an account the request's person cannot use sends nothing");
  assert.deepEqual([f.state().status, f.state().followup], ["complete", undefined], "nothing is prepared to resume");
  switchAccount(f);
  await f.service.send("session-1", { ...request, messageId: "request-2" }, f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.notEqual(f.sends[1].input.displayMessage, RESUME);
  assert.deepEqual([f.state().messageId, f.state().status], ["request-2", "working"]);
  assert.equal(seniorConnection(f), "replacement-account");
});
