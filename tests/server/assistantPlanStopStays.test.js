import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { end, finish, implementAndReview, planWith, request, tickItems } from "../fixtures/assistantPlanFlow.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planPassesView } from "../../packages/vibe64-terminals/src/server/planPasses.js";
import { workPlanPassItems, workPlanStatusLine, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";

// A plan the person stopped starts again only when they press its own Continue. The owner's chat of 1 Dec: a plan was
// running "Plan: pass Security (2 of 5)", they pressed Stop, then sent an unrelated message ("Update to the latest
// jskit"), and the plan bar went back to "Plan: pass Security (2 of 5)" with the assistant working: the stopped plan
// had resumed by itself. Their rule: "if I STOP a pass, it should only be started if I PRESS a button." It holds for
// every step of a plan the person stops: its passes, Senior's review of it, and an item of its implementation.

const PASSES = ["Security pass: whole app", "Deslop: whole app"];
const MESSAGE = { messageId: "message-2", message: "Update to the latest jskit", submissionKind: "send" };
const ITEMS_PLAN = "Status: active\n# Required-field validation\n\nReject a blank name.\n\n- [ ] Required-name validation\n" +
  "- [ ] Blank-name message\n\n## Technical details\nAdd the check to src/form.js.\n\n## Passes\n\n" +
  PASSES.map((item) => `- [ ] ${item}`).join("\n") + "\n";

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

/**
 * A chat implementing its plan, the first of its two items not built yet: Auto's Junior, or a Senior chat's Senior,
 * works on it now.
 */
async function atItem(t, mode) {
  const f = await fixture(t, { mode }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, ITEMS_PLAN);
  await f.service.send("session-1", request, f.context);
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments[mode === "auto" ? "junior" : "senior"].modelId);
  return f;
}

/** The person presses Stop while the plan's step runs: its turn ends interrupted, and the step waits, paused. */
async function stopStep(f) {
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
    mode: f.state().mode,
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

/**
 * The person stops the plan's running step (`at`: a pass, or an item of its implementation), then sends an ordinary
 * message, which is sent as its own turn, telling its AI that the plan stays paused.
 */
async function messageAfterStop(t, mode, at = atPasses) {
  const f = await at(t, mode);
  await stopStep(f);
  const from = f.sends.length;
  f.context.runtime.store.readConversationTail = conversation;
  await f.service.send("session-1", MESSAGE, f.context);
  assert.equal(f.sends.length, from + 1, "the message is sent");
  assert.equal(f.sends.at(-1).input.messageId, MESSAGE.messageId, "as its own turn");
  assert.match(f.sends.at(-1).input.message, /The person stopped this chat's plan: it stays paused until they choose Continue/u);
  assert.deepEqual(passSends(f, from), [], "no pass runs");
  return { f, from };
}

/**
 * The message's turn ends: its agent reads the open plan, works, reports its outcome with the plan's revisions and
 * ends, as an agent in a chat with an open plan does (Auto's Junior hands its work on; a Senior chat's Senior reports it
 * complete). The plan is paused, so the outcome is the message's own: the request is answered, and nothing of the plan
 * follows it, not Vibe64's check of it by Senior either.
 */
async function answered(f, mode) {
  await finish(f, mode === "auto" ? "handoff" : "complete");
  assert.equal(f.state().status, "complete", "the message's request is answered");
  assert.equal(f.state().planInvolved, false, "its report does not involve the paused plan");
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
    assert.equal(f.sends.length, from + 1, "nothing follows the message's own turn");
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
    assert.equal(f.sends.length, from + 2, "still nothing of the plan");
    assert.equal((await bar(f, { running: false })).headline, "Passes stopped at Security pass (whole app)");

    // Only the plan's Continue, the button, starts the passes again, from the pass that was stopped.
    await f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan's passes.", passAction: "continue", submissionKind: "send" }, f.context);
    assert.deepEqual(passSends(f, from), ["security-pass"]);
    assert.deepEqual([f.state().stage, f.state().status, f.state().pass.item, f.state().planPaused], ["pass", "working", PASSES[0], undefined]);
  });
}

// The same for an item of the plan's implementation: before, Auto refused the message's Junior's handoff naming the
// plan with "The plan stays in Implementation until every item is built: … Implement it", and a Senior chat refused
// its Senior's complete until the plan was reviewed, so the message's own turn went on with the stopped item.
for (const mode of ["senior", "auto"]) {
  test(`${mode}: while an ordinary message sent after Stop at a plan's item runs, the bar says the item is paused, with the plan's Continue`, async (t) => {
    const { f } = await messageAfterStop(t, mode, atItem);
    const running = await bar(f, { running: true });
    assert.deepEqual([running.state, running.headline], ["paused", "Item 1 of 2, Required-name validation paused"]);
    // The card names who pressed Stop, and when on the viewer's clock.
    assert.match(running.supporting, /^Stopped by owner at \d\d:\d\d\. Continue carries it on\.$/u);
    assert.deepEqual([running.primary?.kind, running.primary?.label, running.primary?.enabled], ["passes", "Continue", false]);
    assert.equal(running.secondary?.kind, "stop", "the running answer keeps its Stop");
  });

  test(`${mode}: an ordinary message sent after Stop at a plan's item is answered as its own turn, and only the plan's Continue goes on with the item`, async (t) => {
    const { f, from } = await messageAfterStop(t, mode, atItem);
    await answered(f, mode);
    assert.equal(f.sends.length, from + 1, "nothing follows the message's own turn");
    const plan = await readWorkPlan(f.context);
    assert.deepEqual(workPlanStep(plan), { step: "implementation", item: 1, items: 2, title: "Required-name validation" }, "the plan is as Stop left it");
    assert.equal(workPlanStatusLine(workPlanStep(plan), { request: f.state() }),
      "Paused: item 1 of 2, Required-name validation. Choose Continue to go on");
    const idle = await bar(f, { running: false });
    assert.deepEqual([idle.headline, idle.primary?.kind, idle.primary?.enabled], ["Item 1 of 2, Required-name validation paused", "passes", true]);

    // A second message keeps it paused too.
    f.context.runtime.store.readConversationTail = conversation;
    await f.service.send("session-1", { ...MESSAGE, messageId: "message-3", message: "Thanks. What changed?" }, f.context);
    await answered(f, mode);
    assert.equal(f.sends.length, from + 2, "still nothing of the plan");
    assert.equal((await bar(f, { running: false })).headline, "Item 1 of 2, Required-name validation paused");

    // Only the plan's Continue, the button, goes on with the plan's implementation, from its first item not built.
    await f.service.send("session-1", { messageId: "continue-1", message: "Continue the plan's passes.", passAction: "continue", submissionKind: "send" }, f.context);
    assert.equal(f.sends.length, from + 3);
    const resumed = f.sends.at(-1);
    assert.equal(resumed.selection.modelId, f.assignments[mode === "auto" ? "junior" : "senior"].modelId);
    assert.equal(resumed.input.displayMessage, "Continue implementing the plan.");
    assert.match(resumed.input.message, /Continue implementing the plan from its first item not yet built, item 1 of 2, Required-name validation/u);
    assert.doesNotMatch(resumed.input.message, /stays paused/u);
    assert.deepEqual([f.state().stage, f.state().status, f.state().planInvolved, f.state().planPaused], ["implementation", "working", true, undefined]);
  });
}

// Continue never implements a plan the person hasn't approved. Before, in Auto, with Senior's plan waiting for Implement
// plan, a Stop on an unrelated turn paused the plan's first item as if it had started: the card said "Item 1 of 2, …
// paused" with Continue, and the plan's Continue, after a message, implemented the plan nobody had approved.

/** An Auto chat whose Senior saved a plan that waits for the person's Implement plan. */
async function drafted(t) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, ITEMS_PLAN);
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
  await f.service.send("session-1", { ...request, message: "Make a plan for required-field validation" }, f.context);
  await finish(f, "wait", { explanation: "The saved plan awaits implementation approval." });
  assert.deepEqual([f.state().stage, f.state().status], ["planning", "waiting"]);
  const ready = await bar(f, { running: false });
  assert.deepEqual([ready.headline, ready.primary?.kind], ["Plan ready", "implement"]);
  f.router.respond = async () => ({ ok: true, text: '{"mode":"junior","reason":"implementation"}' });
  f.context.runtime.store.readConversationTail = conversation;
  return f;
}

test("auto: Stop on an unrelated turn while the plan waits for Implement plan pauses nothing of the plan, and only Implement plan starts it", async (t) => {
  const f = await drafted(t);
  const from = f.sends.length;
  await f.service.send("session-1", { messageId: "typo-1", message: "Fix the typo in the page title", submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().stage, f.state().status], ["implementation", "working"]);
  await stopStep(f);
  const plan = await readWorkPlan(f.context);
  // The card offers the plan's own approval step, not a Continue that would implement it.
  const stopped = await bar(f, { running: false });
  assert.deepEqual([stopped.state, stopped.headline, stopped.supporting, stopped.primary?.kind, stopped.primary?.enabled],
    ["plan-ready", "Plan ready", "Implement plan starts item 1 of 2, Required-name validation.", "implement", true]);
  assert.equal(workPlanStatusLine(workPlanStep(plan), { request: f.state() }),
    "Plan ready: approve it to start item 1 of 2, Required-name validation");

  // A message meanwhile is answered as its own turn, which hears nothing of a pause, and the card stays.
  f.context.runtime.store.readConversationTail = conversation;
  await f.service.send("session-1", MESSAGE, f.context);
  assert.doesNotMatch(f.sends.at(-1).input.message, /stays paused/u);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete");
  const idle = await bar(f, { running: false });
  assert.deepEqual([idle.headline, idle.primary?.kind, idle.primary?.enabled], ["Plan ready", "implement", true]);
  assert.equal(f.state().planAwaitsApproval?.revision, plan.revision, "Implement plan sends the plan's revision");

  // The plan's Continue never implements it: the plan has not started.
  const continued = { messageId: "continue-1", message: "Continue the plan's passes.", passAction: "continue", submissionKind: "send" };
  await assert.rejects(f.service.send("session-1", continued, f.context), { code: "vibe64_assistant_routing_plan_passes_not_yet", delivery: "not-sent" });
  assert.equal(f.sends.length, from + 2, "nothing implements the plan");

  // Implement plan, the person's approval, starts it; a Stop after that pauses its item, for Continue.
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the saved plan. I authorize implementation within its agreed scope.",
    planRevision: f.state().planAwaitsApproval.revision, submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().stage, f.state().status, f.state().planInvolved, f.state().planAwaitsApproval],
    ["implementation", "working", true, undefined]);
  await stopStep(f);
  assert.equal((await bar(f, { running: false })).headline, "Item 1 of 2, Required-name validation paused");
});

test("auto: asking in chat to implement the waiting plan approves it once that turn works the plan; until then a Stop leaves Implement plan", async (t) => {
  const f = await drafted(t);
  await f.service.send("session-1", { messageId: "execute-1", message: "Looks good, implement it", submissionKind: "send" }, f.context);
  assert.ok(f.state().planAwaitsApproval, "its turn has not worked the plan yet");
  // Its turn reports the plan's work: the person approved it in chat, and Stop now pauses its item.
  await finish(f, "continue");
  assert.deepEqual([f.state().stage, f.state().status, f.state().planAwaitsApproval], ["implementation", "working", undefined]);
  await stopStep(f);
  const paused = await bar(f, { running: false });
  assert.deepEqual([paused.headline, paused.primary?.kind], ["Item 1 of 2, Required-name validation paused", "continue"]);
});
