import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { completePlan, planWith, tickItems, writePlan } from "../fixtures/assistantPlanFlow.js";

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

// A message is a request of its own (22 Dec 2026, case 7): beside a turn no open request owns, it ends that turn and
// goes as the chat's new request, never as steering of a request that ended (until then, the ended request took the
// steer's turn as its own).
test("a steer beside the turn of a request that already ended ends that turn and goes as a new request, which carries the plan on", async (t) => {
  const f = await implementing(t);
  await f.service.afterTurn("session-1", end("turn-1", "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().error],
    ["complete", "accepted", "The implementation turn interrupted. Send a message to go on."]);
  // The engine still reports turn-1 running until it is interrupted.
  f.agent.sessionState = async () => (f.interrupts.length ? { turn: { active: false } } : { turn: { active: true, id: "turn-1" } });
  await f.service.send("session-1", steer, f.context);
  assert.equal(f.interrupts.length, 1);
  assert.deepEqual([f.state().messageId, f.state().status, f.state().delivery, f.state().turnId, f.state().error],
    [steer.messageId, "working", "accepted", "turn-2", undefined]);
  await reportOutcome(f, "continue", { involved: true });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  assert.deepEqual([f.sends.length, f.sends[2].input.displayMessage], [3, "Continue implementation."], "the plan's next turn");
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

// 12 Dec 2026, a Claude chat in Auto: Senior's turn changing a building plan reported handoff and gave its last reply,
// and the person's message 9 s later was steered into that turn as it ended; the engine started it as a turn of its
// own. The end of Senior's turn then sent Junior's implementation, which was refused because the person's turn ran, and
// the plan stopped: "the AI ended its turn without finishing. The plan's next turn couldn't start: Wait for the current
// turn to finish before sending a new request." A plan's next step refused because the person's own turn runs stops
// nothing: that turn carries the plan, and the step starts when it ends. Refused beside any other turn, the plan waits
// for the person.
const person = { messageId: "steer-2", message: "Ah it doesn't kill them but it hides them all", submissionKind: "steer" };
const BUSY = "The plan's next turn couldn't start: Wait for the current turn to finish before sending a new request.";
const steered = (text) => text.includes(`Accepted steering: ${JSON.stringify([{ messageId: person.messageId, text: person.message }])}`);
// Where the plan's record leaves it (working, checking, waiting or paused), and why it waits.
const planState = async (f) => planRunState(await readPlanState(f.context));
const stopMessage = async (f) => (await readPlanState(f.context))?.waiting?.message || "the plan does not wait";

/**
 * A plan building in Auto: Implement plan sent Junior's implementation, turn-1, of its one item, open or, with
 * `proven`, already proven. `options` are the routing fixture's.
 */
async function building(t, { proven = false, ...options } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, ...options });
  await publishPlanFixture(f.context, proven ? planWith() : planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", { ...request, messageId: "plan-1", planRevision: revision }, f.context);
  assert.deepEqual([await planState(f), f.state().stage, f.state().turnId], ["working", "implementation", "turn-1"]);
  return f;
}

/**
 * The person's message, steered into the plan's turn `turnId` as it ends, which the engine starts as a turn of its
 * own; that turn runs from then on. Returns its id.
 */
async function personSpeaks(f, turnId, input = person) {
  f.agent.sessionState = running(turnId);
  f.deliverNextAs({ deliveryMode: "new_turn" });
  await f.service.send("session-1", input, f.context);
  const own = `turn-${f.sends.length}`;
  f.agent.sessionState = running(own);
  return own;
}

/**
 * The person's turn runs beside the plan's ended turn, as its engine says, nothing else started, and the plan's step,
 * prepared, waits unsent for the engine to be idle again (one truth, 22 Dec 2026: the request never takes another turn
 * as its own).
 */
async function carriedBy(f, own, sends, stage) {
  assert.equal(await planState(f), "working", await stopMessage(f));
  assert.equal(f.sends.length, sends, "nothing starts beside the person's turn");
  assert.equal((await f.agent.sessionState("session-1", f.context)).turn.id, own, "that turn runs");
  assert.deepEqual([f.state().status, f.state().delivery, f.state().stage, f.state().error], ["working", "pending", stage, undefined]);
}

/**
 * Junior hands the building plan's change to Senior, whose planning turn, turn-2, changes the plan and reports handoff,
 * with no progress (the count of turns without progress is one); turn-2 still runs.
 */
async function seniorChanged(t) {
  const f = await building(t);
  f.agent.sessionState = running("turn-1");
  await f.service.handPlanToSenior("session-1", { messageId: "plan-1", turnId: "turn-1", operation: "write" }, f.context);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.deepEqual([f.state().stage, f.state().resumeImplementation, f.state().turnId], ["planning", true, "turn-2"]);
  await writePlan(f, (text) => text.replace("- [ ] Required-name validation", "- [ ] Required-name validation\n- [ ] Blank surname"), "senior");
  await reportOutcome(f, "handoff", { involved: true, progress: false });
  return f;
}

test("the person's message that starts a turn of its own as Senior's change to a building plan ends stops nothing: Junior's implementation starts when that turn ends", async (t) => {
  const f = await seniorChanged(t);
  const own = await personSpeaks(f, "turn-2");
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  await carriedBy(f, own, 3, "implementation");
  // The person's turn answers and ends: Junior's implementation starts by itself, with the message as accepted steering,
  // and the person's turn counts as no turn without progress.
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(own), f.context);
  assert.equal(f.sends.length, 4, await stopMessage(f));
  assert.equal(f.sends[3].input.displayMessage, "Continue implementation.");
  assert.equal(f.sends[3].selection.modelId, f.assignments.junior.modelId);
  assert.ok(steered(f.sends[3].input.message), "the step names the person's message");
  assert.deepEqual([f.state().stage, f.state().resolvedMode, f.state().turnId, f.state().stalledTurns], ["implementation", "junior", "turn-4", 1]);
  assert.equal(await planState(f), "working");
  // The same ends published again decide nothing twice.
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  await f.service.afterTurn("session-1", end(own), f.context);
  assert.equal(f.sends.length, 4);
});

test("the person's message that starts a turn of its own as a building plan's turn ends stops nothing: the plan's next turn, or its Review and Deslop, starts when it ends", async (t) => {
  for (const [decision, proven, next] of [["continue", false, "Continue implementation."], ["handoff", true, "Senior reviews and deslops the plan's changes."]]) {
    const f = await building(t, { proven });
    await reportOutcome(f, decision, { involved: true });
    const own = await personSpeaks(f, "turn-1");
    await f.service.afterTurn("session-1", end("turn-1"), f.context);
    await carriedBy(f, own, 2, decision === "continue" ? "implementation" : "review");
    f.agent.sessionState = idle;
    await f.service.afterTurn("session-1", end(own), f.context);
    assert.equal(f.sends.length, 3, await stopMessage(f));
    assert.equal(f.sends[2].input.displayMessage, next, decision);
    assert.ok(steered(f.sends[2].input.message), decision);
    assert.equal(await planState(f), "working", decision);
  }
});

test("the person's message that starts a turn of its own as a turn hands the plan to Senior stops nothing: Senior's change starts when that turn ends", async (t) => {
  const f = await building(t);
  f.agent.sessionState = running("turn-1");
  await f.service.handPlanToSenior("session-1", { messageId: "plan-1", turnId: "turn-1", operation: "write" }, f.context);
  const own = await personSpeaks(f, "turn-1");
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  await carriedBy(f, own, 2, "planning");
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(own), f.context);
  assert.equal(f.sends.length, 3, await stopMessage(f));
  assert.equal(f.sends[2].selection.modelId, f.assignments.senior.modelId);
  assert.ok(steered(f.sends[2].input.message));
  // Senior's change, once saved and reported, resumes the implementation as it always does.
  assert.deepEqual([f.state().stage, f.state().resumeImplementation], ["planning", true]);
  assert.equal(await planState(f), "working");
});

test("the plan's final check an AI turn runs waits for the person's own turn the same way, then starts", async (t) => {
  // A host with no check runner: an AI turn runs the plan's final check, once its Review and Deslop completed the plan.
  const f = await building(t, { proven: true, checkRunner: null });
  await reportOutcome(f, "handoff", { involved: true });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().turnId], ["review", true, "turn-2"]);
  await tickItems(f);
  await completePlan(f);
  await reportOutcome(f, "complete", { involved: true });
  const review = f.state().followup.messageId;
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: review, text: "Review and Deslop." },
    assistant: { text: "Reviewed." }, messages: [{ role: "assistant", text: "Reviewed." }] }];
  const own = await personSpeaks(f, "turn-2");
  await f.service.afterTurn("session-1", end("turn-2"), f.context);
  assert.equal(await planState(f), "checking", await stopMessage(f));
  assert.equal(f.sends.length, 3, "no check turn beside the person's turn");
  assert.deepEqual([f.state().status, f.state().delivery, (await f.agent.sessionState("session-1", f.context)).turn.id], ["working", "pending", own]);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(own), f.context);
  assert.equal(f.sends.length, 4, await stopMessage(f));
  assert.equal(f.sends[3].input.displayMessage, "Run the plan's final check.");
  assert.equal(await planState(f), "checking");
});

test("a plan's next step refused because a turn that is not the person's runs leaves the plan waiting for the person, saying why", async (t) => {
  // A turn no message of the person's started (a goal's, say) runs as the plan's turn ends.
  const f = await building(t);
  await reportOutcome(f, "continue", { involved: true });
  f.agent.sessionState = running("turn-goal");
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.equal(await stopMessage(f), BUSY);
  assert.deepEqual([await planState(f), (await readPlanState(f.context)).waiting.why], ["waiting", "the plan's next turn couldn't start"]);
  assert.equal(f.state().status, "complete");
  // Another session's message steered into Senior's turn as it ends, which the engine starts as a turn of its own: not
  // the person's either.
  const g = await seniorChanged(t);
  await personSpeaks(g, "turn-2", { messageId: "project-1", message: "From project online (session other)\n\nHello",
    displayMessage: "Hello", turnMetadata: { projectMessage: { sourceProject: "online", sourceSession: "other", messageId: "project-1",
      body: "Hello", direction: "received" } } });
  await g.service.afterTurn("session-1", end("turn-2"), g.context);
  assert.equal(await stopMessage(g), BUSY);
});

// 19 Dec 2026, a Claude chat (shop): the implementing turn reported handoff and ended, then Claude Code
// resumed that same turn by itself for a second (a background task's notice: "The old monitor has expired"), so the
// plan's Review and Deslop, sent in that second, was refused (vibe64_assistant_routing_turn_active) and the plan waited
// for the person: "the plan's next turn couldn't start". The plan's own turn, resumed by its engine, carries the plan
// as the person's own turn does: the step starts when it ends again.
test("a plan's next step refused because its engine resumed the plan's own turn starts when that turn ends again", async (t) => {
  const f = await building(t, { proven: true });
  await reportOutcome(f, "handoff", { involved: true });
  f.agent.sessionState = running("turn-1");
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  await carriedBy(f, "turn-1", 1, "review");
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.equal(f.sends.length, 2, await stopMessage(f));
  assert.equal(f.sends[1].input.displayMessage, "Senior reviews and deslops the plan's changes.");
  assert.equal(await planState(f), "working");
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.equal(f.sends.length, 2, "an end published again decides nothing twice");
});

// 22 Dec 2026, an Auto chat's Junior, working with no plan, reported handoff, then
// the person's questions joined its running turn as steers, which threw the report away (item 31), and the turn ended
// answering them. With no plan to go on with, the request ended "The implementation turn ended without reporting how
// far it got. Send a message to go on." and the chat read "Stopped before it finished.", though the work was done. A
// steered turn that ends without a newer report keeps the one it made.
test("an Auto turn with no plan that reported, then answered the person's steers, ends with its report, not as unfinished", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "junior", reason: "implementation" }) });
  await f.service.send("session-1", request, f.context);
  assert.deepEqual([f.state().resolvedMode, f.state().stage, f.state().workflow], ["junior", "implementation", true]);
  await reportOutcome(f, "handoff");
  f.agent.sessionState = running(f.state().turnId);
  f.deliverNextAs({ deliveryMode: "steer", turnId: f.state().turnId });
  await f.service.send("session-1", steer, f.context);
  const sent = f.sends.length;
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(f.state().turnId), f.context);
  assert.equal(f.state().status, "complete");
  assert.equal(f.state().error, undefined, "no unfinished turn");
  assert.notEqual(assistantRoutingStatusLabel(f.state()), "Stopped before it finished.");
  assert.equal(f.sends.length, sent, "nothing more is sent: the report was handoff");
});
