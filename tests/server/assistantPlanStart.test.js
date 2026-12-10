import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, planDocument, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { workPlanStatusLine, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { planStopRecord } from "../../packages/vibe64-terminals/src/shared/planState.js";

// A plan the person approves by asking in chat is Building as soon as the turn starts it, as Implement plan makes it.
// 11 Dec 2026, whs2 on pass: the person said "go ahead with Plan B" in chat, the AI started four helpers on its first
// items and said "Plan B has started", and the plan bar said "Plan not started yet" for the whole turn, because the plan
// was marked Building only when the turn ended.
const asked = { messageId: "request-1", message: "Go ahead with the plan", submissionKind: "send" };
// The fixture's plan with its one item not built yet, as Plan B was when the person approved it.
const notBuilt = planDocument().replace("- [x] Required-name validation", "- [ ] Required-name validation\n  Depends on: none");
const routed = (f, decision) => { f.router.respond = async () => ({ ok: true, text: JSON.stringify(decision) }); };
const barLine = async f => {
  const step = workPlanStep(await readWorkPlan(f.context));
  const planState = await readPlanState(f.context);
  return workPlanStatusLine(planState ? { ...step, planState } : step, { running: true });
};

test("a plan the person asks for in chat is Building from the moment the turn starts it, and its bar says so", async t => {
  const f = await fixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, notBuilt);
  routed(f, { mode: "junior", reason: "implementation" });
  await f.service.send("session-1", asked, f.context);
  assert.match(f.sends[0].input.message, /When the person asks in chat to build or implement the plan \(rather than with Implement plan\), run vibe64-helper plan start before any work on it/u,
    "the implementing turn is told to start the plan");
  assert.equal(await readPlanState(f.context), null);
  assert.match(await barLine(f), /^Plan not started yet/u, "before the start, as on whs2");
  const { plan } = await planCommands(f);
  const started = await plan({ operation: "start" });
  assert.deepEqual([started.ok, started.state, started.started, started.message], [true, "building", true, "The plan is Building: start every ready item."]);
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.equal(await barLine(f), "Plan: building · 0 of 1 built");
  // Starting it again changes nothing: it is running already.
  const again = await plan({ operation: "start" });
  assert.deepEqual([again.state, again.started, again.message], ["building", false, "The plan is running already."]);
});

test("a stopped plan starts again only by the person's Retry or Fix it: plan start is refused and the plan stays stopped", async t => {
  const f = await fixture(t, { mode: "auto" });
  routed(f, { mode: "junior", reason: "implementation" });
  await f.service.send("session-1", asked, f.context);
  const stopped = { state: "stopped", stopped: planStopRecord({ reason: "check_failed", message: "The final check failed." }) };
  await writePlanState(f.context, stopped);
  const { plan } = await planCommands(f);
  await assert.rejects(plan({ operation: "start" }), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_stopped");
    assert.match(error.message, /^The plan stopped: only the person's Retry or Fix it starts it again\./u);
    return true;
  });
  assert.equal((await readPlanState(f.context)).state, "stopped");
});

test("a turn that may only answer starts no plan: it is told to hand the build on with plan act", async t => {
  const f = await fixture(t, { mode: "auto" });
  routed(f, { mode: "junior", reason: "conversation" });
  await f.service.send("session-1", asked, f.context);
  const { plan } = await planCommands(f);
  await assert.rejects(plan({ operation: "start" }), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_act");
    assert.match(error.message, /run vibe64-helper plan act, and the turn that builds starts it\.$/u);
    return true;
  });
  assert.equal(await readPlanState(f.context), null);
});

test("with no active plan, plan start is refused and changes nothing", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  routed(f, { mode: "junior", reason: "implementation" });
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
  routed(f, { mode: "junior", reason: "implementation" });
  await f.service.send("session-1", asked, f.context);
  await assert.rejects(f.service.startPlan("session-1", { messageId: "another-request", turnId: f.state().turnId }, f.context), error => {
    assert.equal(error.code, "vibe64_assistant_plan_start_turn_inactive");
    return true;
  });
  assert.equal(await readPlanState(f.context), null);
});
