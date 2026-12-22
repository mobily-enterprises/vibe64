import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture, planDocument, reportOutcome } from "../fixtures/assistantRouting.js";
import { startPlan } from "../fixtures/assistantPlanFlow.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { manageWorkPlan, readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { parseRoutingDecision, assistantWorkflowInstructions, assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantWorkflowUpgradeChanges } from "@local/vibe64-runtime/shared/assistantWorkflowUpgrade";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

/** The plan History, read through the plan command's history operation. */
async function planHistory(context) {
  return (await manageWorkPlan(context, { operation: "history" }, "user")).history;
}

const request = { messageId: "request-1", message: "Execute the plan", submissionKind: "send" };
const end = (state, result = "completed") => ({ payload: { agentRun: { active: false, state: result, providerTurnId: state.turnId } } });
const report = (f, decision, options) => reportOutcome(f, decision, { involved: true, ...options });
async function finish(f, decision, options) {
  await report(f, decision, options);
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.followup?.messageId || state.messageId, text: "Execute the plan" },
    assistant: { text: "Actual final explanation." }, messages: [{ role: "assistant", text: "Actual final explanation." }] }];
  await f.service.afterTurn("session-1", end(state), f.context);
}
// "Execute the plan" asks the turn to build it: as its plan guidance says, it starts the plan first (plan start).
async function execute(f) { await f.service.send("session-1", request, f.context); await startPlan(f); }
async function review(f) { await execute(f); await finish(f, "handoff"); }
/** The chat's system notices, oldest first. */
const noticeTexts = f => [...f.notices.values()].map(turn => turn.system.text);
const started = f => noticeTexts(f).filter(text => text.includes("started automatically"));
const AUTO_SAVE_STARTED = "Save started automatically (Chat settings: Automatically save changes)";
// Why the plan waits for the person (shared/planState.js, its waiting kind), when it does.
const waitingKind = async f => (await readPlanState(f.context))?.waiting?.kind;
// Where the plan's record leaves it: working, checking, waiting or paused (planRunState).
const runState = async f => planRunState(await readPlanState(f.context));
// The person's next message, which carries a plan that waits for them on.
const goOn = (messageId = "next-1") => ({ messageId, message: "Go on.", submissionKind: "send" });
// A notice of a plan's pass starting, or of one that can't run.
const passNotices = f => noticeTexts(f).filter(text => / started: the plan's next pass | can't run: /u.test(text));

test("implementation, Senior's check of the plan and its explicit completion archive and auto-save exactly once", async t => {
  const saves = [];
  const f = await fixture(t, { mode: "auto" }, { onPlanCompleted: async (sessionId, input) => {
    saves.push({ sessionId, input, archived: (await planHistory(f.context)).length, status: f.state().status });
    return "Saved automatically.";
  } });
  await publishPlanFixture(f.context, planDocument() + "\n- [x] Required-name validation verified\n");
  await review(f);
  assert.equal(f.state().stage, "review"); assert.equal(f.state().status, "working");
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
  assert.equal(f.helperCalls(), 1, "Router classifies only the new human request");
  assert.match(f.sends[1].input.message, /The plan's Review and Deslop: /u);
  assert.match(f.sends[1].input.message, /run no other pass\./u);
  assert.match(f.sends[1].input.message, /Verify EVERY checklist item against the code as it is now/u, "the check verifies every item");
  assert.equal(f.sends[1].input.genesisTask, "review", "the plan's Review and Deslop renders Genesis's review task");
  assert.deepEqual(started(f), [], "nothing starts automatically before the plan is completed");
  await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  const terminal = f.state(); await finish(f, "complete");
  assert.equal(f.state().status, "complete"); assert.equal(await readWorkPlan(f.context), null);
  assert.equal((await planHistory(f.context)).length, 1);
  await f.service.afterTurn("session-1", end(terminal), f.context);
  assert.equal((await planHistory(f.context)).length, 1); assert.equal(f.sends.length, 2);
  // Save follows the archived plan once, after the completing turn ended, and says it started.
  assert.equal(saves.length, 1);
  assert.equal(saves[0].sessionId, "session-1"); assert.equal(saves[0].archived, 1); assert.equal(saves[0].status, "complete");
  const notices = noticeTexts(f);
  assert.deepEqual(passNotices(f), [], "a plan without a Passes section runs no pass");
  assert.ok(notices.indexOf(AUTO_SAVE_STARTED) < notices.indexOf("Saved automatically."), notices.join("\n"));
});

test("a refused automatic save leaves a short note and keeps the completed plan", async t => {
  const f = await fixture(t, { mode: "auto" }, { onPlanCompleted: async () => { throw new Error("Nothing changed."); } });
  await publishPlanFixture(f.context, planDocument() + "\n- [x] Required-name validation verified\n");
  await review(f);
  await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  await finish(f, "complete");
  assert.equal(f.state().status, "complete"); assert.equal((await planHistory(f.context)).length, 1);
  assert.match([...f.notices.values()].map(turn => JSON.stringify(turn)).join("\n"), /Automatic save didn't run: Nothing changed\./);
});

test("Senior can reconcile checklist ticks during review and archive the completed pair", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  // Proven by Junior (only proven items go to Review and Deslop), so its handoff reaches Senior's review.
  await manageWorkPlan(f.context, { operation: "new", text: "# FDA controls\n\n- [x] Block invoice\n- [x] Block transaction\n- [x] Block shortcut\n- [x] Allow no FDA\n- [x] Cancel\n- [x] Transfers unchanged\n- [~] Browser verification\n" }, "senior");
  let plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "write", text: plan.text.replace("- [~] Browser verification", "- [x] Browser verification\n  Checked: by hand — a browser only: clicked through it in Preview"),
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "junior");
  await review(f);
  plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "progress-write", progressText: "# Progress\n\nVerified blocked and allowed controls in Preview.\n",
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  plan = await readWorkPlan(f.context);
  // The review reconciles the ticks: a claim it can't confirm goes back to - [~], and comes back with its proof.
  await manageWorkPlan(f.context, { operation: "write", text: plan.text.replace("- [x] Cancel", "- [~] Cancel"),
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "write", text: plan.text.replace("- [~] Cancel", "- [x] Cancel"),
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  await coverItems(f.context);
  plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  const completed = await readWorkPlan(f.context);
  await assert.rejects(report(f, "complete", { expectedRevision: plan.revision }), /Read the complete current/);
  await finish(f, "complete");
  assert.equal(f.state().status, "complete");
  assert.equal(await readWorkPlan(f.context), null);
  const history = await planHistory(f.context);
  assert.equal(history.length, 1);
  assert.equal(history[0].revision, completed.revision);
  assert.equal(history[0].progressRevision, completed.progressRevision);
});

for (const change of ["wording", "fenced example"]) test(`completion still rejects changed ${change} during review`, async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  // Proven from the start, so completion itself is allowed and only the changed scope is refused.
  await manageWorkPlan(f.context, { operation: "new", text: "# FDA controls\n\n- [x] Block invoice\n\n```md\n- [ ] literal example\n```\n" }, "senior");
  await review(f);
  let plan = await readWorkPlan(f.context);
  const text = change === "wording" ? plan.text.replace("Block invoice", "Allow invoice") : plan.text.replace("- [ ] literal", "- [x] literal");
  await manageWorkPlan(f.context, { operation: "write", text, expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  await coverItems(f.context);
  plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  await assert.rejects(report(f, "complete"), /explicitly complete/);
  assert.equal((await planHistory(f.context)).length, 0);
});

test("Senior saves necessary rework, Junior implements it, then Senior reviews again", async t => {
  const f = await fixture(t); await review(f);
  const plan = await readWorkPlan(f.context);
  const text = plan.text + "\n- [ ] Repair an exposed edge case within the agreed outcome\n";
  await manageWorkPlan(f.context, { operation: "write", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "", text }, "review");
  await finish(f, "handoff", { explanation: "The review discovered missing edge-case handling. The technical plan now records its repair." });
  assert.equal(f.state().stage, "implementation"); assert.equal(f.sends[2].selection.modelId, f.assignments.junior.modelId);
  // Junior's rework turn implements: it is not told to review again.
  assert.equal(f.state().reason, "implementation");
  assert.doesNotMatch(f.sends[2].input.message, /Review the preceding coding work/u);
  const reworked = await readWorkPlan(f.context);
  assert.match(reworked.text, /Repair an exposed edge case/);
  // Junior builds and proves the repair, so the plan leaves Implementation again.
  await manageWorkPlan(f.context, { operation: "write", text: reworked.text.replace("- [ ] Repair", "- [x] Repair"),
    expectedRevision: reworked.revision, expectedProgressRevision: reworked.progressRevision || "" }, "junior");
  await finish(f, "handoff"); assert.equal(f.state().stage, "review");
  assert.equal(f.sends[3].selection.modelId, f.assignments.senior.modelId); assert.equal(f.helperCalls(), 1);
});

for (const stage of ["implementation", "review"]) test(`continue retains ${stage} and the correct agent`, async t => {
  const f = await fixture(t); if (stage === "review") await review(f); else await f.service.send("session-1", request, f.context);
  const before = f.sends.at(-1).selection;
  await finish(f, "continue"); assert.equal(f.state().stage, stage); assert.deepEqual(f.sends.at(-1).selection, before);
  assert.equal(f.state().status, "working"); assert.equal(f.helperCalls(), 1);
});

// The plan machine (15 Dec 2026): a plan step that waits leaves the plan waiting for what it names (11 Dec 2026, sas
// geoff: it stopped as "ended"), still on; nothing goes on by itself, and the person's next message carries it on (14 Dec
// 2026, the owner: "It's insane that it asks me to retry").
for (const stage of ["implementation", "review"]) test(`wait at ${stage} leaves the plan waiting for what it names, and the person's next message carries it on`, async t => {
  const f = await fixture(t); if (stage === "review") await review(f); else await execute(f);
  const count = f.sends.length;
  await finish(f, "wait", { explanation: "A required resource is unavailable.", waitsFor: "the resource to be available" });
  assert.equal(f.state().status, "complete"); assert.equal(await waitingKind(f), "outside"); assert.equal(f.sends.length, count);
  await f.restart().reconcile("session-1", f.context); assert.equal(f.sends.length, count);
  await f.service.send("session-1", { messageId: "available-1", message: "The resource is available now.", submissionKind: "send" }, f.context);
  // Every item is proven: the message goes on with its Review and Deslop, which reads it first.
  assert.equal(f.sends.length, count + 1); assert.equal(f.state().stage, "review");
  assert.match(f.sends.at(-1).input.message, /The resource is available now\./u);
});

// A turn's end is no act (the owner, 22 Dec 2026): without a report nothing moves, and the person reads that the AI stopped
// without saying where it got, with Continue; nothing retries it.
for (const state of ["completed", "failed", "interrupted"]) test(`native ${state} without an outcome cannot complete or advance review: nothing moves, and it reads as stopped for Continue`, async t => {
  const f = await fixture(t); await review(f); const before = f.state();
  await f.service.afterTurn("session-1", end(before, state), f.context);
  assert.equal(await runState(f), "working"); assert.equal(f.sends.length, 2);
  assert.equal(requestView(f.state()), "unreported");
  assert.equal((await readWorkPlan(f.context)).status, "active");
});

test("Stop during review suppresses a late outcome and the person's next message starts a new Senior turn", async t => {
  const f = await fixture(t); await review(f); await report(f, "continue"); const old = f.state();
  assert.equal(await f.service.cancel("session-1", f.context), false, "caller must still interrupt native work");
  await f.restart().afterTurn("session-1", end(old), f.context);
  assert.equal(f.sends.length, 2); assert.equal(f.state().stopped, true); assert.equal(await waitingKind(f), "ended");
  assert.equal((await readPlanState(f.context)).on, true, "Stop leaves the plan on");
  await f.service.send("session-1", goOn(), f.context);
  assert.equal(f.sends.length, 3); assert.notEqual(f.sends[2].input.messageId, f.sends[1].input.messageId);
  assert.equal(f.sends[2].selection.modelId, f.assignments.senior.modelId);
});

// The AI's report stands until it reports again (one truth, 22 Dec 2026): a steer joins the request and voids nothing.
test("accepted steering keeps the AI's earlier report and remains with Senior", async t => {
  const f = await fixture(t); await review(f); await report(f, "handoff");
  f.agent.sessionState = async () => ({ turn: { active: true } });
  await f.service.send("session-1", { messageId: "steer-1", message: "Include this clarification", submissionKind: "steer" }, f.context);
  assert.equal(f.state().outcome?.decision, "handoff"); assert.equal(f.state().steering.at(-1).text, "Include this clarification");
  assert.equal(f.helperCalls(), 1);
});

for (const changes of [{ messageId: "foreign" }, { turnId: "old" }, { stage: "planning" }, { decision: "invented" }, { explanation: "" }]) {
  test(`invalid or stale outcome is refused: ${JSON.stringify(changes)}`, async t => {
    const f = await fixture(t); await f.service.send("session-1", request, f.context);
    await assert.rejects(report(f, "handoff", changes)); assert.equal(f.sends.length, 1); assert.equal(f.state().outcome, undefined);
  });
}

test("Junior cannot complete and Senior native success cannot substitute for explicit plan completion", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context);
  await assert.rejects(report(f, "complete"), /Only Senior/); await finish(f, "handoff");
  await assert.rejects(report(f, "complete"), /complete the plan with the plan helper/);
});

test("a changed plan after the outcome cannot advance the workflow", async t => {
  const f = await fixture(t); await execute(f); await report(f, "handoff");
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "write", text: plan.text + "\n- [ ] Another agreed condition\n", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "senior");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // The stale report is void and nothing else moves: the person reads that the AI stopped, with Continue.
  assert.equal(await waitingKind(f), undefined); assert.equal(f.sends.length, 1);
  assert.deepEqual([f.state().outcome, requestView(f.state())], [undefined, "unreported"]);
});

test("completed work found after a restart goes on with the plan's next step once, never replayed", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context); await report(f, "handoff");
  const ended = end(f.state());
  await f.restart().afterTurn("session-1", ended, f.context);
  assert.equal(f.state().stage, "review"); assert.equal(f.sends.length, 2);
  await f.restart().afterTurn("session-1", ended, f.context); assert.equal(f.sends.length, 2);
});

test("uncertain Senior delivery is checked against its original receipt without resending", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context); f.failAdmission(); await finish(f, "handoff");
  const pending = f.state(); assert.equal(pending.delivery, "uncertain"); assert.equal(f.sends.length, 2);
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted", turnId: "turn-2" });
  await f.restart().send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context);
  assert.equal(f.sends.length, 2); assert.equal(f.state().delivery, "accepted"); assert.equal(f.state().followup.messageId, pending.followup.messageId);
});

for (const blocked of ["goal", "question", "access"]) test(`${blocked} prevents the plan's next step: the plan waits for the person`, async t => {
  const f = await fixture(t); await execute(f); await report(f, "handoff");
  if (blocked === "goal") f.agent.readGoal = async () => ({ goal: { status: "active" } });
  if (blocked === "question") f.agent.sessionState = async () => ({ turn: { active: false, waitingForInput: true } });
  if (blocked === "access") f.connections.set("codex:openai", { available: false, errorCode: "disabled", message: "Account disabled" });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // The plan's Review and Deslop couldn't start: the plan waits with why, and the person's next message goes on.
  assert.equal(await runState(f), "waiting"); assert.equal(f.sends.length, 1);
});

const customOverride = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
  modelId: "gpt-6-astra", variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };
for (const mode of ["senior", "junior", "custom"]) test(`direct ${mode} work ends with its own agent's last turn, without Router or a review turn`, async t => {
  const f = await savingFixture(t, mode === "custom" ? { mode: "custom", override: customOverride } : { mode }, { readyPlan: false });
  const model = mode === "custom" ? customOverride.modelId : f.assignments[mode].modelId;
  await f.service.send("session-1", request, f.context);
  assert.equal(f.state().workflow, true); assert.equal(f.state().stage, "implementation"); assert.equal(f.helperCalls(), 0);
  assert.match(f.sends[0].input.message, /Workflow stage: implementation/);
  assert.equal(f.sends[0].selection.modelId, model);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 1);
  assert.equal(f.helperCalls(), 0);
  assert.deepEqual(started(f), [AUTO_SAVE_STARTED]); assert.deepEqual(f.saves, [0]);
});

test("planning cannot authorise execution", async t => {
  const f = await fixture(t); f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
  await f.service.send("session-1", { ...request, message: "Make the plan" }, f.context);
  await assert.rejects(report(f, "handoff"), /Planning alone does not authorise implementation/);
  await finish(f, "wait", { explanation: "The plan is ready; execution has not been authorised." }); assert.equal(f.sends.length, 1);
});

// whs2, 10 Dec 2026: asked to stop a check and archive a plan already archived, planning could only report wait, and the
// chat looped on "Waits for you: changing the plan", Continue, and the same answer. Planning ends its request.
test("a planning request that finds nothing to change ends with complete; the plan stays as it was", async t => {
  const f = await fixture(t); f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
  const before = await readWorkPlan(f.context);
  await f.service.send("session-1", { ...request, message: "Stop the running tests and archive the plan" }, f.context);
  assert.equal(f.state().stage, "planning");
  await finish(f, "complete", { explanation: "Nothing to change: no test runs and the plan is as it was." });
  assert.equal(f.state().status, "complete", "no Continue loop");
  assert.equal(f.sends.length, 1);
  assert.equal((await readWorkPlan(f.context))?.status, before?.status, "the plan's status is untouched: only its Review and Deslop completes it");
});

test("a planning wait ends its request, nothing continues the planning, and explicit Implement plan starts a new human implementation request", async t => {
  const f = await fixture(t);
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
  await f.service.send("session-1", { ...request, message: "Make a plan" }, f.context);
  await finish(f, "wait", { explanation: "The saved plan awaits implementation approval." });
  assert.deepEqual([f.state().status, f.state().stage, f.state().followup], ["complete", "planning", undefined]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.service.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
      { code: "vibe64_assistant_routing_nothing_to_resume" });
    assert.equal(f.state().stage, "planning"); assert.equal(f.sends.length, 1, "nothing continues a planning request that waited");
  }
  const plan = await readWorkPlan(f.context);
  const implement = { messageId: "human-implementation", message: "Implement the saved plan. I authorize implementation within its agreed scope.",
    planRevision: plan.revision, submissionKind: "send" };
  await f.service.send("session-1", implement, f.context);
  assert.equal(f.state().messageId, implement.messageId);
  assert.equal(f.state().stage, "implementation");
  assert.equal(f.state().workflow, true);
  assert.equal(f.state().followup, undefined);
  assert.equal(f.state().stopped, undefined);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.junior.modelId);
  assert.equal(f.sends.at(-1).input.displayMessage, implement.message);
  assert.equal(f.helperCalls(), 1, "Explicit plan approval cannot be reclassified as planning");
  assert.equal((await readWorkPlan(f.context)).revision, plan.revision);
  await f.service.send("session-1", implement, f.context);
  assert.equal(f.sends.length, 2, "The same human request cannot dispatch twice");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId);
});

for (const state of ["changed", "completed", "absent"]) test(`Implement plan refuses a ${state} plan without sending work`, async t => {
  const f = await fixture(t, undefined, { readyPlan: state !== "absent" });
  const revision = (await readWorkPlan(f.context))?.revision || "missing";
  if (state === "changed") await publishPlanFixture(f.context, planDocument() + "\nChanged requirements.\n");
  if (state === "completed") await publishPlanFixture(f.context, planDocument("completed"));
  await assert.rejects(f.service.send("session-1", { ...request, planRevision: revision }, f.context), /active plan changed/);
  assert.equal(f.sends.length, 0); assert.equal(f.helperCalls(), 0);
});

test("Router has exactly four purposes and the agent outcome contract has four decisions", () => {
  for (const reason of ["conversation", "planning", "implementation", "review"]) assert.equal(parseRoutingDecision(JSON.stringify({ mode: "junior", reason })).reason, reason);
  for (const reason of ["discussion", "explicit_implementation", "plan_implementation", "deslop"]) assert.throws(() => parseRoutingDecision(JSON.stringify({ mode: "junior", reason })));
  assert.match(assistantWorkflowInstructions({ stage: "review" }), /continue, handoff, wait, or complete/);
});

test("two no-progress turns leave the plan waiting for the person; turns that make progress chain without a step limit", async t => {
  const f = await fixture(t); await execute(f); await finish(f, "continue", { progress: false }); await finish(f, "continue", { progress: false });
  assert.equal(await waitingKind(f), "stalled"); assert.match((await readPlanState(f.context)).waiting.message, /Two turns/);
  const g = await fixture(t); await execute(g);
  for (let i = 0; i < 9; i++) await finish(g, "continue");
  assert.equal(g.state().status, "working"); assert.equal(g.sends.length, 10);
});

test("offline conversion preserves identities and temporary records without granting automatic execution", () => {
  const old = { schemaVersion: 4, mode: "auto", status: "review_uncertain", reason: "plan_implementation", messageId: "original", input: { message: "Execute" }, assignments: { senior: {} }, turnId: "turn", threadId: "thread", reviewMessageId: "review-message", reviewMessage: "Review", attemptedMessageId: "review-message", submittedBy: { username: "member" } };
  const record = { conversationId: "temporary-1", history: ["preserved"], nativeBindings: { codex: "native" }, routingMetadata: { unrelated: "keep", assistant_routing_request: JSON.stringify(old) } };
  const result = assistantWorkflowUpgradeChanges({ metadata: { assistant_routing_request: JSON.stringify(old) }, conversations: [record] });
  const converted = JSON.parse(result.metadata.assistant_routing_request);
  // The October upgrade's own schema 5, as published; 20261211-requests-never-wait ends it once the chain reaches 8.
  assert.equal(converted.status, "waiting"); assert.equal(converted.stage, "review"); assert.equal(converted.delivery, "uncertain");
  assert.equal(converted.attemptedMessageId, "review-message"); assert.equal(converted.followup.messageId, "review-message"); assert.deepEqual(converted.submittedBy, old.submittedBy);
  assert.deepEqual(result.conversations[0].history, record.history); assert.deepEqual(result.conversations[0].nativeBindings, record.nativeBindings); assert.equal(result.conversations[0].routingMetadata.unrelated, "keep");
  assert.deepEqual(assistantWorkflowUpgradeChanges(result), result);
  assert.throws(() => assistantWorkflowUpgradeChanges({ metadata: { assistant_routing_request: "{" } }), /unreadable/);
});

for (const selected of ["junior", "senior"]) test(`initial ${selected} implementation of a plan keeps its captured Senior after routing settings change`, async t => {
  const f = await fixture(t);
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: selected, reason: "implementation" }) });
  await f.service.send("session-1", request, f.context); await report(f, "handoff");
  const configuration = await f.configuration.read();
  await f.configuration.write({ ...configuration, owner: { ...f.assignments, senior: { ...f.assignments.senior, modelId: "gpt-6-sol" } } }, configuration.revision);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.helperCalls(), 1);
  // Whoever implemented it, the built plan's finish report starts its Review and Deslop on the Senior captured at admission.
  assert.equal(f.state().stage, "review"); assert.equal(f.sends[1].selection.modelId, "gpt-6-astra");
});

test("a member's main chat request waits for the owner's approval without sending", async t => {
  const f = await fixture(t);
  f.context.vibe64User = { role: "member", username: "member" };
  await assert.rejects(f.service.send("session-1", request, f.context), { code: "vibe64_main_chat_approval_required" });
  assert.equal(f.sends.length, 0);
});

test("a Router disconnected after classification cannot strand an authorised review", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context); await report(f, "handoff");
  f.router.respond = async () => { throw new Error("Router unavailable after classification"); };
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().stage, "review"); assert.equal(f.sends.length, 2); assert.equal(f.helperCalls(), 1);
});

test("the person's message after two turns without progress starts a fresh allowance", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context);
  await finish(f, "continue", { progress: false }); await finish(f, "continue", { progress: false });
  await f.service.send("session-1", goOn(), f.context);
  await finish(f, "continue", { progress: false }); assert.equal(f.state().status, "working"); assert.equal(f.state().stalledTurns, 1);
});

for (const final of ["missing", "archive-failure", "obsolete"]) test(`${final} cannot falsely archive or complete a review`, async t => {
  const f = await fixture(t);
  await publishPlanFixture(f.context, planDocument() + "\n- [x] Required-name validation verified\n");
  await review(f);
  await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "review");
  await report(f, "complete");
  const terminal = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: terminal.followup.messageId }, assistant: { text: final === "missing" ? "" : "Final verified explanation." } }];
  if (final === "archive-failure") {
    const { mkdir } = await import("node:fs/promises");
    const { __testables: { workPlanPath } } = await import("../../packages/vibe64-terminals/src/server/assistantWorkPlan.js");
    const path = await import("node:path");
    await mkdir(path.join(path.dirname(workPlanPath(f.context)), "archive"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    // Block the original archive directory with an actual incompatible entry.
    const { rm } = await import("node:fs/promises");
    await rm(path.join(path.dirname(workPlanPath(f.context)), "archive"), { recursive: true });
    await writeFile(path.join(path.dirname(workPlanPath(f.context)), "archive"), "blocked");
  }
  const published = f.events.length;
  await f.service.afterTurn("session-1", final === "obsolete" ? end({ turnId: "old-turn" }) : end(terminal), f.context);
  // A stale turn's end changes nothing; the request's own end without a confirmed explanation, or with a plan it couldn't
  // archive, ends the request saying why, and the plan stays completed, unarchived.
  assert.equal(f.state().status, final === "obsolete" ? "working" : "complete");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  if (final === "missing") assert.match(f.state().error, /final explanation was not confirmed/);
  if (final !== "archive-failure") assert.equal((await planHistory(f.context)).length, 0);
  else {
    assert.match(f.state().error, /could not be archived/);
    // The plan view reads the plan only on its own changes (Vibe64WorkPlan.vue): its final check starting, the completed
    // plan left unarchived, and the plan done all the same are each one.
    assert.equal(f.events.slice(published).filter((event) => event.reason === "work-plan-changed").length, 3);
    assert.equal(await readPlanState(f.context), null, "nothing checks it again");
  }
});

test("the bound plan helper returns workflow identity without a plan and forwards an outcome through the existing owner", async t => {
  const { createAgentSessionCommandService } = await import("../../packages/vibe64-terminals/src/server/agentSessionCommand.js");
  const f = await fixture(t, undefined, { readyPlan: false });
  // The initial classifier fixture's visible conversation still supplies context.
  await f.service.send("session-1", request, f.context);
  f.context.runtime.store.readSessionSourceDescriptor = async () => ({ metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: `${f.context.runtime.stateRoot}/sessions/active/session-1/source` } });
  const calls = [];
  const commands = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger, project: {
    readCurrentProject: async () => ({ slug: "fixture", projectRoot: f.context.runtime.stateRoot }),
    createSessionStore: async () => f.context.runtime.store,
    runInProjectContext: async (_slug, operation) => operation()
  }, reportWorkflowOutcome: async (id, input, options) => { calls.push(options); return f.service.recordOutcome(id, input, f.context); },
  startPlan: (id, input) => f.service.startPlan(id, input, f.context) });
  await commands.bindSession("session-1", { wrapperHostDir: f.context.runtime.stateRoot });
  const read = await commands.managePlan("session-1", { operation: "read" });
  assert.equal(read.available, false); assert.deepEqual(read.workflow, { messageId: request.messageId, turnId: "turn-1", stage: "implementation", status: "working" });
  f.agent.sessionState = async () => ({ turn: { active: true, id: read.workflow.turnId } });
  const result = await commands.managePlan("session-1", { operation: "outcome", ...read.workflow, decision: "handoff", explanation: "Implementation and focused checks finished.", progress: true });
  assert.equal(result.outcome.decision, "handoff"); assert.equal(calls[0].vibe64User.username, "owner");
  await assert.rejects(commands.managePlan("session-1", { operation: "outcome", ...read.workflow, turnId: "old", decision: "complete", explanation: "Spoofed", progress: true }));
});

test("a live planning completion observed before its native event continues planning without reclassification", async t => {
  const f = await fixture(t);
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
  await f.service.send("session-1", { ...request, message: "Make the plan" }, f.context);
  await report(f, "continue");
  await f.service.afterTurn("session-1", end(f.state()), f.context, { recovered: true });
  assert.equal(f.state().status, "working"); assert.equal(f.state().stage, "planning"); assert.equal(f.sends.length, 2);
  assert.equal(f.helperCalls(), 1); assert.equal(f.sends[1].selection.modelId, "gpt-6-astra");
});

// Its handoff reports the review finished, as any review's outside the plan's Review and Deslop (16 Dec 2026: it no
// longer hands verification to Senior; "a junior review without a plan that reports handoff is finished in one turn").
test("an explicitly chosen Junior reviewer runs on Junior and leaves completing to Senior", async t => {
  const f = await fixture(t);
  f.router.respond = async () => ({ ok: true, text: '{"mode":"junior","reason":"review"}' });
  await f.service.send("session-1", { ...request, message: "Junior, review this work" }, f.context);
  assert.equal(f.sends[0].selection.modelId, "deepseek-flash");
  await assert.rejects(report(f, "complete"), /Only Senior/);
});

test("Stop during the first implementation ends the request, and Implement plan starts implementation again with a fresh message", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context);
  assert.equal(await f.service.cancel("session-1", f.context), false, "the caller must interrupt the admitted native turn");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1);
  // Its turn reported nothing on the plan, which stays ready with nothing built: the request ends, stopped.
  assert.deepEqual([f.state().status, f.state().stopped], ["complete", true]);
  await assert.rejects(f.service.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
    { code: "vibe64_assistant_routing_nothing_to_resume" });
  assert.equal(f.sends.length, 1, "the stopped request itself is never continued");
  const plan = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-again", message: "Implement the saved plan. I authorize implementation within its agreed scope.",
    planRevision: plan.revision, submissionKind: "send" }, f.context);
  assert.equal(f.state().status, "working"); assert.equal(f.state().stage, "implementation"); assert.equal(f.state().stopped, undefined);
  assert.equal(f.sends.length, 2); assert.notEqual(f.sends[1].input.messageId, f.sends[0].input.messageId);
});

// The chat composer shows answer controls for this reply; Auto must wait for that answer.
const question = "The agreed required-field rule is done.\n\n[1] Shall I also fix the unrelated findings now?\nPossible answers:\n- Yes, fix them\n- Not now";
function askPerson(f, messages = [{ role: "assistant", text: question }]) {
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId || request.messageId, text: "Execute the plan" },
    messages }];
}

for (const decision of ["continue", "handoff"]) test(`a final question stops the plan for the person even when the agent reported ${decision}`, async t => {
  const f = await fixture(t); await execute(f);
  await report(f, decision); askPerson(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1, "no automatic turn may start before the person answers");
  // The plan's step ends with the plan stopped on the question; the plan's stop, not the request, waits for the person.
  assert.equal(f.state().status, "complete"); assert.equal(f.state().stage, "implementation"); assert.equal(f.state().awaitingAnswer, undefined);
  assert.equal(await waitingKind(f), "question");
});

// The AI asks, reports its outcome and closes with one short line; the questions it wrote before that tool call are
// saved as commentary. Any later words end a question (the owner, 22 Dec 2026, superseding 96b12af22, which kept it
// open past a short closing line): the turn goes on as it reported, and the plan never waits on the question.
for (const [role, decision] of [["commentary", "wait"], ["commentary", "continue"], ["assistant", "handoff"]]) {
  test(`questions followed by a short closing message no longer ask (questions as ${role}, agent reported ${decision})`, async t => {
    const f = await fixture(t); await execute(f);
    await report(f, decision);
    askPerson(f, [{ role: "user", text: "Execute the plan" }, { role, text: question }, { role: "thinking", text: "Outcome reported." },
      { role: "assistant", text: "No files have changed. I'll continue once you've answered." }]);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.state().awaitingAnswer, undefined);
    assert.notEqual(await waitingKind(f), "question", "the AI said more: the plan waits on no question");
    if (decision === "continue") assert.equal(f.sends.length, 2, "the plan's next turn, as reported");
  });
}

// A tool call with no words after the questions keeps them: the plan waits for the answer.
test("questions followed by the outcome's tool call and no more words wait for the answer", async t => {
  const f = await fixture(t); await execute(f);
  await report(f, "continue");
  askPerson(f, [{ role: "user", text: "Execute the plan" }, { role: "assistant", text: question }, { role: "thinking", text: "Outcome reported." }]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1, "no automatic turn may start before the person answers");
  assert.equal(await waitingKind(f), "question", "the plan stops on the question, whatever outcome was reported");
});

test("a final question without an outcome is never resumed from the saved request; the reply starts the next request", async t => {
  const f = await fixture(t); await f.service.send("session-1", request, f.context);
  askPerson(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // Its turn reported nothing on the plan: the request ends waiting for the person's answer, the plan untouched.
  assert.equal(f.state().status, "complete"); assert.equal(f.state().followup, undefined); assert.equal(f.state().awaitingAnswer, true);
  await f.restart().reconcile("session-1", f.context);
  await assert.rejects(f.service.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
    { code: "vibe64_assistant_routing_nothing_to_resume" });
  assert.equal(f.sends.length, 1, "neither recovery nor Continue may resend the original request");
  await f.service.send("session-1", { messageId: "answer-1", message: "Yes, fix them", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 2); assert.equal(f.sends[1].input.messageId, "answer-1"); assert.equal(f.state().messageId, "answer-1");
});

test("Stop after a plan's question marks its ended request stopped, changes nothing of the waiting plan, and the person's answer carries it on", async t => {
  // Its turn was sent and ended asking, so nothing runs: the request already ended (a request never waits, 10 Dec 2026).
  const f = await fixture(t); await execute(f);
  await report(f, "continue"); askPerson(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().awaitingAnswer], ["complete", "accepted", undefined]);
  assert.equal(await waitingKind(f), "question", "the plan waits for the answer");
  // Its question moved to the plan's stop, so the request holds no answer: Stop finds a sent turn, and its caller's
  // interrupt finds none running.
  assert.equal(await f.service.stop("session-1", f.context), false);
  assert.deepEqual([f.state().status, f.state().stopped, f.state().awaitingAnswer, f.state().error], ["complete", true, undefined, undefined]);
  assert.equal(await waitingKind(f), "question", "Stop keeps why the plan waits");
  assert.equal(f.sends.length, 1, "nothing starts by itself");
  await f.service.send("session-1", goOn(), f.context);
  assert.equal(f.sends.length, 2, "the person's answer carries it on");
  assert.deepEqual([f.state().messageId, f.state().status, await runState(f)], ["next-1", "working", "working"]);
});

const checkedPlan = planDocument() + "\n- [x] Required-name validation verified\n";
async function completePlan(f, role = "review") {
  if (role === "review") await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, role);
}
async function savingFixture(t, preferences, options) {
  const saves = [];
  const f = await fixture(t, preferences, { ...options, onPlanCompleted: async () => { saves.push(saves.length); return "Saved automatically."; } });
  return Object.assign(f, { saves });
}
// Auto's work on a plan, up to Senior's check of it: the turn that completes the plan.
async function checking(t) {
  const f = await savingFixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, checkedPlan);
  await review(f);
  assert.equal(f.state().stage, "review");
  return f;
}

test("a Senior chat executing a plan reports it finished and its Review and Deslop completes it: nothing runs per step or per turn, and Save runs once, last", async t => {
  const f = await savingFixture(t, { mode: "senior" });
  await publishPlanFixture(f.context, checkedPlan);
  await f.service.send("session-1", request, f.context);
  await finish(f, "continue");
  assert.equal(f.state().stage, "implementation", "a plan step is not the end of the work");
  assert.deepEqual(started(f), [], "nothing starts per step or per turn");
  await assert.rejects(completePlan(f, "senior"), { code: "vibe64_work_plan_review_completes" }, "Senior's implementation never completes the plan");
  // complete from the implementation is the plan's finish report: its Review and Deslop follows.
  await finish(f, "complete");
  assert.deepEqual([f.state().stage, f.state().planReview, f.sends.length], ["review", true, 3]);
  await completePlan(f, "review");
  await finish(f, "complete");
  assert.equal(f.state().status, "complete"); assert.equal(await readWorkPlan(f.context), null);
  assert.equal((await planHistory(f.context)).length, 1);
  assert.equal(f.sends.length, 3, "nothing follows the Review and Deslop");
  assert.ok(f.sends.every(({ selection }) => selection.modelId === f.assignments.senior.modelId), "Senior does every part");
  assert.equal(f.helperCalls(), 0);
  assert.deepEqual(f.saves, [0], "Save runs once, last"); assert.deepEqual(started(f), [AUTO_SAVE_STARTED]);
  assert.deepEqual(passNotices(f), []);
  for (const { input } of f.sends) assert.match(input.message, /Vibe64 saves this work automatically .*never ask the person to press Save\./, "every turn knows Save is automatic");
});

test("a request without a plan that its agent reports finished ends there and is saved, with no review", async t => {
  const f = await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 1); assert.deepEqual(f.saves, [0]);
  assert.deepEqual(started(f), [AUTO_SAVE_STARTED]);
});

// The person steers a message into the running turn, as a chat's composer does.
async function steer(f, messageId = "status", message = "status?") {
  const { turnId } = f.state();
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.send("session-1", { messageId, message, submissionKind: "steer" }, f.context);
  f.agent.sessionState = async () => ({ turn: { active: false } });
}
// The store reads the newest entries back to the userLimit-th one with a user message.
function transcript(f, entries) {
  f.context.runtime.store.readConversationTail = async (_sessionId, { userLimit = 2 } = {}) => {
    const tail = [];
    let users = 0;
    for (const turn of [...entries].reverse()) {
      tail.unshift(turn);
      if (turn.user && ++users >= userLimit) break;
    }
    return tail;
  };
}
// A transcript entry: the user message that starts it, if any, its commentary and its final reply, if any.
const entry = (messageId, final = "") => ({
  user: messageId ? { messageId, text: messageId } : null,
  assistant: final ? { role: "assistant", text: final } : null,
  messages: [...messageId ? [{ role: "user", text: messageId }] : [], { role: "commentary", text: "Checking the form." },
    ...final ? [{ role: "assistant", text: final }] : []]
});
// The transcript a steered Claude turn leaves (the Claude stream test proves it):
// the turn's own message keeps its commentary, and the reply to the steer and the
// turn's final reply join the steered message.
function steeredTail(f, steerId, final) {
  const turnMessage = f.state().followup?.messageId || f.state().messageId;
  transcript(f, [
    { user: { messageId: turnMessage, text: "Senior reviews and deslops the plan's changes." }, assistant: null,
      messages: [{ role: "user", text: "Senior reviews and deslops the plan's changes." }, { role: "commentary", text: "Checking the form." }] },
    { user: { messageId: steerId, text: "status?" }, assistant: final ? { role: "assistant", text: final } : null,
      messages: [{ role: "user", text: "status?" }, { role: "commentary", text: "Almost done." },
        ...final ? [{ role: "assistant", text: final }] : []] }
  ]);
}
// The receipt of a project message the turn sends: a system notice in an entry of
// its own, so the runtime writes the turn's later output into a fresh entry after it.
const receipt = {
  user: null, assistant: null,
  system: { role: "system", messageId: "project-message:other-app:session-2:reply-1", text: "Message to other-app: delivered\n\nThe check passes." },
  messages: [{ role: "system", text: "Message to other-app: delivered\n\nThe check passes." }]
};

// Item 31, 8 Dec 2026 (the owner: "A plan continues when a person speaks"): a steer is the person's message, which
// reaches the running turn and makes its report stale; it no longer stops the plan (until then it did, and only Retry
// went on). The turn's next report moves the plan on as any turn's does, and its end is decided as any turn's is.
test("a person's steer into Senior's Review and Deslop keeps the plan Building: the turn's later complete runs the final check, archives and saves once", async t => {
  const f = await checking(t);
  await completePlan(f);
  await report(f, "complete");
  await steer(f);
  assert.equal(await runState(f), "working", "the steer never stops the plan");
  await report(f, "complete");
  steeredTail(f, "status", "Plan complete: the form rejects a blank name and its tests pass.");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await planHistory(f.context)).length, 1, "the plan is completed and archived");
  assert.deepEqual(f.saves, [0], "Save runs once, last");
});

for (const [name, steered, final] of [
  ["its final reply is missing", "status", ""],
  ["the reply follows a message that is not this turn's", "another-request", "Unrelated answer."]
]) test(`a steered check of the plan waits when ${name}: the plan stays Building, nothing completes or saves`, async t => {
  const f = await checking(t);
  await completePlan(f);
  await steer(f);
  await report(f, "complete");
  steeredTail(f, steered, final);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(await runState(f), "working");
  assert.match(f.state().error, /final explanation was not confirmed/u);
  assert.equal((await planHistory(f.context)).length, 0, "the plan is not completed");
  assert.deepEqual(f.saves, []);
});

// Item 31 (the owner: "A plan continues when a person speaks") made a steer after the report stale, so the step went on
// with a turn that reports again. For a Review and Deslop that completed the plan, the plan's own state decides (the
// owner, 11 Dec 2026, after public's "general" ran its whole review again for "Are you doing anything right now?"): its
// final reply is there, so the final check runs and the plan is archived and saved, with no other turn.
test("a check of the plan steered after its outcome, that never reports again: the plan it completed goes to its final check", async t => {
  const f = await checking(t);
  await completePlan(f);
  await report(f, "complete");
  await steer(f);
  steeredTail(f, "status", "Plan complete.");
  const sent = f.sends.length;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await planHistory(f.context)).length, 1, "the completed plan is checked and archived");
  assert.equal(f.sends.length, sent, "no other turn runs");
  assert.deepEqual(f.saves, [0], "Save runs once, last");
});

test("a person's steer into Junior's implementation keeps the plan Building: its later handoff starts the Review and Deslop", async t => {
  const f = await savingFixture(t, { mode: "auto" });
  await publishPlanFixture(f.context, checkedPlan);
  await execute(f);
  await report(f, "handoff");
  await steer(f);
  assert.equal(await runState(f), "working", "the steer never stops the plan");
  await report(f, "handoff");
  steeredTail(f, "status", "Implemented the blank-name check and its tests.");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(await runState(f), "working");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(f.sends.length, 3, "the request, the steer and Senior's Review and Deslop");
});

for (const stage of ["implementation", "review"]) test(`a ${stage} turn whose final reply follows its own project message's receipt completes`, async t => {
  const f = stage === "review" ? await checking(t) : await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  if (stage === "review") await completePlan(f);
  else await f.service.send("session-1", request, f.context);
  await report(f, "complete", { involved: stage === "review" });
  transcript(f, [entry(f.state().followup?.messageId || request.messageId), receipt, entry("", "Done; I told the other app the check passes.")]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete", f.state().error);
  assert.deepEqual(f.saves, stage === "review" ? [0] : [], "only finished work that changed files saves, once");
  assert.deepEqual(started(f), stage === "review" ? [AUTO_SAVE_STARTED] : []);
});

test("a check of the plan steered twice keeps the plan Building: its complete runs the final check, archives and saves once", async t => {
  const f = await checking(t);
  await completePlan(f);
  await steer(f, "status", "status?");
  await steer(f, "eta", "how long?");
  await report(f, "complete");
  transcript(f, [entry(f.state().followup.messageId), entry("status"), entry("eta", "Plan complete.")]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await planHistory(f.context)).length, 1, "the plan is completed and archived");
  assert.deepEqual(f.saves, [0]);
});

test("a steered implementation turn that changed nothing completes with nothing after it and no Save", async t => {
  const f = await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { ...request, message: "What does the form validate?" }, f.context);
  await steer(f);
  await report(f, "complete", { involved: false, explanation: "Answered; no files changed." });
  steeredTail(f, "status", "It rejects a blank name; nothing changed.");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete"); assert.equal(f.state().error, undefined);
  assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
  assert.equal(f.sends.length, 2, "the request and the steer");
});

test("a check of the plan still waits when the only reply comes after another request's message", async t => {
  const f = await checking(t);
  await completePlan(f);
  await report(f, "complete");
  transcript(f, [entry(f.state().followup.messageId), entry("another-request"), entry("", "Unrelated answer.")]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete"); assert.match(f.state().error, /final explanation was not confirmed/);
  assert.deepEqual(f.saves, []);
});

test("Stop runs nothing after the stopped turn and saves nothing", async t => {
  const f = await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await f.service.cancel("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete"); assert.equal(f.state().stopped, true);
  assert.equal(f.sends.length, 1); assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
});

test("a question that changes nothing runs nothing after it and saves nothing", async t => {
  const f = await savingFixture(t, { mode: "junior" }, { readyPlan: false });
  await f.service.send("session-1", { ...request, message: "What does the form validate?" }, f.context);
  await finish(f, "complete", { involved: false, explanation: "Answered; no files changed." });
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 1);
  assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
  assert.equal(assistantRoutingStatusLabel(f.state()), "Reply finished.");
});

test("a direct turn that ends without reporting is a plain reply: nothing runs after it and nothing is saved", async t => {
  const f = await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete"); assert.equal(f.state().error, undefined);
  assert.equal(f.sends.length, 1); assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
});

test("wait ends its request and saves nothing; the person's next message does the work, and that is saved", async t => {
  const f = await savingFixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await finish(f, "wait", { involved: false, explanation: "Which error colour should I use?" });
  assert.equal(f.state().status, "complete"); assert.equal(f.state().stage, "implementation");
  assert.equal(f.sends.length, 1); assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
  await assert.rejects(f.service.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
    { code: "vibe64_assistant_routing_nothing_to_resume" });
  await f.service.send("session-1", { messageId: "answer-1", message: "Red.", submissionKind: "send" }, f.context);
  assert.equal(f.state().messageId, "answer-1");
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 2);
  assert.deepEqual(started(f), [AUTO_SAVE_STARTED]); assert.deepEqual(f.saves, [0]);
});

test("Auto work without a plan goes straight to Save after Junior's turn", async t => {
  const f = await savingFixture(t, { mode: "auto" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 1, "no Senior turn");
  assert.deepEqual(f.saves, [0]); assert.deepEqual(started(f), [AUTO_SAVE_STARTED]);
  assert.ok(noticeTexts(f).some(text => text.startsWith("Work finished.")));
  assert.equal(assistantRoutingStatusLabel(f.state()), "Work finished.");
});

test("a lesson's work runs no pass and is never saved automatically, whatever its settings say", async t => {
  const f = await savingFixture(t, { mode: "junior" }, { readyPlan: false });
  // A lesson's runtime is bound to its learner's attempt.
  f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
  await f.service.send("session-1", request, f.context);
  assert.equal(f.state().workflow, false); assert.equal(f.state().reviewsPlan, false);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "complete"); assert.equal(f.sends.length, 1);
  assert.deepEqual(started(f), []); assert.deepEqual(f.saves, []);
});

// 16 Dec 2026 (session 2026-12-05_13-41-49): Router read a fix request as a review; its turn fixed it and reported
// handoff, which was taken for rework ("Returning to Junior for rework") and cost a second turn. Only the plan's Review
// and Deslop sends rework back: any other review's handoff reports the request finished, in its one turn.
for (const role of ["senior", "junior"]) test(`in Auto, a ${role} review without a plan that reports handoff is finished in one turn`, async t => {
  const f = await savingFixture(t, { mode: "auto" }, { readyPlan: false });
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: role, reason: "review" }) });
  await f.service.send("session-1", request, f.context);
  assert.equal(f.state().stage, "review");
  await finish(f, "handoff", { involved: false, explanation: "Both leftovers fixed and checked." });
  assert.deepEqual([f.state().status, f.state().error, f.sends.length], ["complete", undefined, 1]);
  assert.deepEqual(noticeTexts(f).filter(text => !text.startsWith("Save")), ["Work finished.\n\nBoth leftovers fixed and checked."]);
  assert.equal(assistantRoutingStatusLabel(f.state()), "Work finished.");
  assert.doesNotMatch(f.sends[0].input.message, /hand back to Junior|return to your own implementation/u, "no rework is offered outside a plan");
  assert.deepEqual(f.saves, [0]);
});

// 16 Dec 2026: a compaction replaced an Auto turn's opening message with the model's summary, and the turn ended
// without the outcome it was told to report. After an engine compacts a running turn, its chat's routing hands back
// the same outcome instructions the turn opened with, from the saved request, for a plan's turn and a request without
// a plan alike; nothing once the request has ended, and nothing for a turn that only answers.
test("after a compaction, a plan's running turn and an ordinary request get their outcome instructions back", async t => {
  const outcome = /Auto workflow stage: implementation\.[\s\S]*vibe64-helper plan outcome/u;
  const plan = await savingFixture(t, { mode: "auto" });
  await execute(plan);
  const planText = await plan.service.afterCompaction("session-1");
  assert.match(planText, outcome);
  assert.ok(plan.sends[0].input.message.includes(planText), "the same text the turn opened with");
  await finish(plan, "continue");
  assert.match(await plan.service.afterCompaction("session-1"), outcome, "the plan's next turn too");

  const ordinary = await savingFixture(t, { mode: "auto" }, { readyPlan: false });
  await ordinary.service.send("session-1", request, ordinary.context);
  const text = await ordinary.service.afterCompaction("session-1");
  assert.match(text, outcome);
  assert.ok(ordinary.sends[0].input.message.includes(text));
  await finish(ordinary, "handoff", { involved: false });
  assert.equal(ordinary.state().status, "complete");
  assert.equal(await ordinary.service.afterCompaction("session-1"), "", "an ended request gets nothing");

  const answer = await savingFixture(t, { mode: "auto" }, { readyPlan: false });
  answer.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "junior", reason: "conversation" }) });
  await answer.service.send("session-1", { ...request, messageId: "question", message: "What does this do?" }, answer.context);
  assert.equal(answer.state().status, "working");
  assert.equal(await answer.service.afterCompaction("session-1"), "", "a turn that only answers reports no outcome");
});

test("with automatic save off, finished work is not saved", async t => {
  const f = await savingFixture(t, { mode: "senior", autoSave: false }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete"); assert.deepEqual(f.saves, []);
  assert.deepEqual(started(f), []);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].input.message, /the person saves finished work with the Save button, and `vibe64-helper session save` refuses in this chat\./,
    "the turn knows the person saves, and that its own save command refuses");
  assert.doesNotMatch(f.sends[0].input.message, /saved automatically/);
});

test("Deslop typed in Main chat runs as a request of its own, never a plan, and generated Junior work reviews no plan", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { ...request, messageId: "deslop", message: "Deslop" }, f.context);
  assert.deepEqual([f.state().task, f.state().stage, f.state().resolvedMode], ["deslop", null, "senior"]);
  assert.equal(await readWorkPlan(f.context), null, "no plan is made for it");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1, "nothing follows it");
  await f.service.send("session-1", { ...request, messageId: "generated" }, { ...f.context, purpose: "junior" });
  assert.equal(f.state().workflow, false); assert.equal(f.state().reviewsPlan, false);
});

// How a turn is told to end: Auto's Junior implementing a plan says the work
// continues after it, since Senior reviews the plan; every other
// workflow turn ends normally.
const CONTINUES = "When you report continue or handoff, this piece of work continues automatically after your turn: end your final reply with what you changed and what you verified, and don't use it to ask the person to try, publish or deploy the work or to offer next steps.";
// Either way, the turn records the commit message every Save uses.
const SAVE_MESSAGE = " Whenever you finish a piece of work, and before `vibe64-helper session save`, record its commit message with `vibe64-helper session save-message` (the message on stdin) after your last edit, covering all the work since the last Save: the next Save, the person's included, commits it word for word in this session's repository and each connected one only while their files are as they were when you recorded it, and, when none is recorded, it carries the messages of the commits you made yourself. Its subject says what changed; for a fix its body gives `Symptom:` (the exact error text, word for word), `Cause:`, `Class:` (what else could fail the same way, and what was checked) and `Guard:` when a check now catches it.";
const SAVE_ON = "Vibe64 saves this work automatically once it is finished, after the plan's Review and Deslop. Before then, save each finished and checked stage of a plan, or a finished piece of work, yourself with `vibe64-helper session save`, never mid-edit, running `vibe64-helper session update` first when session status says this session is behind; once it has saved, tell the other sessions you are working with, so they update before building on the old code. After your complete reply, say what you saved or that the work will be saved automatically, as a note that never replaces the reply, since the person reads only your final response; never ask the person to press Save." + SAVE_MESSAGE;
const SAVE_OFF = "This chat's settings turn automatic save off: the person saves finished work with the Save button, and `vibe64-helper session save` refuses in this chat." + SAVE_MESSAGE;
const continues = f => f.sends.map(({ input }) => input.message.includes(CONTINUES));
const withMode = (mode, settings) => ({ ...(mode === "custom" ? { override: customOverride } : {}), mode, ...settings });

test("in Auto, Junior's implementation of a plan says the work continues, and Senior's check of it ends normally", async t => {
  // A session source, whose history names the base Genesis's requests start from.
  const f = await savingFixture(t, { mode: "auto" }, { source: true });
  await publishPlanFixture(f.context, checkedPlan);
  await f.service.send("session-1", request, f.context);
  await finish(f, "continue");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  // Substantial rework goes back to Junior, whose implementation Senior checks again.
  await finish(f, "handoff", { explanation: "The check found substantial rework." });
  assert.equal(f.state().stage, "implementation");
  await finish(f, "handoff");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(f.state().status, "complete"); assert.deepEqual(f.saves, [0]);
  assert.deepEqual(continues(f), [true, true, false, true, false], "Junior's turns go on; the plan's Review and Deslop ends the work normally");
  for (const { input } of f.sends) {
    // The plan's Review and Deslop keeps Genesis's requests last: its save line comes before them.
    if (input.displayMessage === "Senior reviews and deslops the plan's changes.") {
      assert.ok(input.message.includes(`\n${SAVE_ON}`) &&
        input.message.endsWith(`Deslop: the changes since base commit ${f.source.canonical}, judged against the whole app.`), "Genesis's requests stay last");
      continue;
    }
    assert.ok(input.message.endsWith(`\n${SAVE_ON}`), "the save line stays last");
    if (input.message.includes(CONTINUES)) assert.ok(input.message.endsWith(`\n${CONTINUES}\n${SAVE_ON}`), "the work goes on, then it is saved");
  }
});

for (const mode of ["auto", "senior", "junior", "custom"]) test(`in ${mode}, work without a plan ends with its only turn, and a direct chat's built plan goes to its Review and Deslop, whatever Save says`, async t => {
  for (const plan of mode === "auto" ? [false] : [false, true]) for (const autoSave of [true, false]) {
    const f = await savingFixture(t, withMode(mode, { autoSave }), { readyPlan: plan });
    await f.service.send("session-1", request, f.context);
    await finish(f, "handoff", { involved: plan });
    assert.deepEqual(continues(f).slice(0, 1), [false]);
    assert.ok(f.sends[0].input.message.endsWith(`\n${autoSave ? SAVE_ON : SAVE_OFF}`), `plan ${plan}, save ${autoSave}`);
    if (plan) {
      // The built plan's finish report starts its one Review and Deslop; nothing is saved before it completes the plan.
      assert.deepEqual([f.state().stage, f.state().planReview, f.state().status, f.sends.length], ["review", true, "working", 2], `save ${autoSave}`);
      assert.deepEqual(f.saves, []);
      continue;
    }
    assert.equal(f.state().status, "complete", `plan ${plan}, save ${autoSave}`);
    assert.deepEqual(f.saves, autoSave ? [0] : []);
  }
});

test("turns that run nothing after them never say the work continues", async t => {
  const plain = async (preferences, input, options = {}) => {
    const f = await fixture(t, preferences, { readyPlan: false });
    if (options.lesson) f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
    if (options.reason) f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior", reason: options.reason }) });
    await f.service.send("session-1", { ...request, ...input }, { ...f.context, ...options.context });
    assert.equal(f.sends.length, 1);
    return f.sends[0].input.message;
  };
  for (const message of [
    await plain({ mode: "senior" }, { message: "Deslop" }),
    await plain({ mode: "senior" }, { message: "UI pass" }),
    await plain({ mode: "senior" }, {}, { context: { purpose: "junior" } }),
    await plain({ mode: "junior" }, {}, { lesson: true }),
    await plain({ mode: "auto" }, { message: "What does the form validate?" }, { reason: "conversation" }),
    await plain({ mode: "auto" }, { message: "Make a plan" }, { reason: "planning" }),
    await plain({ mode: "auto" }, {})
  ]) assert.ok(!message.includes(CONTINUES), message);
});

// The owner's messages in Auto chats with what Router decided for each (another project's chats, 2026-11-12; mobilynet,
// 2026-11-23, after a question Junior answered), and a plan as Junior drafted it; "…" stands for text the record elides.
const PLAN_REQUESTS_ROUTED_TO_JUNIOR = [
  ["conversation", "[1] Yes, make a plan from it [2] … IN THE SAME PLAN: …"],
  ["conversation", "ok make the plan!"],
  ["implementation", "OK make the plan!"]
];
const JUNIOR_DRAFT = "# Contact threads\n\n- [ ] One thread per contact\n- [ ] Replies join their contact's thread\n\n" +
  "## Technical details\nGroup messages by contact id.\n";

/** Senior's planning turn after a handoff: the person's request, no draft, and the notice that Senior is making the plan. */
function assertSeniorMakesThePlan(f, message, send) {
  assert.equal(send.selection.modelId, f.assignments.senior.modelId);
  assert.equal(send.input.displayMessage, "Senior makes the plan.");
  assert.match(send.input.message, /^\[Vibe64 role: Senior\./u);
  assert.match(send.input.message, /Make the plan: my request asks to make or change a plan, and only Senior creates a plan/);
  assert.match(send.input.message, /Write it now through vibe64-helper plan from my request, the conversation and accepted steering/);
  assert.ok(send.input.message.includes(`Original request: ${message}`), "Senior gets the person's request");
  assert.match(send.input.message, /handed this request to Senior and wrote no plan/);
  assert.doesNotMatch(send.input.message, /turn's draft|draft is below|draft continues/iu, "and no draft to anchor on");
  assert.ok(!send.input.message.includes("One thread per contact"));
  assert.match(send.input.message, /Auto workflow stage: planning\./);
  assert.deepEqual([f.state().resolvedMode, f.state().reason, f.state().stage, f.state().status, f.state().workflow],
    ["senior", "planning", "planning", "working", false]);
  assert.equal(f.state().planHandoff, undefined);
  assert.ok(noticeTexts(f).includes("Senior is making the plan."), noticeTexts(f).join("\n"));
}

for (const [reason, message] of PLAN_REQUESTS_ROUTED_TO_JUNIOR) {
  test(`in Auto, Junior hands a plan request to Senior with plan handoff and writes nothing (Router said Junior, ${reason}: ${message})`, async t => {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
    await publishPlanFixture(f.context, planDocument("completed"));
    f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "junior", reason }) });
    await f.service.send("session-1", { ...request, message }, f.context);
    // Router read the owner's message under the rule that makes it planning; this stand-in still answered Junior.
    const routed = f.router.classifyInputs[0].message;
    assert.ok(routed.includes(JSON.stringify(message)), routed);
    assert.match(routed, /Decide the reason from the latest message first/);
    assert.equal(f.sends[0].selection.modelId, f.assignments.junior.modelId);
    // Junior's Auto guidance hands the request on, writing nothing, and never sends the person to another mode.
    assert.match(f.sends[0].input.message, /write nothing.*run vibe64-helper plan handoff and end your turn with one short line saying Senior is making the plan/su);
    assert.doesNotMatch(f.sends[0].input.message, /your draft|plan new with the complete plan|switch(ing)? Chat mode/);
    const { plan, handoffs, revisions } = await planCommands(f);
    const handed = await plan({ operation: "handoff" });
    assert.equal(handed.handedTo, "senior");
    assert.match(handed.message, /End your turn now with one short line saying Senior is making the plan/);
    assert.deepEqual(handoffs.map(({ operation }) => operation), ["handoff"]);
    assert.deepEqual(Object.keys(f.state().planHandoff).sort(), ["operation", "reason", "role", "turnId"], "a handoff carries no draft");
    assert.equal((await readWorkPlan(f.context)).status, "completed", "nothing is saved in Junior's turn");
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.sends.length, 2, "Senior's turn follows without the person asking");
    assert.equal(f.helperCalls(), 1, "the handoff needs no second routing");
    assertSeniorMakesThePlan(f, message, f.sends[1]);
    assert.equal(f.sends[1].input.turnMetadata.assistantRouting.reason, "planning");
    // Senior saves it, as its planning turn may, and planning then waits as it always does.
    const reopened = await plan({ operation: "reopen", ...await revisions() });
    assert.equal(reopened.status, "active");
    await finish(f, "wait", { explanation: "The plan is saved; implementing it waits for your go-ahead." });
    assert.equal(f.sends.length, 2); assert.equal(f.state().status, "complete"); assert.equal(f.state().stage, "planning");
  });
}

test("in Auto, a plan Junior writes anyway is refused and handed to Senior without its text", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, planDocument("completed"));
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "junior", reason: "implementation" }) });
  const message = "OK make the plan!";
  await f.service.send("session-1", { ...request, message }, f.context);
  const { plan, handoffs, revisions } = await planCommands(f);
  await assert.rejects(plan({ operation: "new", text: JUNIOR_DRAFT, archiveCurrent: true, ...await revisions() }), (error) => {
    assert.equal(error.code, "vibe64_work_plan_handed_to_senior");
    assert.match(error.message, /Vibe64 hands this request to Senior's planning turn as soon as your turn ends, and Senior writes the plan from the request and the conversation/);
    assert.match(error.message, /Next time, run vibe64-helper plan handoff instead of writing a plan/);
    assert.match(error.message, /do not ask the person to switch modes or to ask Senior/);
    return true;
  });
  assert.equal(handoffs.length, 1);
  assert.equal(Object.hasOwn(f.state().planHandoff, "draft"), false, "the refused text is not kept");
  assert.equal((await readWorkPlan(f.context)).status, "completed", "nothing is saved in Junior's turn");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 2);
  assertSeniorMakesThePlan(f, message, f.sends[1]);
});

for (const [routed, message] of [[{ mode: "junior", reason: "planning" }, "OK make the plan!"], [{ mode: "junior", reason: "planning" }, "Junior: make the plan"]]) {
  test(`planning in Auto is always Senior's, whatever role Router or the message names (${message})`, async t => {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    f.router.respond = async () => ({ ok: true, text: JSON.stringify(routed) });
    await f.service.send("session-1", { ...request, message }, f.context);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].selection.modelId, f.assignments.senior.modelId);
    assert.match(f.sends[0].input.message, /^\[Vibe64 role: Senior\./u);
    assert.deepEqual([f.state().resolvedMode, f.state().reason, f.state().stage], ["senior", "planning", "planning"]);
  });
}

test("in Auto, Junior's refused Plan content write goes to no one: it hears how to retry and how a scope change reaches Senior", async t => {
  const f = await fixture(t);
  await f.service.send("session-1", request, f.context);
  const { plan, handoffs, revisions } = await planCommands(f);
  const current = await readWorkPlan(f.context);
  await assert.rejects(plan({ operation: "write", text: `${current.text}\n- [ ] A requirement nobody agreed\n`, ...await revisions() }), (error) => {
    assert.equal(error.code, "vibe64_work_plan_content_senior_only");
    assert.match(error.message, /^Only Senior can change Plan content\. Junior may change existing checklist ticks \(- \[ \], - \[~\] or - \[x\]\) and items' State and Checked lines only/);
    assert.match(error.message, /run vibe64-helper plan handoff instead and end your turn: in Auto, Senior makes the change in its own turn right after yours/);
    return true;
  });
  assert.deepEqual(handoffs, [], "a slip while ticking marks derails nothing");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review", "Junior's implementation goes on to Senior's check as before");
  assert.equal(f.sends.length, 2); assert.equal(f.sends[1].input.displayMessage, "Senior reviews and deslops the plan's changes.");
});

test("a stopped turn hands its refused plan to no one", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  f.router.respond = async () => ({ ok: true, text: '{"mode":"junior","reason":"conversation"}' });
  await f.service.send("session-1", { ...request, message: "OK make the plan!" }, f.context);
  const { plan } = await planCommands(f);
  await assert.rejects(plan({ operation: "new", text: JUNIOR_DRAFT }), { code: "vibe64_work_plan_handed_to_senior" });
  assert.equal(await f.service.cancel("session-1", f.context), false);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(f.sends.length, 1, "Stop means stop: no Senior turn");
  assert.equal(f.state().stopped, true); assert.equal(f.state().stage, null);
});

test("a Junior chat writes no plan: it says plans need Senior or Auto, and keeps the refusal of one it writes anyway", async t => {
  const f = await fixture(t, { mode: "junior" }, { readyPlan: false });
  await f.service.send("session-1", { ...request, message: "Make a plan for contact threads" }, f.context);
  assert.match(f.sends[0].input.message, /In a Junior chat, if asked for those operations, write nothing, not even a chat-only outline, and tell the person that plans need Senior or Auto/);
  const { plan, handoffs } = await planCommands(f);
  // There is no Senior in this chat to hand the plan to.
  await assert.rejects(plan({ operation: "handoff" }), (error) => {
    assert.equal(error.code, "vibe64_work_plan_handoff_unavailable");
    assert.match(error.message, /^This is a Junior chat, with no Senior to hand the plan to: write nothing, and tell the person that plans need Senior or Auto/);
    return true;
  });
  await assert.rejects(plan({ operation: "new", text: JUNIOR_DRAFT }), (error) => {
    assert.equal(error.code, "vibe64_work_plan_senior_required");
    assert.match(error.message, /^This is a Junior chat: it can update a plan's checklist marks and Progress, but only Senior creates a plan/);
    assert.match(error.message, /Tell the person to switch Chat mode to Senior or Auto and ask again; write no plan/);
    return true;
  });
  assert.deepEqual(handoffs, [], "nothing goes to Senior");
  assert.equal(await readWorkPlan(f.context), null);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1); assert.equal(f.state().status, "complete");
});

// Stop ends the turn; the next message is a new request whichever way the composer sends it (a steer while it still
// shows the turn running), and the turn still ending takes none of it.
for (const ending of [0, 2]) for (const submissionKind of ["send", "steer"]) {
  test(`after a Stop, the next Auto message is routed afresh, never steered into the stopped turn (${submissionKind}, ${ending ? "while the stopped turn is still ending" : "once it has ended"})`, async t => {
    const f = await fixture(t);
    await f.service.send("session-1", request, f.context);
    assert.equal(await f.service.stop("session-1", f.context), false, "the accepted turn still needs its interrupt");
    const stopped = f.state();
    assert.equal(stopped.stopped, true);
    let checks = 0;
    f.agent.sessionState = async () => ({ turn: { active: ++checks <= ending, id: stopped.turnId } });
    f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"planning"}' });
    await f.service.send("session-1", { messageId: "request-2", message: "Make the plan", submissionKind }, f.context);
    assert.ok(checks > ending, "the message waited for the stopped turn to end");
    assert.equal(f.helperCalls(), 2, "Router classifies the new message");
    assert.equal(f.sends.length, 2);
    assert.equal(f.sends[1].input.messageId, "request-2");
    assert.match(f.sends[1].input.message, /^\[Vibe64 role: Senior\./u, "a routed request, not a steer of the stopped turn");
    assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
    assert.deepEqual([f.state().messageId, f.state().stage, f.state().stopped], ["request-2", "planning", undefined]);
  });
}

test("a message sent while a stopped turn will not end is left unsent, never steered into it", async t => {
  const f = await fixture(t);
  await f.service.send("session-1", request, f.context);
  await f.service.stop("session-1", f.context);
  const stopped = f.state();
  f.agent.sessionState = async () => ({ turn: { active: true, id: stopped.turnId } });
  const realNow = Date.now;
  let now = realNow();
  // Each look at the turn moves the clock on a second, so the ten-second wait ends without ten real seconds.
  Date.now = () => (now += 1000);
  t.after(() => { Date.now = realNow; });
  await assert.rejects(f.service.send("session-1", { messageId: "request-2", message: "Make the plan", submissionKind: "steer" }, f.context),
    { code: "vibe64_assistant_routing_stopped_turn_ending", delivery: "not-sent" });
  Date.now = realNow;
  assert.equal(f.sends.length, 1); assert.equal(f.helperCalls(), 1);
  assert.equal(f.state().messageId, request.messageId); assert.equal(f.state().stopped, true);
});
