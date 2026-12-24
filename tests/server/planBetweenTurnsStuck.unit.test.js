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
import { sessionMasterPassRunning } from "../../packages/vibe64-terminals/src/server/serviceSessionRecords.js";
import { planWith } from "../fixtures/assistantPlanFlow.js";
import { fixture, planCommands, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";

// Item 17 (live, 24 Dec 2026, a hosted session): a plan's turn reported its outcome, continue, and its AI engine then
// stopped it ("The signed-in Claude account changed") and it was not resumed. The request stayed open with its reported
// step that no turn's end would act on, so the plan sat "between two of its turns": nothing started its next turn, the
// person's messages joined a turn that never came or were refused (..._message_plan_between_turns), the chat offered no
// Continue, Pause or Stop, and recovery found nothing to do. The owner's rule (24 Dec 2026): a plan is never left
// working with no turn running and nothing on its way. A turn its engine stopped and Vibe64 did not resume (a usage
// limit, an account change, a crash, a restart whose resume couldn't go) leaves the plan waiting for the person, still on,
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
  ["an account change", "the AI engine stopped", async (t) => {
    const f = await building(t);
    await f.service.afterTurn("session-1", stopped(f, "interrupted", "The signed-in Claude account changed"), f.context);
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

// Live, 24 Dec 2026: Colleague's messages for the person were refused while the plan sat between its turns. Waiting for
// the person, the plan has no turn on its way that a message could cut across: Colleague's goes as a request of its own.
test("Colleague's message after an unresumed engine stop is delivered, never refused as between the plan's turns", async (t) => {
  const [, , stop] = STOPS[0];
  const f = await stop(t);
  await f.service.send("session-1", { messageId: "colleague-1", message: "Status?", submissionKind: "send",
    turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } }, f.context);
  assert.deepEqual([f.sends.length, f.state().messageId], [2, "colleague-1"]);
});

// A running Master pass waits with its plan (planWaits, as the plan checks' waitWithRequest leaves it): an engine's stop of
// its pass plan's turn, not resumed, never ends the Master pass, which would record and save it mid-run; the person's
// reply carries both on.
test("a pass plan's turn its engine stopped, unresumed, keeps the running Master pass waiting with its plan; the reply carries it on", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
  const ended = [];
  f.service = f.restart({ finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: [], commit: null }; } });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass",
    message: "Master pass the whole app." }, f.context);
  const { plan } = await planCommands(f);
  await plan({ operation: "new", text: "Status: active\n# Security pass\n\n- [ ] Close the open route\n\n## Technical details\nGuard the route.\n" });
  await reportOutcome(f, "continue", { involved: true });
  await f.service.afterTurn("session-1", stopped(f, "interrupted", "The signed-in Claude account changed"), f.context);
  const { waiting } = await readPlanState(f.context);
  assert.deepEqual([waiting?.kind, waiting?.why], ["interrupted", "the AI engine stopped"], "the pass plan waits for the person");
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status, f.state().awaitingAnswer],
    ["master-1", "master-pass", "working", true], "the request is still the running Master pass, waiting for the person");
  assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }), "Save and Update stay held");
  assert.deepEqual(ended, [], "nothing records the Master pass mid-run");
  const sent = f.sends.length;
  await f.service.send("session-1", { messageId: "reply-1", submissionKind: "send", message: "Go on with the pass." }, f.context);
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"], "the reply carries it on");
  assert.equal(f.sends.length, sent + 1, "the Master pass's next turn is sent");
  assert.match(f.sends.at(-1).input.message, /Go on with the pass\./u);
  assert.deepEqual(ended, []);
});

// Review of item 17 (24 Dec 2026): a Master pass turn with no plan yet (its first turn, or a pass's first turn before its
// plan new) that its engine stopped, unresumed, ended the whole Master pass, recording and saving it mid-run, where a
// stall or a refused step there waits for the person (waitInMasterPass). An engine stop is no act of the request's: the
// Master pass waits for the person, its error saying what stopped it, and their reply carries it on.
const MASTER_PASS_STOPS = [
  ["a usage limit", /usage limit/u, async (t, finishMasterPass) => {
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
    f.service = f.restart({ finishMasterPass });
    await startMasterPass(f);
    await f.service.afterTurn("session-1", stopped(f, "failed", limitWords()), f.context);
    return f;
  }],
  ["a restart whose resume couldn't be sent", /could not resume this turn after the restart/u, async (t, finishMasterPass) => {
    const { first, next } = await twoServers(t);
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, serverRun: first });
    f.service = f.restart({ finishMasterPass });
    await startMasterPass(f);
    await first.recordPlannedStop("server-shutdown");
    for (const { engineId, modelProviderId } of Object.values(f.assignments)) {
      f.connections.set(`${engineId}:${modelProviderId}`, { available: false, connectionIdentity: "" });
    }
    f.service = f.restart({ serverRun: await next(), finishMasterPass });
    await f.service.reconcile("session-1", f.context);
    f.connections.clear();
    return f;
  }],
  // Review of item 17 (24 Dec 2026): restart recovery gave up on the turn (serviceTurnRecovery.js; its sender can no
  // longer use the project, say) and its stop (stopUnrecovered) ended the Master pass where an engine stop waits.
  ["restart recovery gave up on", /could not resume this turn after the restart/u, async (t, finishMasterPass) => {
    const { first, next } = await twoServers(t);
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, serverRun: first });
    f.service = f.restart({ finishMasterPass });
    await startMasterPass(f);
    f.service = f.restart({ serverRun: await next(), finishMasterPass });
    assert.equal(await f.service.stopUnrecovered("session-1", {}, { messageId: "master-1",
      error: "The person who sent it can no longer use this project." }), true);
    return f;
  }],
  // Review of item 17 (24 Dec 2026): the turn ended in this server run without reporting and its end event never
  // arrived; recovery found no turn running and ended the Master pass as a finished reply.
  ["whose end event was lost", /stopped before this turn finished/u, async (t, finishMasterPass) => {
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
    f.service = f.restart({ finishMasterPass });
    await startMasterPass(f);
    await f.service.reconcile("session-1", f.context);
    return f;
  }]
];

/** The person's Master pass, as Passes sends it. */
const startMasterPass = (f) => f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass",
  message: "Master pass the whole app." }, f.context);

for (const [kind, error, stop] of MASTER_PASS_STOPS) {
  test(`a Master pass turn with no plan ${kind} stopped, unresumed, keeps the Master pass waiting; the reply carries it on`, async (t) => {
    const ended = [];
    const f = await stop(t, async (_context, input) => { ended.push(input.messageId); return { recorded: [], commit: null }; });
    assert.deepEqual([f.state().messageId, f.state().task, f.state().status, f.state().awaitingAnswer],
      ["master-1", "master-pass", "working", true], "the request is still the running Master pass, waiting for the person");
    assert.match(f.state().error, error, "its error says what stopped the turn");
    assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }), "Save and Update stay held");
    assert.deepEqual(ended, [], "nothing records the Master pass mid-run");
    const sent = f.sends.length;
    await f.service.send("session-1", { messageId: "reply-1", submissionKind: "send", message: "Go on with the Master pass." }, f.context);
    assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"], "the reply carries it on");
    assert.equal(f.sends.length, sent + 1, "the Master pass's next turn is sent");
    assert.deepEqual(ended, []);
  });
}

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
