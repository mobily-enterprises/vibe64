import assert from "node:assert/strict";
import test from "node:test";
import {
  workPlanAwaitsApproval, workPlanFreshness, workPlanPausedStep, workPlanStatusLine, workPlanStep
} from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

const plan = (items, status = "active") => ({
  status,
  text: `# Contact threads\nStatus: ${status}\n\n${items.join("\n")}\n\n## Technical details\nGroup by contact.\n`
});
const work = ["- [x] One thread per contact", "- [ ] Replies join their thread", "- [ ] Old messages move over"];

test("a plan's step is read from the plan: its items not built, its Review and Deslop once every item is built, or completed", () => {
  // A plan written without Depends on lines keeps its order: each item depends on every earlier one.
  assert.deepEqual(workPlanStep(plan(work)), { step: "implementation", items: 3, built: 1, tested: 0, working: [],
    ready: [{ item: 2, title: "Replies join their thread" }], blocked: [], waiting: [{ item: 3, title: "Old messages move over" }] });
  // A half-ticked item is built: implementation moves to the next one.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "- [~] Replies join their thread", "- [ ] Old messages move over"])),
    { step: "implementation", items: 3, built: 2, tested: 0, working: [], ready: [{ item: 3, title: "Old messages move over" }], blocked: [], waiting: [] });
  // Every item built, proven or not: its Review and Deslop.
  assert.deepEqual(workPlanStep(plan(["- [~] One thread per contact", "- [x] Replies join their thread"])), { step: "review" });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"])), { step: "review" });
  // A Passes heading is ordinary text now: its items are the plan's items like any other.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "## Passes", "- [ ] Security pass"])),
    { step: "implementation", items: 2, built: 1, tested: 0, working: [], ready: [{ item: 2, title: "Security pass" }], blocked: [], waiting: [] });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], "completed")), { step: "completed" });
  // A fenced example is not an item, and a plan without items has no step.
  assert.deepEqual(workPlanStep(plan(["```md", "- [ ] literal example", "```", "- [x] One thread per contact"])), { step: "review" });
  assert.equal(workPlanStep(plan(["No checklist yet."])), null);
  assert.equal(workPlanStep(null), null);
});

test("the chat's status line says how far the plan is, or that it needs the person, waits to start or is paused", () => {
  const implementing = workPlanStep(plan(work));
  const working = { status: "working", stage: "implementation" };
  const waiting = (fields) => ({ status: "waiting", stage: "implementation", ...fields });
  assert.equal(workPlanStatusLine(implementing), "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
  assert.equal(workPlanStatusLine(implementing, { request: working }), "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "review" } }), "Plan: Review and Deslop");
  // Every item built and nothing running its review: it waits for the plan's Continue.
  for (const request of [{ status: "complete", stage: "review" }, { status: "complete", stage: "implementation", mode: "junior" }, null]) {
    assert.equal(workPlanStatusLine({ step: "review" }, { request }), "Plan: built, ready for Review and Deslop", JSON.stringify(request));
  }
  // Questions the chat shows, or a request waiting for the answer, need the person, whatever else waits.
  assert.equal(workPlanStatusLine(implementing, { questions: 2 }), "Plan: needs you (2 questions)");
  assert.equal(workPlanStatusLine(implementing, { questions: 1, request: waiting({ stopped: true }) }), "Plan: needs you (1 question)");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: waiting({ stage: "review", awaitingAnswer: true }) }), "Plan: needs you");
  // A waiting request says what waits, and only a stopped one is paused. The action that continues it is the chat's
  // next step's (assistantNextStep.unit.test.js), never named here.
  assert.equal(workPlanStatusLine(implementing, { request: waiting({ stage: "planning" }) }),
    "Waiting: changing the plan. Send a message to go on");
  assert.equal(workPlanStatusLine(implementing, { request: waiting({ stopped: true }) }),
    "Paused: 1 of 3 built, 0 tested · Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "completed" }, { request: waiting({}) }), "Plan: completed");
  assert.equal(workPlanStatusLine(null, { questions: 2 }), "");
});

test("a plan whose next step a planned restart paused says it starts after the restart, not that it is paused", () => {
  const owed = (stage, fields = {}) => ({ status: "waiting", stage, delivery: "pending", followup: { messageId: "followup", owed: true }, ...fields });
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review") }), "Plan: Review and Deslop starts after the restart");
  assert.equal(workPlanStatusLine(workPlanStep(plan(work)), { request: owed("implementation") }),
    "Plan: 1 of 3 built, 0 tested · Replies join their thread, starts after the restart");
  // Stopped, it is the person's: paused.
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review", { stopped: true }) }), "Paused: Review and Deslop. Send a message to go on");
  // The plan's Review and Deslop the person stopped goes on only with the plan's Continue.
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review", { stopped: true, planInvolved: true }) }),
    "Paused: Review and Deslop. Choose Continue to go on");
});

test("a plan the person stopped stays paused through their later messages, while a message's answer runs too, until the plan's Continue", () => {
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "complete", planPaused: { stage: "review" } } }),
    "Paused: Review and Deslop. Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "implementation", planPaused: { stage: "review" } } }),
    "Paused: Review and Deslop. Choose Continue to go on");
  // Paused at an item: the plan's implementation, and the Review and Deslop that follows it, until the plan's Continue.
  const atItem = { status: "complete", stage: null, planPaused: { stage: "implementation" } };
  assert.equal(workPlanStatusLine(workPlanStep(plan(work)), { request: atItem }),
    "Paused: 1 of 3 built, 0 tested · Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: atItem }), "Paused: Review and Deslop. Choose Continue to go on");
  // A plan that is no longer at the step the person stopped is not paused there.
  assert.equal(workPlanStatusLine(workPlanStep(plan(work)), { request: { status: "working", stage: "implementation", planPaused: { stage: "review" } } }),
    "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
});

test("a plan the person hasn't approved has not started: a Stop pauses nothing of it, and the line says it waits for their approval", () => {
  const unstarted = workPlanStep(plan(["- [ ] One thread per contact", "- [ ] Replies join their thread"]));
  const awaiting = { status: "waiting", stage: "implementation", stopped: true, planAwaitsApproval: { revision: "saved-plan" } };
  assert.equal(workPlanPausedStep(awaiting), null, "nothing of the plan is paused");
  assert.equal(workPlanStatusLine(unstarted, { request: awaiting }), "Plan ready: approve it to start One thread per contact");
  assert.equal(workPlanStatusLine(unstarted, { request: { ...awaiting, stopped: false, status: "complete" } }),
    "Plan ready: approve it to start One thread per contact");
  // Auto's planning request that saved it holds it unapproved too; the approval, and a turn that worked it, end that.
  const planning = { mode: "auto", stage: "planning", status: "waiting", delivery: "accepted", workPlan: { status: "active", revision: "saved-plan" } };
  assert.deepEqual([workPlanAwaitsApproval(planning), workPlanAwaitsApproval({ ...planning, mode: "senior" }),
    workPlanAwaitsApproval({ ...planning, status: "complete" }), workPlanAwaitsApproval(awaiting), workPlanAwaitsApproval({ ...awaiting, helper: {} }),
    workPlanAwaitsApproval({ ...awaiting, planAwaitsApproval: undefined })], [true, false, false, true, false, false]);
});

test("a waiting plan's line names what waits and never an action: the chat's next step offers the one that continues it", () => {
  const implementing = workPlanStep(plan(work));
  const waiting = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup" } };
  // Seen on 25 Nov 2026: the plan's implementation paused while the assistant answered a question; the line said
  // "Plan: paused, Continue to resume" above a greyed-out Continue implementation. The line names no action now.
  assert.equal(workPlanStatusLine(implementing, { request: waiting }),
    "Waiting: 1 of 3 built, 0 tested · Replies join their thread. Send a message to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { ...waiting, stage: "review" } }), "Waiting: Review and Deslop. Send a message to go on");
  assert.equal(workPlanStatusLine(implementing, { request: { ...waiting, stopped: true, followup: null } }),
    "Paused: 1 of 3 built, 0 tested · Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine(workPlanStep(plan(["- [ ] One thread per contact"])), { request: { ...waiting, stage: "planning" } }),
    "Waiting: changing the plan. Send a message to go on");
  // Behind its work, the count follows.
  assert.equal(workPlanStatusLine(implementing, { request: waiting, freshness: { behind: true, changed: "2 files changed since" } }),
    "Waiting: 1 of 3 built, 0 tested · Replies join their thread. Send a message to go on · 2 files changed since the plan's last update");
});

test("only the person's Stop pauses a plan: one that waits for Continue otherwise says Waiting, and never says whose turn runs", () => {
  // Seen on 28 Nov 2026 in a Senior chat: "Paused: item 6 of 14, … on the test machine.. Your request is running now.
  // Continue implementation is available when this answer ends" while the assistant's turn was still open, waiting on
  // its background commands, and nobody had stopped the plan. The request waited for Continue (not stopped, its reason
  // in the notice's Details); a message the person sends replaces a waiting request or joins the running turn, so the
  // turn running beside it was never a request of theirs.
  const title = "Referee green; statement sizes and memory measured before and after; browser part timed once on the test machine.";
  const step = { step: "implementation", items: 14, built: 5, tested: 0, working: [], ready: [{ item: 6, title }], blocked: [], waiting: [] };
  const named = "5 of 14 built, 0 tested · Referee green; statement sizes and memory measured before and after; browser part timed once on the test machine";
  const waiting = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup" },
    error: "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it." };
  assert.equal(workPlanStatusLine(step, { request: waiting }), `Waiting: ${named}. Send a message to go on`);
  // The person's Stop pauses it, whatever is still ending, until Continue.
  assert.equal(workPlanStatusLine(step, { request: { ...waiting, stopped: true } }), `Paused: ${named}. Choose Continue to go on`);
  assert.equal(workPlanStatusLine(step, { request: { ...waiting, stopped: true, followup: null } }), `Paused: ${named}. Choose Continue to go on`);
});

test("a title its author ended with a full stop keeps one stop in every line that goes on after it", () => {
  const item = { step: "implementation", items: 3, built: 1, tested: 0, working: [], ready: [{ item: 2, title: "Replies join their thread. " }], blocked: [], waiting: [] };
  const owed = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup", owed: true } };
  assert.equal(workPlanStatusLine(item), "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
  assert.equal(workPlanStatusLine(item, { freshness: { behind: true, changed: "2 files changed since" } }),
    "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread · 2 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(item, { request: owed }), "Plan: 1 of 3 built, 0 tested · Replies join their thread, starts after the restart");
  const stopped = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup" }, stopped: true };
  assert.equal(workPlanStatusLine(item, { request: stopped }), "Paused: 1 of 3 built, 0 tested · Replies join their thread. Choose Continue to go on");
  // A title that ends with its own question or exclamation mark is a sentence already.
  assert.equal(workPlanStatusLine({ ...item, ready: [{ item: 2, title: "Why does sign-in fail?" }] }, { request: { ...owed, followup: { messageId: "followup" } } }),
    "Waiting: 1 of 3 built, 0 tested · Why does sign-in fail? Send a message to go on");
});

test("a plan behind its work never looks current: it says when it was last updated and how many files changed since", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const current = (fields) => ({ status: "active", updatedAt: ago(47), updatedHow: "updated", ...fields });
  // Facts only: when, and how many files changed since.
  assert.deepEqual(workPlanFreshness(current({ changedSince: { files: 12, more: false } }), now),
    { text: "Updated 47 min ago · 12 files changed since", updated: "Updated 47 min ago", changed: "12 files changed since", behind: true });
  assert.equal(workPlanFreshness(current({ changedSince: { files: 1, more: false } }), now).text, "Updated 47 min ago · 1 file changed since");
  assert.equal(workPlanFreshness(current({ changedSince: { files: 1000, more: true } }), now).text, "Updated 47 min ago · 1000+ files changed since");
  // Checked and found nothing to change counts as up to date, from when it was checked.
  assert.deepEqual(workPlanFreshness(current({ updatedAt: ago(0.5), updatedHow: "checked", changedSince: { files: 0, more: false } }), now),
    { text: "Checked just now · no files changed since", updated: "Checked just now", changed: "no files changed since", behind: false });
  // A plan the AI never brought up to date (no mark): only when it was saved, no count.
  assert.equal(workPlanFreshness(current({ updatedAt: ago(180), updatedHow: "saved", changedSince: null }), now).text, "Updated 3 h ago");
  assert.equal(workPlanFreshness(current({ updatedAt: ago(60 * 49) }), now).text, "Updated 2 days ago");
  assert.equal(workPlanFreshness(current({ status: "completed" }), now), null);
  assert.equal(workPlanFreshness(null, now), null);
  // The status line, which the person reads first, adds the facts while files changed since; a current plan's line is unchanged.
  const implementing = { step: "implementation", items: 10, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Store threads" }], blocked: [], waiting: [] };
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 12, more: false } }), now) }),
    "Plan: 0 of 10 built, 0 tested · working on: Store threads · 12 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 0, more: false } }), now) }),
    "Plan: 0 of 10 built, 0 tested · working on: Store threads");
  assert.equal(workPlanStatusLine({ step: "completed" }, { freshness: workPlanFreshness(current({ changedSince: { files: 3 } }), now) }),
    "Plan: completed");
});


test("while the plan's Verification runs, before its Review and Deslop, the line says so", () => {
  for (const status of ["running", "ai"]) {
    assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "implementation", planVerification: { status } } }),
      "Plan: running its Verification", status);
  }
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "review", planVerification: { status: "passed" } } }),
    "Plan: Review and Deslop");
});

// 6 Dec 2026: a plan whose Verification failed read "Plan: Review and Deslop" while its implementation fixed it.
test("while the implementation fixes what the plan's Verification found, the line says so, working, waiting or paused", () => {
  const failed = { planVerification: { status: "failed" } };
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "implementation", ...failed } }),
    "Plan: fixing what its Verification found");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "waiting", stage: "implementation", ...failed } }),
    "Waiting: fixing what its Verification found. Send a message to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "done", stage: "implementation", ...failed } }),
    "Plan: fixing what its Verification found");
});

test("tested counts every built item whose recorded check passed, proven ones included, and never one not built", () => {
  const text = "Status: active\n# Plan\n\n- [x] One\n  Depends on: none\n- [~] Two\n  Depends on: none\n- [ ] Three\n  Depends on: none\n";
  const step = workPlanStep({ status: "active", text }, { passed: [1, 2, 3] });
  assert.deepEqual([step.built, step.tested], [2, 2]);
  assert.equal(workPlanStatusLine(step), "Plan: 2 of 3 built, 2 tested · working on: Three");
});
