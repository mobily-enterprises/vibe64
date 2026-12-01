import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { end, finish, implementAndReview, planWith, request, tickItems } from "../fixtures/assistantPlanFlow.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planPassesView } from "../../packages/vibe64-terminals/src/server/planPasses.js";
import { workPlanPassItems, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";

// A plan the person stopped starts again only when they press its own Continue. The owner's chat of 1 Dec: a plan was
// running "Plan: pass Security (2 of 5)", they pressed Stop, then sent an unrelated message ("Update to the latest
// jskit"), and the plan bar went back to "Plan: pass Security (2 of 5)" with the assistant working: the stopped plan
// had resumed by itself. Their rule: "if I STOP a pass, it should only be started if I PRESS a button."

const PASSES = ["Security pass: whole app", "Deslop: whole app"];
const MESSAGE = { messageId: "message-2", message: "Update to the latest jskit", submissionKind: "send" };

/**
 * A chat at its plan's passes, the first pass running now: Auto's Junior built the plan and Senior reviewed it, or a
 * Senior chat built and reviewed its own.
 */
async function atPasses(t, mode) {
  const f = await fixture(t, { mode }, { readyPlan: false, source: true });
  if (mode === "auto") {
    await implementAndReview(f, PASSES);
  } else {
    await publishPlanFixture(f.context, planWith(PASSES));
    await f.service.send("session-1", request, f.context);
    await f.source.commit("Required-name validation");
    await tickItems(f, "senior");
    await finish(f, "complete");
  }
  assert.deepEqual([f.state().stage, f.state().status, f.state().pass.item], ["pass", "working", PASSES[0]]);
  return f;
}

/** The person presses Stop while the pass runs: its turn ends interrupted, and the pass waits, paused. */
async function stopPass(f) {
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().stopped], ["waiting", true]);
}

/** The bar above the message box, as the chat shows it from the saved request and the plan. */
async function bar(f, { running }) {
  const plan = await readWorkPlan(f.context);
  const items = workPlanPassItems(plan.text);
  return assistantNextStep({
    request: f.state(),
    step: workPlanStep(plan),
    passes: { done: items.filter((item) => item.checked).length, total: items.length },
    running,
    busy: running ? "turn" : ""
  });
}

/** The pass sends since `from`: each a turn that runs one of the plan's passes. */
const passSends = (f, from) => f.sends.slice(from).filter((send) => send.input.genesisTask).map((send) => send.input.genesisTask);

/** The conversation Router reads, as the fixture's own (each turn's end replaces it with that turn's reply). */
const conversation = async () => [{ user: { text: "Please propose validation." },
  messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];

/** The person stops the running pass, then sends an ordinary message, which is sent as its own turn. */
async function messageAfterStop(t, mode) {
  const f = await atPasses(t, mode);
  await stopPass(f);
  const from = f.sends.length;
  f.context.runtime.store.readConversationTail = conversation;
  await f.service.send("session-1", MESSAGE, f.context);
  assert.equal(f.sends.length, from + 1, "the message is sent");
  assert.equal(f.sends.at(-1).input.messageId, MESSAGE.messageId, "as its own turn");
  assert.deepEqual(passSends(f, from), [], "no pass runs");
  return { f, from };
}

/**
 * The message's turn ends: its agent reads the open plan, works, reports its request complete with the plan's
 * revisions and ends, as an agent in a chat with an open plan does (Auto's Junior hands its work to Senior's review,
 * which completes it).
 */
async function answered(f, mode) {
  if (mode === "auto") {
    await finish(f, "handoff");
    assert.equal(f.state().stage, "review", "Auto's own review of the message's work");
  }
  await finish(f, "complete");
}

for (const mode of ["senior", "auto"]) {
  test(`${mode}: while an ordinary message sent after Stop at a pass runs, the bar says the passes are stopped, with their Continue`, async (t) => {
    const { f } = await messageAfterStop(t, mode);
    const running = await bar(f, { running: true });
    assert.equal(running.headline, "Passes stopped at Security pass (whole app)");
    assert.deepEqual([running.primary?.kind, running.primary?.label, running.primary?.enabled], ["passes", "Continue", false]);
    assert.equal(running.secondary?.kind, "stop", "the running answer keeps its Stop");
  });

  test(`${mode}: an ordinary message sent after Stop at a pass is answered as its own turn, and only the plan's Continue starts the passes again`, async (t) => {
    const { f, from } = await messageAfterStop(t, mode);
    await answered(f, mode);
    assert.deepEqual(passSends(f, from), [], "nothing starts a pass by itself");
    assert.equal(f.state().status, "complete", "the message's request is answered");
    const plan = await readWorkPlan(f.context);
    assert.deepEqual(workPlanPassItems(plan.text).map(({ checked }) => checked), [false, false], "the plan is as Stop left it");
    assert.deepEqual(planPassesView(plan, f.state(), f.genesis).passes.map(({ state }) => state), ["paused", ""]);
    const idle = await bar(f, { running: false });
    assert.equal(idle.headline, "Passes stopped at Security pass (whole app)");
    assert.deepEqual([idle.primary?.kind, idle.primary?.enabled], ["passes", true]);

    // A second message keeps it paused too.
    f.context.runtime.store.readConversationTail = conversation;
    await f.service.send("session-1", { ...MESSAGE, messageId: "message-3", message: "Thanks. What changed?" }, f.context);
    await answered(f, mode);
    assert.deepEqual(passSends(f, from), [], "still no pass");
    assert.equal((await bar(f, { running: false })).headline, "Passes stopped at Security pass (whole app)");

    // Only the plan's Continue, the button, starts the passes again, from the pass that was stopped.
    await f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan's passes.", passAction: "continue", submissionKind: "send" }, f.context);
    assert.deepEqual(passSends(f, from), ["security-pass"]);
    assert.deepEqual([f.state().stage, f.state().status, f.state().pass.item, f.state().planPaused], ["pass", "working", PASSES[0], undefined]);
  });
}
