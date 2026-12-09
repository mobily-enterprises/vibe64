import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

// A plan runs its independent items together, and an implementing turn keeps the plan's items current: Vibe64 tells
// it which items to start, refuses its report while an item is open, and refuses it when the turn changed files and
// moved no item.

const end = (state) => ({ payload: { agentRun: { active: false, state: "completed", providerTurnId: state.turnId } } });
async function finish(f, decision) {
  await reportOutcome(f, decision, { involved: true });
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.followup?.messageId || state.messageId, text: "Execute the plan" },
    assistant: { text: "Actual final explanation." }, messages: [{ role: "assistant", text: "Actual final explanation." }] }];
  await f.service.afterTurn("session-1", end(state), f.context);
}
async function writePlan(f, change, role) {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "write", text: change(plan.text), expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "" }, role);
}
async function implement(f, text) {
  await publishPlanFixture(f.context, text);
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
}

// The owner's plan of 6 Dec 2026: item 4 (credit grants) waited behind item 2 (a Console message), unrelated to it.
const PARALLEL_PLAN = "Status: active\n# Shop launch\n\nThe agreed required-field rule stays.\n\n" +
  "- [ ] Console message\n  Depends on: none\n- [ ] Storage bucket\n  Depends on: none\n- [ ] Credit grants\n  Depends on: none\n" +
  "- [ ] Upload avatars\n  Depends on: 2\n\n## Technical details\nKeep each part in its own module.\n";

test("Implement plan starts every ready item in one turn; a blocked item holds back only its dependants; Review comes once every item is proven", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await implement(f, PARALLEL_PLAN);
  const message = f.sends[0].input.message;
  assert.match(message, /Start these plan items now, together: item 1, “Console message”, item 2, “Storage bucket”, and item 3, “Credit grants”\./u);
  assert.match(message, /Every item they depend on is built\. Split the plan finely: .* each with its own helper or subagent, and inside each item split again into subagents\./u);
  assert.doesNotMatch(message, /in the plan's order/u);
  // Junior records each item's state in the plan, as it records its ticks.
  await writePlan(f, (text) => text.replace("- [ ] Console message\n  Depends on: none", "- [ ] Console message\n  Depends on: none\n  State: working")
    .replace("- [ ] Storage bucket\n  Depends on: none", "- [ ] Storage bucket\n  Depends on: none\n  State: blocked: the owner binds a storage bucket")
    .replace("- [ ] Credit grants\n  Depends on: none", "- [ ] Credit grants\n  Depends on: none\n  State: working"), "junior");
  await writePlan(f, (text) => text.replace("- [ ] Console message", "- [~] Console message").replace("- [ ] Credit grants", "- [~] Credit grants"), "junior");
  // The blocked item, and the one waiting on it, keep the plan in Implementation: no Review and Deslop yet.
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_items_open");
    assert.match(error.message, /2 of 4 built, 0 proven\. Still - \[ \]: item 2, “Storage bucket” \(blocked on the person\), and item 4, “Upload avatars”\./u);
    return true;
  });
  await writePlan(f, (text) => text.replaceAll("- [~]", "- [x]").replace("- [ ] Storage bucket", "- [x] Storage bucket").replace("- [ ] Upload avatars", "- [x] Upload avatars"), "junior");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.sends.length], ["review", 2]);
});

const unmoved = { code: "vibe64_assistant_workflow_plan_items_unmoved", message: /^The plan is behind this turn's work: the session's files changed during this turn and no item moved/u };

test("a turn that changed files and moved no item can't report: Progress alone moves none, an item's State or mark does", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f, PARALLEL_PLAN);
  assert.equal(f.state().planTurn.items.length > 0, true, "the turn recorded the plan's items as it started");
  await writeFile(path.join(f.source.source, "console.js"), "export const message = 'Welcome';\n");
  // Handoff with items open is refused already, for its open items.
  for (const decision of ["continue", "wait"]) {
    await assert.rejects(reportOutcome(f, decision, { involved: true }), unmoved, decision);
  }
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "progress-write", progressText: "# Progress\n\nConsole message written.\n",
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "junior");
  await assert.rejects(reportOutcome(f, "continue", { involved: true }), unmoved, "Progress alone");
  await writePlan(f, (text) => text.replace("- [ ] Console message\n  Depends on: none", "- [ ] Console message\n  Depends on: none\n  State: working"), "junior");
  await finish(f, "continue");
  assert.deepEqual([f.state().status, f.state().stage, f.sends.length], ["working", "implementation", 2]);
  // The next turn starts from the plan as it now is: a mark it moves satisfies the check too.
  await writeFile(path.join(f.source.source, "console.js"), "export const message = 'Welcome back';\n");
  await assert.rejects(reportOutcome(f, "continue", { involved: true }), unmoved, "the next turn");
  await writePlan(f, (text) => text.replace("- [ ] Console message", "- [~] Console message"), "junior");
  await finish(f, "continue");
  assert.equal(f.sends.length, 3);
});

test("a turn that changed no files reports without moving an item", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f, PARALLEL_PLAN);
  await finish(f, "continue");
  assert.deepEqual([f.state().status, f.sends.length], ["working", 2]);
});

test("a turn that ran the whole suite in the shell during Implementation can't report: the refusal names the command", async (t) => {
  const runs = [];
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, turnShellRuns: { start: async () => ({}), wholeSuiteRuns: async () => runs } });
  await implement(f, PARALLEL_PLAN);
  runs.push("npm run verify");
  await assert.rejects(reportOutcome(f, "continue", { involved: true }), {
    code: "vibe64_assistant_workflow_whole_suite_run",
    message: /^This turn ran the whole suite in the shell \(npm run verify\) while the plan is in Implementation/u
  });
  // Named files are what an item's own checks run: the turn reports.
  runs.length = 0;
  await finish(f, "continue");
  assert.equal(f.state().status, "working");
});
