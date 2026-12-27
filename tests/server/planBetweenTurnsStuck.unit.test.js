import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { REQUEST_ENDED, requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { sessionWaitsForPerson, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { planWith } from "../fixtures/assistantPlanFlow.js";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";

// Item 17 (live, 24 Dec 2026, a hosted session): a plan's turn reported its outcome, continue, and its AI engine then
// stopped it ("The signed-in Claude account changed") and it was not resumed. The request stayed open with its reported
// step that no turn's end would act on, so the plan sat "between two of its turns": nothing started its next turn, the
// person's messages joined a turn that never came or were refused (..._message_plan_between_turns), the chat offered no
// Continue, Pause or Stop, and recovery found nothing to do. The owner's rule (24 Dec 2026): a plan is never left
// working with no turn running and nothing on its way. A turn its engine stopped and Vibe64 did not resume (a usage
// limit, the engine's own stop, a crash, a restart whose resume couldn't go) leaves the plan waiting for the person, still on,
// as their Stop does; their next message carries it on, and the chat shows the wait with its way on.

/** A plan Building in Auto: Implement plan sent the implementation of its one open item (turn-1). */
async function building(t, options = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, ...options });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send", planRevision: revision }, f.context);
  // The live state: the turn reported where it got, continue, before its engine stopped it.
  await reportOutcome(f, "continue", { involved: true });
  return f;
}

/** Two servers in one system root: the first runs the plan's turn, the second is the editor after it. */
async function twoServers(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-between-turns-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  /** The editor after the first: its own run beside the earlier one. */
  const next = async () => {
    const run = createServerRun({ systemRoot: root });
    await run.started;
    return run;
  };
  return { first, next };
}

/** The engine's end of the plan's turn, not completed: `state` and its `error`. */
const stopped = (f, state, error) => ({ payload: { agentRun: { active: false, state, providerTurnId: f.state().turnId, error } } });
/** A usage limit's words as Claude Code writes them, resetting in two hours. */
const limitWords = () => {
  const reset = new Date(Math.ceil((Date.now() + 2 * 3_600_000) / 60_000) * 60_000);
  const hours = reset.getUTCHours();
  return `You've hit your session limit · resets ${hours % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, "0")}${hours < 12 ? "am" : "pm"} (UTC)`;
};

// Each way an engine's stop goes unresumed, and the words the plan's wait reads after "Waiting for you: ".
const STOPS = [
  ["an engine's own stop", "the AI engine stopped", async (t) => {
    const f = await building(t);
    await f.service.afterTurn("session-1", stopped(f, "interrupted", "Work stopped."), f.context);
    return f;
  }],
  ["a usage limit", "the AI account reached its usage limit", async (t) => {
    const f = await building(t);
    await f.service.afterTurn("session-1", stopped(f, "failed", limitWords()), f.context);
    return f;
  }],
  ["a crash", "Vibe64 stopped unexpectedly", async (t) => {
    const { first, next } = await twoServers(t);
    const f = await building(t, { serverRun: first });
    // The first server died without stopping in order: the next one finds the turn ended with it.
    await f.restart({ serverRun: await next() }).reconcile("session-1", f.context);
    return f;
  }],
  ["a restart whose resume couldn't be sent", "the turn could not be resumed after the restart", async (t) => {
    const { first, next } = await twoServers(t);
    const f = await building(t, { serverRun: first });
    await first.recordPlannedStop("server-shutdown");
    // No AI account the request could use after the restart: its resume is refused before anything is sent.
    for (const { engineId, modelProviderId } of Object.values(f.assignments)) {
      f.connections.set(`${engineId}:${modelProviderId}`, { available: false, connectionIdentity: "" });
    }
    await f.restart({ serverRun: await next() }).reconcile("session-1", f.context);
    f.connections.clear();
    return f;
  }],
  // Review of item 17 (24 Dec 2026): the turn ended in this server run and its end event never arrived; recovery (the
  // page's status check) finds no turn running and the native engine names none, or another, so nothing would ever act
  // on the reported continue. Reconcile left the request open, "reported", with no turn to act on it.
  ["a lost end event, the engine naming no turn,", "the AI engine stopped", async (t) => {
    const f = await building(t);
    await f.service.reconcile("session-1", f.context);
    return f;
  }],
  ["a lost end event, the engine naming another turn,", "the AI engine stopped", async (t) => {
    const f = await building(t);
    f.agent.sessionState = async () => ({ turn: { active: false, id: "turn-elsewhere" } });
    await f.service.reconcile("session-1", f.context);
    return f;
  }]
];

for (const [kind, why, stop] of STOPS) {
  test(`a plan's turn ${kind} stopped, unresumed, leaves the plan waiting for the person as Stop does; their message carries it on`, async (t) => {
    const f = await stop(t);
    assert.equal(f.sends.length, 1, "nothing starts by itself");
    const plan = await readPlanState(f.context);
    assert.deepEqual([plan.on, plan.phase, plan.waiting?.kind, plan.waiting?.why], [true, "building", "interrupted", why],
      "the plan waits for the person, still on, saying what stopped its turn");
    assert.deepEqual([f.state().status, f.state().outcome], [REQUEST_ENDED, undefined],
      "the request ends with its plan's wait: no reported step is left that no turn's end will act on");
    // The chat shows the wait with its way on, and the session needs the person.
    const card = assistantNextStep({ request: f.state(), step: { ...workPlanStep(await readWorkPlan(f.context)), planState: plan },
      planControls: true });
    assert.deepEqual([card.state, card.headline, card.primary?.kind, card.secondary?.kind],
      ["waiting", `Waiting for you: ${why}`, "retry", "pause"]);
    assert.equal(sessionWaitsForPerson({ status: "active", metadata: f.metadata, planWaiting: plan.waiting }).needsPerson, true);
    // Recovery, as the page and the next server run it, starts nothing either: the wait is the person's.
    await f.service.reconcile("session-1", f.context);
    assert.equal(f.sends.length, 1);
    // The person's message is delivered, as the plan's next turn, and the plan works again.
    await f.service.send("session-1", { messageId: "go-on", message: "Go on with the plan.", submissionKind: "send" }, f.context);
    assert.equal(f.sends.length, 2, "the person's message starts the plan's next turn");
    assert.match(f.sends[1].input.message, /Go on with the plan\./u);
    assert.deepEqual([f.state().messageId, planRunState(await readPlanState(f.context))], ["go-on", "working"]);
  });
}

// F87 (27 Dec 2026): an account change is planned and recoverable. A plan's turn it cut is resumed by itself, once, as
// its plan's step (the plan works on); the resumed turn cut by another change leaves the plan waiting for the person,
// as every unresumed stop above does, saying the AI account changed.
test("a plan's turn an account change cut is resumed once by itself; cut again, the plan waits for the person", async (t) => {
  const f = await building(t);
  await f.service.afterTurn("session-1", stopped(f, "interrupted", "The signed-in Claude account changed."), f.context);
  assert.equal(f.sends.length, 2, "Vibe64 resumed the plan's turn without the person");
  assert.equal(f.sends[1].input.displayMessage, "Continue after the interruption.");
  assert.deepEqual([f.state().status, planRunState(await readPlanState(f.context))], ["working", "working"]);
  await reportOutcome(f, "continue", { involved: true });
  await f.service.afterTurn("session-1", stopped(f, "interrupted", "The signed-in Claude account changed."), f.context);
  assert.equal(f.sends.length, 2, "once");
  const plan = await readPlanState(f.context);
  assert.deepEqual([plan.on, plan.phase, plan.waiting?.kind, plan.waiting?.why], [true, "building", "interrupted", "the AI account changed"]);
  assert.deepEqual([f.state().status, f.state().outcome], [REQUEST_ENDED, undefined]);
});

// Live, 24 Dec 2026: Colleague's messages for the person were refused while the plan sat between its turns. Waiting for
// the person, the plan has no turn on its way that a message could cut across: Colleague's goes as a request of its own.
test("Colleague's message after an unresumed engine stop is delivered, never refused as between the plan's turns", async (t) => {
  const [, , stop] = STOPS[0];
  const f = await stop(t);
  await f.service.send("session-1", { messageId: "colleague-1", message: "Status?", submissionKind: "send",
    turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } }, f.context);
  assert.deepEqual([f.sends.length, f.state().messageId], [2, "colleague-1"]);
});

// Review of item 17 (24 Dec 2026): a plan's next step the engine refused as busy, because it had started the plan's
// turn again by itself (a background task's notice), waits for the engine to be idle (stepWaitsForIdle), and that turn's
// end sends it. When that end never arrives in this server run, recovery left the step "pending" for good: the plan
// working with no turn running and nothing sending its step. Recovery that finds the engine idle sends it.
test("a plan's step that waited for the engine to be idle goes once recovery finds it idle, the end of the turn beside it lost", async (t) => {
  const f = await building(t);
  const turnId = f.state().turnId;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  f.rejectAdmission({ ok: false, delivered: false, code: "conversation_busy", error: "The conversation is busy." });
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: turnId } } }, f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.sends.length], ["working", "pending", 1], "the step waits for the engine");
  f.rejectAdmission(null);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2, "recovery sends the plan's next step");
  assert.deepEqual([f.state().status, f.state().delivery, planRunState(await readPlanState(f.context))], ["working", "accepted", "working"]);
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2, "and only once");
});

// Review of item 17 (24 Dec 2026): the person's Continue of a plan's turn that ended without saying where it got, its
// next turn refused before anything left, ended the request and left the plan building and on, with no turn running and
// nothing on its way. It waits for the person, as a refused next step leaves it (refusedStep), and their next message
// carries it on.
test("a plan's Continue that couldn't start its turn leaves the plan waiting for the person; their message carries it on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send", planRevision: revision }, f.context);
  await f.service.afterTurn("session-1", stopped(f, "completed"), f.context);
  assert.deepEqual([f.state().status, requestView(f.state())], ["working", "unreported"], "Continue is offered");
  f.rejectAdmission({ ok: false, delivered: false, code: "agent_unavailable", error: "The AI engine couldn't start the turn." });
  await assert.rejects(f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", reviewAction: "retry" }, f.context),
    { message: "The AI engine couldn't start the turn." });
  f.rejectAdmission(null);
  const plan = await readPlanState(f.context);
  assert.deepEqual([plan.on, plan.phase, plan.waiting?.kind, plan.waiting?.why], [true, "building", "ended", "the plan's next turn couldn't start"],
    "the plan waits for the person, saying why");
  assert.equal(f.state().status, REQUEST_ENDED);
  await f.service.send("session-1", { messageId: "go-on", message: "Go on with the plan.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 2, "the person's message starts the plan's next turn");
  assert.deepEqual([f.state().messageId, planRunState(await readPlanState(f.context))], ["go-on", "working"]);
});
