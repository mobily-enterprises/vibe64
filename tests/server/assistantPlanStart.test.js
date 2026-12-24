import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, planDocument, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { workPlanStatusLine, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { planRunState, planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";

// A plan the person approves by asking in chat is Building as soon as the turn starts it, as Implement plan makes it.
// 11 Dec 2026, a project on pass: the person said "go ahead with Plan B" in chat, the AI started four helpers on its first
// items and said "Plan B has started", and the plan bar said "Plan not started yet" for the whole turn, because the plan
// was marked Building only when the turn ended.
const asked = { messageId: "request-1", message: "Go ahead with the plan", submissionKind: "send" };
// The fixture's plan with its one item not built yet, as Plan B was when the person approved it.
// Its Status line first, where the plan command writes it, so a write of its ticks changes nothing else.
const notBuilt = "Status: active\n" + planDocument().replace("Status: active\n", "")
  .replace("- [x] Required-name validation", "- [ ] Required-name validation\n  Depends on: none");
const routed = (f, decision) => { f.router.respond = async () => ({ ok: true, text: JSON.stringify(decision) }); };
const barLine = async (f, running = true) => {
  const step = workPlanStep(await readWorkPlan(f.context));
  const planState = await readPlanState(f.context);
  return workPlanStatusLine(planState ? { ...step, planState } : step, { running });
};
// The AI's half tick of the plan's one item, written from its own read as the agent writes it.
const tick = async (plan, revisions) => {
  const read = await plan({ operation: "read" });
  return plan({ operation: "write", text: read.text.replace("- [ ] Required-name validation", "- [~] Required-name validation"), ...await revisions() });
};
// Where the plan's record leaves it: working, checking, waiting or paused (planRunState).
const runState = async (f) => planRunState(await readPlanState(f.context));
const end = (state, result = "completed") => ({ payload: { agentRun: { active: false, state: result, providerTurnId: state.turnId } } });

test("a plan the person asks for in chat is Building from the moment the turn starts it, and its bar says so", async t => {
  const f = await fixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, notBuilt);
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  assert.match(f.sends[0].input.message, /When the person asks in chat to build or implement the plan \(rather than with Implement plan\), run vibe64-helper plan start before any work on it/u,
    "the implementing turn is told to start the plan");
  assert.equal(await readPlanState(f.context), null);
  assert.match(await barLine(f), /^Plan not started yet/u, "before the start, as on that project");
  const { plan } = await planCommands(f);
  const started = await plan({ operation: "start" });
  assert.deepEqual([started.ok, started.state, started.started, started.message], [true, "building", true, "The plan is Building: start every ready item."]);
  assert.deepEqual(await readPlanState(f.context).then(({ on, phase }) => [on, phase]), [true, "building"]);
  assert.equal(await barLine(f), "Plan: working · 0 of 1 built");
  // Starting it again changes nothing: it is running already.
  const again = await plan({ operation: "start" });
  assert.deepEqual([again.state, again.started, again.message], ["building", false, "The plan is running already."]);
});

test("plan start leaves a plan waiting for the person as it is, and never turns a paused plan back on", async t => {
  const f = await fixture(t, { mode: "auto" });
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  const { plan } = await planCommands(f);
  // Waiting for the person, the plan is on: plan start changes nothing, and the person's next message carries it on.
  const waiting = { on: true, phase: "checking", waiting: planWaiting({ kind: "check-failed", message: "The final check failed." }) };
  await writePlanState(f.context, waiting);
  const started = await plan({ operation: "start" });
  assert.deepEqual([started.ok, started.started, started.state], [true, false, "checking"]);
  assert.equal(await runState(f), "waiting");
  // Paused, only the person's Resume turns it back on.
  await writePlanState(f.context, { on: false, phase: "building" });
  await assert.rejects(plan({ operation: "start" }), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_paused");
    assert.match(error.message, /^The person paused this plan: only their Resume turns it back on\./u);
    return true;
  });
  assert.equal(await runState(f), "paused");
});

// The owner, 22 Dec 2026: a cheap turn may act at once. A turn that answered a question starts the plan the person asked
// it to build, as any turn does: there is no act handoff to another turn.
test("a turn that answered a question starts the plan it is asked to build, and nothing hands the build on", async t => {
  const f = await fixture(t, { mode: "auto" });
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  const { plan } = await planCommands(f);
  await assert.rejects(plan({ operation: "act" }), { code: "vibe64_work_plan_operation_unknown" });
  const started = await plan({ operation: "start" });
  assert.deepEqual([started.ok, started.started, started.state], [true, true, "building"]);
  assert.equal(await runState(f), "working");
});

test("with no active plan, plan start is refused and changes nothing", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  const { plan } = await planCommands(f);
  await assert.rejects(plan({ operation: "start" }), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_no_plan");
    return true;
  });
  assert.equal(await readPlanState(f.context), null);
});

test("a turn that is not the running request's starts no plan", async t => {
  const f = await fixture(t, { mode: "auto" });
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  await assert.rejects(f.service.startPlan("session-1", { messageId: "another-request", turnId: f.state().turnId }, f.context), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_turn_inactive");
    return true;
  });
  assert.equal(await readPlanState(f.context), null);
});

// A Genesis pass builds its own plan, so its own turn starts it; so do Deslop and the UI pass run by name from Passes,
// whose deep run's checklist is the plan (the catch-up review, 23 Dec 2026). Typed on their own they stay outside the
// plan, and their turn's plan start changes nothing.
test("a Genesis pass's own turn starts its plan, Deslop and the UI pass run from Passes too; typed ones start none", async t => {
  const pass = await fixture(t, { mode: "senior" });
  await pass.service.send("session-1", { ...asked, genesisTask: "quality-pass", message: "Quality pass the whole app." }, pass.context);
  const passState = pass.state();
  assert.equal(passState.task, "quality-pass");
  pass.agent.sessionState = async () => ({ turn: { active: true, id: passState.turnId } });
  const started = await pass.service.startPlan("session-1", { messageId: passState.messageId, turnId: passState.turnId }, pass.context);
  assert.deepEqual([started.ok, started.started, started.state], [true, true, "building"]);
  assert.equal(await runState(pass), "working");

  for (const [genesisTask, message] of [["deslop", "Deslop the whole app."], ["ui-pass", "Run the UI pass on the whole app."]]) {
    const f = await fixture(t, { mode: "senior" });
    await f.service.send("session-1", { ...asked, genesisTask, message }, f.context);
    const state = f.state();
    assert.equal(state.task, genesisTask);
    f.agent.sessionState = async () => ({ turn: { active: true, id: state.turnId } });
    const run = await f.service.startPlan("session-1", { messageId: state.messageId, turnId: state.turnId }, f.context);
    assert.deepEqual([run.ok, run.started, run.state], [true, true, "building"], genesisTask);
  }
  for (const [task, message] of [["deslop", "Deslop"], ["ui-pass", "UI pass"]]) {
    const f = await fixture(t, { mode: "senior" });
    await f.service.send("session-1", { ...asked, message }, f.context);
    const state = f.state();
    assert.equal(state.task, task);
    f.agent.sessionState = async () => ({ turn: { active: true, id: state.turnId } });
    await assert.rejects(f.service.startPlan("session-1", { messageId: state.messageId, turnId: state.turnId }, f.context), {
      code: "vibe64_assistant_plan_start_task",
      message: "Deslop or the UI pass typed on its own does not start the plan: nothing changed."
    }, task);
    assert.equal(await readPlanState(f.context), null, task);
  }
});

// 11 Dec 2026, a person on a workspace: in a Senior chat (every request an implementation workflow), "Make a small plan
// with one item ... Don't build it yet: wait for me to approve it." The Senior saved the plan and reported wait with its
// revisions; the report was taken for work on the plan, which went Building and stopped as the turn ended ("the AI ended
// its turn without finishing", Retry). Its first report was also refused for an npm test an earlier turn ran.
test("a Senior chat's turn that makes a plan and waits for approval leaves it ready: a report never starts a plan", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, turnShellRuns: {
    start: async () => ({}),
    // Only an unbounded read finds the earlier turn's npm test: this turn's transcripts since its start hold none.
    wholeSuiteRuns: async (_context, cursors) => cursors ? [] : ["npm test"]
  } });
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send",
    message: "Make a small plan with one item. Don't build it yet: wait for me to approve it." }, f.context);
  assert.equal(f.state().stage, "implementation");
  const { plan } = await planCommands(f);
  await plan({ operation: "new", text: notBuilt });
  await reportOutcome(f, "wait", { involved: true, explanation: "Saved the plan. It waits for your approval." });
  assert.equal(await readPlanState(f.context), null, "the report started nothing");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(await readPlanState(f.context), null, "not stopped: never started");
  assert.equal(f.state().status, "complete");
  assert.match(await barLine(f, false), /^Plan ready: approve it to start /u);
});

// 23 Dec 2026, the live proof's case 7c: the person asked a Senior chat only to add an item to a ready plan; the turn
// reported continue, its next turn was told "Continue implementation." and "Continue the authorised work", ticked an item
// built, and the plan was Building with no Implement plan. A plan that is not Building is not a request's to build: the
// turn after continue goes on with the request as the person asked it, and its words never send it to build the plan.
test("a turn that reports continue on a ready plan it only amended goes on with the person's request, never the plan's build", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(f.context, notBuilt);
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send",
    message: "Add an item to the plan: a blank surname is refused." }, f.context);
  const { plan, revisions } = await planCommands(f);
  const read = await plan({ operation: "read" });
  await plan({ operation: "write", ...await revisions(),
    text: read.text.replace("  Depends on: none", "  Depends on: none\n- [ ] Blank-surname validation\n  Depends on: none") });
  await reportOutcome(f, "continue", { involved: true, explanation: "Added the item; the plan still needs checking." });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const next = f.sends.at(-1).input;
  assert.equal(f.sends.length, 2, "the request's next turn");
  assert.equal(next.displayMessage, "Continue the request.");
  assert.doesNotMatch(next.message, /Continue the authorised work|Continue implementation/u);
  assert.match(next.message, /Continue the person's request from its current state, as they asked it; preserve completed work and do not reduce scope\. The plan is not being built: build none of its items unless they asked for that, and then run vibe64-helper plan start before any work on it\./u);
  assert.equal(await readPlanState(f.context), null, "the plan is still ready");
  // A plan that is Building goes on with its build.
  await writePlanState(f.context, { on: true, phase: "building" });
  await reportOutcome(f, "continue", { involved: true, explanation: "Checked the new item." });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.at(-1).input.displayMessage, "Continue implementation.");
  assert.match(f.sends.at(-1).input.message, /Continue the authorised work from its current state/u);
});

// 23 Dec 2026, the live proof's case 7c on Claude Code 2.1.308: asked only to add an item to a ready plan, Sonnet
// reported complete, which was refused as an unfinished plan ("The plan stays in Implementation until every item is
// proven"); the continue it could still report was sent on as the plan's build, and the plan was built, reviewed and
// archived with no Implement plan. On a plan nothing started, complete is the request's own report.
test("asked only to add an item to a ready plan, the turn's complete is accepted: the request ends, and the plan stays ready with nothing built", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(f.context, notBuilt);
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send",
    message: "Add an item to the plan: a blank surname is refused." }, f.context);
  const { plan, revisions } = await planCommands(f);
  const read = await plan({ operation: "read" });
  await plan({ operation: "write", ...await revisions(),
    text: read.text.replace("  Depends on: none", "  Depends on: none\n- [ ] Blank-surname validation\n  Depends on: none") });
  const reported = await reportOutcome(f, "complete", { involved: true, explanation: "Added the blank-surname item to the plan." });
  assert.equal(reported.outcome.decision, "complete");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().status, f.sends.length], ["complete", 1], "the request ends; nothing more is sent");
  assert.equal(await readPlanState(f.context), null, "the plan is still ready");
  const step = workPlanStep(await readWorkPlan(f.context));
  assert.deepEqual([step.step, step.items, step.built], ["implementation", 2, 0], "the item is added and nothing is built");
  assert.match(await barLine(f, false), /^Plan ready: /u);
});

// Only an explicit start builds a plan (23 Dec 2026): a tick that marks an item built on a plan nothing started is
// refused before it is saved, naming plan start; the turn the person asked in chat to build it (a project, 11 Dec 2026, which
// built Plan B without starting it) starts it, and its plan is Building from that first tick, as the backstop had it.
test("a turn's tick that marks an item built on a plan nothing started is refused, naming plan start; once started it saves", async t => {
  const f = await fixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, notBuilt);
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  const { plan, revisions } = await planCommands(f);
  await assert.rejects(tick(plan, revisions), error => error.code === "vibe64_work_plan_not_started" &&
    /then run vibe64-helper plan start before any work on it and tick again/u.test(error.message));
  assert.equal(await readPlanState(f.context), null, "nothing started");
  assert.match((await readWorkPlan(f.context)).text, /- \[ \] Required-name validation/u, "nothing saved");
  assert.equal((await plan({ operation: "start" })).ok, true);
  await tick(plan, revisions);
  assert.equal(await runState(f), "working");
  assert.equal(await barLine(f), "Plan: working · 1 of 1 built, 0 proven");
});

// A pass the person started makes its plan to build it (Genesis's deep run and Master pass): its plan new is the start
// plan start would record, so its first built tick is saved. Outside a pass, a new plan is still only ready.
test("a plan a pass's turn makes with plan new is Building at once, so its first built tick saves; outside a pass it is refused", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send", genesisTask: "quality-pass",
    message: "Quality pass the whole app." }, f.context);
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "new", text: notBuilt });
  assert.equal(await runState(f), "working", "the pass's plan is Building");
  assert.equal(f.state().planInvolved, true, "the request is the plan's, as plan start makes it");
  await tick(plan, revisions);
  assert.match((await readWorkPlan(f.context)).text, /- \[~\] Required-name validation/u, "the first built tick is saved");

  const other = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await other.service.send("session-1", { messageId: "request-1", submissionKind: "send",
    message: "Make a plan with one item." }, other.context);
  const own = await planCommands(other);
  await own.plan({ operation: "new", text: notBuilt });
  assert.equal(await readPlanState(other.context), null, "outside a pass the new plan is only ready");
  await assert.rejects(tick(own.plan, own.revisions), { code: "vibe64_work_plan_not_started" });
});

// 23 Dec 2026, the live proof's case 7c: asked only to add an item, a turn ticked another built; the plan stays ready.
test("a turn asked only to change a ready plan can change it, but its tick that marks an item built is refused", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await publishPlanFixture(f.context, notBuilt);
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send",
    message: "Add an item to the plan: a blank surname is refused." }, f.context);
  const { plan, revisions } = await planCommands(f);
  const read = await plan({ operation: "read" });
  const amended = read.text.replace("  Depends on: none", "  Depends on: none\n- [ ] Blank-surname validation\n  Depends on: none");
  await plan({ operation: "write", ...await revisions(), text: amended });
  await assert.rejects(plan({ operation: "write", ...await revisions(), text: amended.replace("- [ ] Required-name", "- [~] Required-name") }),
    error => error.code === "vibe64_work_plan_not_started");
  assert.equal(await readPlanState(f.context), null);
  assert.match(await barLine(f, false), /^Plan ready: /u);
});

test("a tick on a paused plan leaves it paused: only the person's Resume turns it back on", async t => {
  const f = await fixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, notBuilt);
  routed(f, { mode: "junior" });
  await f.service.send("session-1", asked, f.context);
  await writePlanState(f.context, { on: false, phase: "building",
    waiting: planWaiting({ kind: "ended", why: "you stopped the AI's turn", message: "Stopped at your request." }) });
  const { plan, revisions } = await planCommands(f);
  await tick(plan, revisions);
  assert.equal((await readWorkPlan(f.context)).text.includes("- [~] Required-name validation"), true, "the tick is kept");
  assert.equal(await runState(f), "paused", "the plan stays paused");
});

// The owner, 11 Dec 2026: the plan's state is not whose turn it is, so it stays Building through an amendment, and the
// bar counts the amended plan's items. Since the owner's 22 Dec 2026 decision that a level is only a choice of model,
// the building turn makes the amendment itself, with no handoff to Senior.
test("an amendment while the plan is Building is the building turn's own, and the plan stays Building throughout", async t => {
  const f = await fixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, notBuilt);
  const current = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: current.revision }, f.context);
  assert.equal(await runState(f), "working", "Implement plan starts it");
  const { plan, revisions } = await planCommands(f);
  // Junior is asked for a change of scope while it builds: it makes the change itself.
  const read = await plan({ operation: "read" });
  await plan({ operation: "write", ...await revisions(), text: read.text.replace("- [ ] Required-name validation\n  Depends on: none",
    "- [ ] Required-name validation\n  Depends on: none\n- [ ] Trim the name before checking it\n  Depends on: none") });
  assert.equal(await runState(f), "working", "the amendment keeps it Building");
  await reportOutcome(f, "continue", { involved: true, explanation: "Added the trim item." });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().stage, f.state().resolvedMode, f.state().status], ["implementation", "junior", "working"]);
  assert.equal(f.sends.length, 2, "Junior's next turn, no Senior turn");
  assert.equal(await runState(f), "working");
  assert.equal(await barLine(f), "Plan: working · 0 of 2 built");
  await tick(plan, revisions);
  assert.equal(await barLine(f), "Plan: working · 1 of 2 built", "the bar counts as Junior ticks");
});

// 11 Dec 2026, a project: "Make a plan with two items ... and build it straight away"; the AI saved the plan and started
// it, the bar said "Plan: building · 0 of 2 built", and the person's Stop ended the request but left the plan Building,
// with nothing running and no Retry: the request's own fields said it wasn't the plan's. The plan's state decides
// (worksPlan): Building, the chat's request is the plan's, and plan start marks it so (`planInvolved`), so it stays the
// plan's once the person pauses it.
// Stop is the person's act and leaves the plan waiting for them; a turn that ends without reporting moves nothing (the
// owner, 22 Dec 2026): the plan builds on, and its request reads as the AI having stopped without saying where it got.
test("a plan the AI started is the chat's request's: Stop leaves it waiting for the person; a turn that ends unfinished leaves it building, for Continue", async t => {
  for (const ending of ["stop", "ended"]) {
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
    await f.service.send("session-1", { messageId: "request-1", submissionKind: "send",
      message: "Make a plan with two items and build it straight away." }, f.context);
    const { plan } = await planCommands(f);
    await plan({ operation: "new", text: notBuilt });
    assert.equal(f.state().planInvolved, false, "not the plan's before it starts");
    await plan({ operation: "start" });
    assert.equal(await runState(f), "working", ending);
    assert.equal(f.state().planInvolved, true, "plan start makes the request the plan's");
    if (ending === "stop") await f.service.stop("session-1", f.context);
    await f.service.afterTurn("session-1", end(f.state(), ending === "stop" ? "interrupted" : "completed"), f.context);
    const { on, waiting } = await readPlanState(f.context);
    if (ending === "stop") {
      assert.deepEqual([on, waiting.kind, waiting.why], [true, "ended", "you stopped the AI's turn"], ending);
      assert.match(await barLine(f, false), /^Waiting for you: /u, ending);
    } else {
      assert.deepEqual([on, waiting, requestView(f.state(), { reports: true })], [true, undefined, "unreported"], ending);
      assert.doesNotMatch(await barLine(f, false), /^Waiting for you: /u, ending);
    }
  }
});

// 23 Dec 2026, the plan's Review: a pass's plan new swallowed a refused automatic start, so the AI heard nothing until its
// first built tick was refused for a plan nothing started. The refusal is logged and in the plan new's own answer.
test("a pass's plan new whose automatic start is refused is logged and tells the AI at once", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send", genesisTask: "quality-pass",
    message: "Quality pass the whole app." }, f.context);
  const warned = [];
  const logger = { debug() {}, info() {}, error() {}, warn: (fields, message) => warned.push({ fields, message }), child() { return this; } };
  const refusal = Object.assign(new Error("The plan is paused: only the person's Resume turns it back on."), { code: "vibe64_assistant_plan_start_paused" });
  const { plan } = await planCommands(f, { logger, startPlan: async () => { throw refusal; } });
  const answer = await plan({ operation: "new", text: notBuilt });
  assert.deepEqual(answer.planStartRefused, { code: "vibe64_assistant_plan_start_paused",
    message: "Vibe64 could not start this pass's plan: The plan is paused: only the person's Resume turns it back on. " +
      "Its built ticks are refused until it starts." });
  assert.equal(warned.length, 1, "the refusal is logged");
  assert.equal(warned[0].fields.code, "vibe64_assistant_plan_start_paused");
  assert.equal(await readPlanState(f.context), null, "the plan stays ready");
});

// 23 Dec 2026, the plan's second review: the automatic start ran for any recorded pass request, also one that had ended
// (stopped as the plan new ran).
test("a pass's plan new after its request ended starts nothing and says nothing of a start", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", submissionKind: "send", genesisTask: "quality-pass",
    message: "Quality pass the whole app." }, f.context);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stopped: true });
  let starts = 0;
  const { plan } = await planCommands(f, { startPlan: async () => { starts += 1; return { started: true }; } });
  const answer = await plan({ operation: "new", text: notBuilt });
  assert.equal(starts, 0, "no automatic start for an ended request");
  assert.equal(answer.planStartRefused, undefined);
  assert.equal(await readPlanState(f.context), null, "the plan stays ready");
});
