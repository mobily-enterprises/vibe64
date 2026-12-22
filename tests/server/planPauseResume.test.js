import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { completePlan, end, finish, planWith, request, startPlan, tickItems } from "../fixtures/assistantPlanFlow.js";

// Pause and Resume (15 Dec 2026): only the person turns the plan off and on. Pause lets the running turn, or a running
// final check, finish and record its result, and starts nothing after it; while paused a message is ordinary chat, whose
// turn may neither tick the plan on nor report it finished. Resume turns it on, and with nothing of the plan running it
// starts the plan's next step (its implementation, its Review and Deslop or its final check). Stop leaves the flag alone.

const PAUSED_NOTE = "This chat's plan is paused by the person: answer or do what they ask without working the plan, " +
  "and don't tick it or report it finished.";
// A plan with one item still to build, which Implement plan starts.
const OPEN_PLAN = "Status: active\n# Contact threads\n\nOne thread per contact; the agreed required-field rule stays.\n\n" +
  "- [ ] Store threads in the database\n\n## Technical details\nGroup messages by contact id.\n";
// What Router reads of the chat: the agreed rule it checks for (the fixture's own conversation).
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
const control = (f, planAction, extra = {}) => f.service.send("session-1",
  { messageId: `${planAction}-${f.sends.length}-${Math.random()}`, message: planAction === "pause" ? "Pause" : "Resume",
    planAction, submissionKind: "send", ...extra }, f.context);
const record = async (f) => {
  const { at: _at, ...rest } = await readPlanState(f.context) || {};
  return rest;
};

/** Implement plan: the person's go-ahead for the open plan, which Junior implements in one turn. */
async function implementOpen(f) {
  await publishPlanFixture(f.context, OPEN_PLAN);
  const plan = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: plan.revision }, f.context);
  assert.deepEqual(await record(f), { on: true, phase: "building" });
}

/** The host's check runner, whose next whole run waits for the test's answer. */
function heldRunner() {
  const gate = { started: Promise.withResolvers(), answer: Promise.withResolvers() };
  const calls = { whole: 0 };
  return {
    calls,
    started: gate.started.promise,
    answer: (value) => gate.answer.resolve(value),
    async runWhole() {
      calls.whole += 1;
      gate.started.resolve();
      return gate.answer.promise;
    },
    async runNamedFiles({ runArgv }) {
      return { command: runArgv.join(" "), counts: null, exit: 0, runId: "named-1", failedFiles: [] };
    }
  };
}

test("Pause during a turn lets it finish: nothing follows its continue, and the plan keeps its phase, off", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  const paused = await control(f, "pause");
  assert.deepEqual([paused.ok, paused.planAction, paused.delivered], [true, "pause", false]);
  assert.deepEqual(await record(f), { on: false, phase: "building" });
  // Pause interrupts nothing and writes no message.
  assert.deepEqual([f.interrupts.length, f.receipts.has(paused.messageId), f.state().status], [0, false, "working"]);
  // The plan's own turn still reports, and its continue starts nothing.
  await finish(f, "continue");
  assert.equal(f.sends.length, 1, "no next turn while paused");
  assert.equal(f.state().status, "complete");
  assert.deepEqual(await record(f), { on: false, phase: "building" });
});

test("a message while paused is ordinary chat: its turn hears so, can't report the plan's revisions or start the plan", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  await control(f, "pause");
  await finish(f, "continue");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", { messageId: "chat-1", message: "What is left to do?", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 2);
  assert.ok(f.sends[1].input.message.includes(`[Vibe64: ${PAUSED_NOTE} Nothing is saved automatically`), f.sends[1].input.message);
  assert.equal(f.state().planInvolved, false, "a request of its own, never the plan's");
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_paused");
    assert.match(error.message, /^The plan is paused: only the person's Resume carries it on\./u);
    return true;
  });
  await assert.rejects(startPlan(f), { code: "vibe64_assistant_plan_start_paused" });
  assert.deepEqual(await record(f), { on: false, phase: "building" });
  // Its own report, without the plan's revisions, goes through: the request ends and the plan stays paused.
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete");
  assert.deepEqual([await record(f), f.sends.length], [{ on: false, phase: "building" }, 2]);
});

test("Resume while a turn that isn't the plan's runs is refused, unsent; once it ends, Resume starts the plan's next step", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  await control(f, "pause");
  await finish(f, "continue");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", { messageId: "chat-1", message: "What is left to do?", submissionKind: "send" }, f.context);
  const chat = f.state();
  const idle = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: chat.turnId } });
  await assert.rejects(control(f, "resume"), (error) => {
    assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_resume_turn_active", "not-sent"]);
    assert.equal(error.message, "The AI's turn is still running: choose Resume once it ends.");
    return true;
  });
  assert.deepEqual(await record(f), { on: false, phase: "building" }, "the plan stays paused");
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(chat), f.context);
  assert.deepEqual([f.sends.length, await record(f)], [2, { on: false, phase: "building" }], "its end starts nothing");
  await control(f, "resume");
  assert.deepEqual([f.sends.length, f.state().stage, f.state().planInvolved], [3, "implementation", true]);
  assert.deepEqual(await record(f), { on: true, phase: "building" });
});

test("only Main chat with no goal holding it pauses or resumes its plan, as its card offers: nothing goes to the AI", async (t) => {
  // A goal holds a Senior chat: the plan's Resume would have gone to the AI as the words "Resume".
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  await control(f, "pause");
  await finish(f, "continue");
  f.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(f.metadata.assistant_routing), mode: "senior" });
  f.agent.readGoal = async () => ({ status: "available", goal: { status: "active" } });
  for (const planAction of ["resume", "pause"]) {
    await assert.rejects(control(f, planAction), (error) => {
      assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_action_goal", "not-sent"]);
      assert.equal(error.message, "A goal holds this chat: finish or cancel it, then pause or resume its plan.");
      return true;
    });
  }
  assert.deepEqual([f.sends.length, await record(f)], [1, { on: false, phase: "building" }]);
  // A temporary chat has no Pause or Resume: Auto and Main chat's plan steps are Main chat's.
  const g = await fixture(t, { mode: "senior" }, { readyPlan: false, allowAuto: false });
  await publishPlanFixture(g.context, OPEN_PLAN);
  for (const [planAction, on] of [["resume", false], ["pause", true]]) {
    await writePlanState(g.context, { on, phase: "building", at: new Date().toISOString() });
    await assert.rejects(control(g, planAction), (error) => {
      assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_action_main_chat_only", "not-sent"]);
      assert.equal(error.message, "Only Main chat pauses or resumes a plan.");
      return true;
    });
    assert.deepEqual([g.sends.length, await record(g)], [0, { on, phase: "building" }]);
  }
});

test("Pause during Senior's change to the building plan lets its report through, and no implementation starts after it", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  const { plan, revisions } = await planCommands(f);
  // Junior is asked for a change of scope while it builds: it hands the change to Senior, whose turn runs as Pause comes.
  await plan({ operation: "handoff" });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().stage, f.state().resumeImplementation, f.sends.length], ["planning", true, 2]);
  await control(f, "pause");
  const read = await plan({ operation: "read" });
  await plan({ operation: "write", ...await revisions(), text: read.text.replace("- [ ] Store threads in the database",
    "- [ ] Store threads in the database\n- [ ] Index threads by contact") });
  await reportOutcome(f, "handoff", { involved: true, explanation: "Added the index item." });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 2, "no implementation while paused");
  assert.equal(f.state().status, "complete");
  assert.deepEqual(await record(f), { on: false, phase: "building" });
  await control(f, "resume");
  assert.deepEqual([f.sends.length, f.state().stage, f.sends[2].selection.modelId], [3, "implementation", f.assignments.junior.modelId]);
});

test("paused during its final check, the plan refuses a second whole run beside it; Resume answers while the check runs", async (t) => {
  const runner = heldRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await finish(f, "handoff");
  await tickItems(f);
  await completePlan(f);
  const ending = finish(f, "complete");
  await runner.started;
  await control(f, "pause");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await assert.rejects(f.service.send("session-1", { messageId: "suite-1", message: "Run the full test suite", fullTestSuite: true,
    submissionKind: "send" }, f.context), (error) => {
    assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_running", "not-sent"]);
    return true;
  });
  // Resume while the check runs only turns the plan on, and answers at once.
  const resumed = await control(f, "resume");
  assert.deepEqual([resumed.ok, resumed.planAction], [true, "resume"]);
  assert.deepEqual(await record(f), { on: true, phase: "checking" });
  runner.answer({ command: "npm test", counts: { passed: 1, failed: 0 }, exit: 0, runId: "c-1" });
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "its pass makes the plan Done");
  assert.equal(runner.calls.whole, 1, "one whole run");
});

test("Resume with nothing running starts the plan's implementation; Resume while a turn of the plan runs only turns it on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implementOpen(f);
  await control(f, "pause");
  // While the plan's turn still runs (as its engine says), Resume only turns the plan on, and that turn's end goes on.
  f.turnRuns();
  const resumed = await control(f, "resume");
  assert.deepEqual([resumed.ok, resumed.planAction, f.sends.length], [true, "resume", 1]);
  assert.deepEqual(await record(f), { on: true, phase: "building" });
  f.turnIdle();
  await finish(f, "continue");
  assert.equal(f.sends.length, 2, "the plan's next turn starts");
  // Paused again, its turn ends; Resume with nothing running starts the implementation, as the person's own request.
  await control(f, "pause");
  await finish(f, "continue");
  assert.equal(f.sends.length, 2);
  await control(f, "resume");
  assert.equal(f.sends.length, 3);
  const sent = f.sends[2].input;
  assert.equal(sent.displayMessage, "Resume");
  assert.match(sent.message, /Continue implementing the plan \([^)]*\): read Plan and Progress again/u);
  assert.doesNotMatch(sent.message, /The person's message comes first/u, "Resume has no words to answer");
  assert.deepEqual([f.state().stage, f.state().planInvolved, f.sends[2].selection.modelId], ["implementation", true, f.assignments.junior.modelId]);
  assert.deepEqual(await record(f), { on: true, phase: "building" });
});

test("Resume starts the plan's Review and Deslop, or its final check, where it was paused before them", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await startPlan(f);
  await control(f, "pause");
  // Its finished report starts no Review and Deslop while paused.
  await finish(f, "handoff");
  assert.deepEqual([f.sends.length, f.state().status], [1, "complete"]);
  await control(f, "resume");
  assert.deepEqual([f.sends.length, f.state().stage, f.state().planReview], [2, "review", true]);
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
  // Paused during the Review and Deslop, which completes the plan: the final check waits for Resume.
  await control(f, "pause");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  assert.deepEqual(await record(f), { on: false, phase: "building" });
  const answer = await control(f, "resume");
  assert.equal(answer.verification, "running");
  // The default runner passes: Done once the check has ended (routing's close waits for it).
  await f.service.close();
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(await readPlanState(f.context), null);
});

test("Stop ends the AI's turn and leaves the plan's flag as the person set it", async (t) => {
  for (const pause of [false, true]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await implementOpen(f);
    if (pause) await control(f, "pause");
    const running = f.state();
    await f.service.stop("session-1", f.context);
    await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
    const { waiting, ...rest } = await record(f);
    assert.deepEqual(rest, { on: !pause, phase: "building" });
    assert.deepEqual([waiting.kind, waiting.why], ["ended", "you stopped the AI's turn"]);
    assert.equal(f.sends.length, 1);
  }
});

test("plan start never turns a paused plan back on; only the person pauses or resumes, and only a plan that exists", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await assert.rejects(control(f, "pause"), (error) => {
    assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_not_running", "not-sent"]);
    assert.equal(error.message, "There's no running plan to pause.");
    return true;
  });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await writePlanState(f.context, { on: false, phase: "building", at: new Date().toISOString() });
  await assert.rejects(startPlan(f), (error) => {
    assert.equal(error.code, "vibe64_assistant_plan_start_paused");
    assert.match(error.message, /^The person paused this plan: only their Resume turns it back on\./u);
    return true;
  });
  assert.deepEqual(await record(f), { on: false, phase: "building" });
  // Colleague's (its orchestrator marker) and another session's messages never pause or resume a plan.
  const colleague = { turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } };
  const project = { turnMetadata: { projectMessage: { sourceProject: "online", sourceSession: "other", messageId: "m-1", body: "Resume", direction: "received" } } };
  for (const extra of [colleague, project]) {
    await assert.rejects(control(f, "resume", extra), { code: "vibe64_assistant_routing_plan_action_not_person" });
  }
  assert.deepEqual(await record(f), { on: false, phase: "building" });
});

test("a final check that ends while the plan is paused records its result: a pass is Done, a failure waits with no automatic fix", async (t) => {
  for (const passes of [true, false]) {
    const runner = heldRunner();
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
    await publishPlanFixture(f.context, planWith());
    await f.service.send("session-1", request, f.context);
    await startPlan(f);
    await finish(f, "handoff");
    await tickItems(f);
    await completePlan(f);
    const ending = finish(f, "complete");
    await runner.started;
    await control(f, "pause");
    assert.deepEqual(await record(f), { on: false, phase: "checking" });
    const sent = f.sends.length;
    runner.answer(passes ? { command: "npm test", counts: { passed: 1, failed: 0 }, exit: 0, runId: "c-1" }
      : { command: "npm test", counts: { passed: 0, failed: 1 }, exit: 1, runId: "c-1",
        parts: [{ label: "unit tests", command: "npm test", exit: 1, runId: "c-1", failedFiles: ["tests/form.test.js"], firstLines: ["✖ rejects"] }] });
    await ending;
    if (passes) {
      assert.equal(await readWorkPlan(f.context), null, "Done: archived");
      assert.equal(await readPlanState(f.context), null);
    } else {
      const { waiting, ...rest } = await record(f);
      assert.deepEqual(rest, { on: false, phase: "checking" });
      assert.equal(waiting.kind, "check-failed");
      assert.equal(f.sends.length, sent, "no automatic fix and no report turn while paused");
    }
    assert.equal(runner.calls.whole, 1);
  }
});
