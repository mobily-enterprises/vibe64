import assert from "node:assert/strict";
import test from "node:test";
import {
  workPlanAwaitsApproval, workPlanFreshness, workPlanPausedStep, workPlanStatusLine, workPlanStep
} from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

const plan = (items, passes = [], status = "active") => ({
  status,
  text: `# Contact threads\nStatus: ${status}\n\n${items.join("\n")}\n\n## Technical details\nGroup by contact.\n` +
    (passes.length ? `\n## Passes\n\n${passes.join("\n")}\n` : "")
});
const work = ["- [x] One thread per contact", "- [ ] Replies join their thread", "- [ ] Old messages move over"];
const passes = ["- [x] Review: the plan's changes", "- [ ] Security pass: the plan's changes", "- [ ] Deslop: the plan's changes"];

test("a plan's step is read from the plan: its first item not built, Senior's review, its next pass, or completed", () => {
  assert.deepEqual(workPlanStep(plan(work, passes)), { step: "implementation", item: 2, items: 3, title: "Replies join their thread" });
  // A half-ticked item is built: implementation moves to the next one.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "- [~] Replies join their thread", "- [ ] Old messages move over"])),
    { step: "implementation", item: 3, items: 3, title: "Old messages move over" });
  // Every item built, not all proven: Senior's review; so too a plan whose items are all proven and has no passes.
  assert.deepEqual(workPlanStep(plan(["- [~] One thread per contact", "- [x] Replies join their thread"], passes)), { step: "review" });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"])), { step: "review" });
  // A ticked pass item before its plan is proven does not move the plan on.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], passes)),
    { step: "pass", item: 2, items: 3, title: "Security pass", scope: "the plan's changes" });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], passes, "completed")), { step: "completed" });
  // A fenced example is not an item, and a plan without items has no step.
  assert.deepEqual(workPlanStep(plan(["```md", "- [ ] literal example", "```", "- [x] One thread per contact"])), { step: "review" });
  assert.equal(workPlanStep(plan(["No checklist yet."])), null);
  assert.equal(workPlanStep(null), null);
});

test("the chat's status line says where the plan is, or that it needs the person, waits to start or is paused", () => {
  const implementing = workPlanStep(plan(work, passes));
  const working = { status: "working", stage: "implementation" };
  const waiting = (fields) => ({ status: "waiting", stage: "implementation", ...fields });
  assert.equal(workPlanStatusLine(implementing), "Plan: implementing item 2 of 3, Replies join their thread");
  assert.equal(workPlanStatusLine(implementing, { request: working }), "Plan: implementing item 2 of 3, Replies join their thread");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "working", stage: "review" } }), "Plan: Senior review");
  // Every item built and nothing running its review (a Junior chat's plan, say): it waits for the person to ask Senior.
  for (const request of [{ status: "complete", stage: "review" }, { status: "complete", stage: "implementation", mode: "junior" }, null]) {
    assert.equal(workPlanStatusLine({ step: "review" }, { request }), "Plan: ready for Senior review, ask Senior to start it", JSON.stringify(request));
  }
  assert.equal(workPlanStatusLine(workPlanStep(plan(["- [x] One thread per contact"], passes))), "Plan: pass Security (2 of 3)");
  assert.equal(workPlanStatusLine({ step: "pass", item: 1, items: 1, title: "Visual identity" }), "Plan: pass Visual identity (1 of 1)");
  // Questions the chat shows, or a request waiting for the answer, need the person, whatever else waits.
  assert.equal(workPlanStatusLine(implementing, { questions: 2 }), "Plan: needs you (2 questions)");
  assert.equal(workPlanStatusLine(implementing, { questions: 1, request: waiting({ stopped: true }) }), "Plan: needs you (1 question)");
  assert.equal(workPlanStatusLine({ step: "pass", item: 2, items: 3, title: "Security pass" },
    { request: waiting({ stage: "pass", awaitingAnswer: true }) }), "Plan: needs you");
  // A waiting request says what waits, and only a stopped one is paused. The action that continues it is the chat's
  // next step's (assistantNextStep.unit.test.js), never named here.
  assert.equal(workPlanStatusLine(implementing, { request: waiting({ stage: "planning" }) }),
    "Waiting: changing the plan. Send a message to go on");
  // A stopped item goes on only with Continue: a message is answered as its own turn (assistantPlanStopStays.test.js).
  assert.equal(workPlanStatusLine(implementing, { request: waiting({ stopped: true }) }),
    "Paused: item 2 of 3, Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "completed" }, { request: waiting({}) }), "Plan: completed");
  assert.equal(workPlanStatusLine(null, { questions: 2 }), "");
});

test("a plan whose next step another turn came before says it starts by itself when that answer ends, not that it is paused", () => {
  const owed = (stage, fields = {}) => ({ status: "waiting", stage, delivery: "pending", followup: { messageId: "followup", owed: true }, ...fields });
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review") }), "Plan: Senior review starts when this answer ends");
  assert.equal(workPlanStatusLine(workPlanStep(plan(work, passes)), { request: owed("implementation") }),
    "Plan: item 2 of 3, Replies join their thread, starts when this answer ends");
  assert.equal(workPlanStatusLine(workPlanStep(plan(["- [x] One thread per contact"], passes)), { request: owed("pass") }),
    "Plan: pass Security (2 of 3) starts when this answer ends");
  // Stopped, it is the person's: paused.
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review", { stopped: true }) }), "Paused: Senior review. Send a message to go on");
  // Senior's review of the plan the person stopped goes on only with the plan's Continue.
  assert.equal(workPlanStatusLine({ step: "review" }, { request: owed("review", { stopped: true, planInvolved: true }) }),
    "Paused: Senior review. Choose Continue to go on");
});

test("a plan the person stopped stays paused through their later messages, while a message's answer runs too, until the plan's Continue", () => {
  // The owner's chat of 1 Dec 2026: Stop at "Plan: pass Security (2 of 5)", then "Update to the latest jskit"; the line
  // went back to "Plan: pass Security (2 of 5)" while the message's answer ran.
  const step = workPlanStep(plan(["- [x] One thread per contact"], passes));
  const planPaused = { stage: "pass", title: "Security pass", item: "Security pass: the plan's changes" };
  assert.equal(workPlanStatusLine(step, { request: { status: "working", stage: "implementation", planPaused } }),
    "Paused: Security pass (the plan's changes). Choose Continue to go on");
  assert.equal(workPlanStatusLine(step, { request: { status: "complete", stage: null, planPaused } }),
    "Paused: Security pass (the plan's changes). Choose Continue to go on");
  // Paused at the passes, a Review they reach is that pass; paused at Senior's review, its review.
  const reviewStep = workPlanStep(plan(["- [x] One thread per contact"], ["- [ ] Review: the plan's changes", ...passes.slice(1)]));
  assert.equal(workPlanStatusLine(reviewStep, { request: { status: "complete", planPaused } }), "Paused: Review (the plan's changes). Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: { status: "complete", planPaused: { stage: "review" } } }),
    "Paused: Senior review. Choose Continue to go on");
  // Paused at an item: the plan's implementation, and Senior's review that follows it, until the plan's Continue.
  const atItem = { status: "complete", stage: null, planPaused: { stage: "implementation" } };
  assert.equal(workPlanStatusLine(workPlanStep(plan(work, passes)), { request: atItem }),
    "Paused: item 2 of 3, Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine({ step: "review" }, { request: atItem }), "Paused: Senior review. Choose Continue to go on");
  assert.equal(workPlanStatusLine(step, { request: atItem }), "Plan: pass Security (2 of 3)");
  // A plan that is no longer at the step the person stopped is not paused there.
  assert.equal(workPlanStatusLine(workPlanStep(plan(work, passes)), { request: { status: "working", stage: "implementation", planPaused } }),
    "Plan: implementing item 2 of 3, Replies join their thread");
});

test("a plan the person hasn't approved has not started: a Stop pauses nothing of it, and the line says it waits for their approval", () => {
  const unstarted = workPlanStep(plan(["- [ ] One thread per contact", "- [ ] Replies join their thread"], passes));
  const awaiting = { status: "waiting", stage: "implementation", stopped: true, planAwaitsApproval: { revision: "saved-plan" } };
  assert.equal(workPlanPausedStep(awaiting), null, "nothing of the plan is paused");
  assert.equal(workPlanStatusLine(unstarted, { request: awaiting }), "Plan ready: approve it to start item 1 of 2, One thread per contact");
  assert.equal(workPlanStatusLine(unstarted, { request: { ...awaiting, stopped: false, status: "complete" } }),
    "Plan ready: approve it to start item 1 of 2, One thread per contact");
  // Auto's planning request that saved it holds it unapproved too; the approval, and a turn that worked it, end that.
  const planning = { mode: "auto", stage: "planning", status: "waiting", delivery: "accepted", workPlan: { status: "active", revision: "saved-plan" } };
  assert.deepEqual([workPlanAwaitsApproval(planning), workPlanAwaitsApproval({ ...planning, mode: "senior" }),
    workPlanAwaitsApproval({ ...planning, status: "complete" }), workPlanAwaitsApproval(awaiting), workPlanAwaitsApproval({ ...awaiting, helper: {} }),
    workPlanAwaitsApproval({ ...awaiting, planAwaitsApproval: undefined })], [true, false, false, true, false, false]);
});

test("a waiting plan's line names what waits and never an action: the chat's next step offers the one that continues it", () => {
  const implementing = workPlanStep(plan(work, passes));
  const waiting = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup" } };
  // Seen on 25 Nov 2026: the plan's implementation paused while the assistant answered a question; the line said
  // "Plan: paused, Continue to resume" above a greyed-out Continue implementation. The line names no action now.
  assert.equal(workPlanStatusLine(implementing, { request: waiting }),
    "Waiting: item 2 of 3, Replies join their thread. Send a message to go on");
  assert.equal(workPlanStatusLine({ step: "pass", item: 2, items: 3, title: "Security pass", scope: "the plan's changes" },
    { request: { ...waiting, stage: "pass" } }), "Waiting: Security pass (the plan's changes). Send a message to go on");
  assert.equal(workPlanStatusLine(implementing, { request: { ...waiting, stopped: true, followup: null } }),
    "Paused: item 2 of 3, Replies join their thread. Choose Continue to go on");
  assert.equal(workPlanStatusLine(workPlanStep(plan(["- [ ] One thread per contact"])), { request: { ...waiting, stage: "planning" } }),
    "Waiting: changing the plan. Send a message to go on");
  // Behind its work, the count follows.
  assert.equal(workPlanStatusLine(implementing, { request: waiting, freshness: { behind: true, changed: "2 files changed since" } }),
    "Waiting: item 2 of 3, Replies join their thread. Send a message to go on · 2 files changed since the plan's last update");
});

test("only the person's Stop pauses a plan: one that waits for Continue otherwise says Waiting, and never says whose turn runs", () => {
  // Seen on 28 Nov 2026 in a Senior chat: "Paused: item 6 of 14, … on the test machine.. Your request is running now.
  // Continue implementation is available when this answer ends" while the assistant's turn was still open, waiting on
  // its background commands, and nobody had stopped the plan. The request waited for Continue (not stopped, its reason
  // in the notice's Details); a message the person sends replaces a waiting request or joins the running turn, so the
  // turn running beside it was never a request of theirs.
  const title = "Referee green; statement sizes and memory measured before and after; browser part timed once on the test machine.";
  const step = { step: "implementation", item: 6, items: 14, title };
  const named = "item 6 of 14, Referee green; statement sizes and memory measured before and after; browser part timed once on the test machine";
  const waiting = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup" },
    error: "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it." };
  assert.equal(workPlanStatusLine(step, { request: waiting }), `Waiting: ${named}. Send a message to go on`);
  // The person's Stop pauses it, whatever is still ending, until Continue.
  assert.equal(workPlanStatusLine(step, { request: { ...waiting, stopped: true } }), `Paused: ${named}. Choose Continue to go on`);
  assert.equal(workPlanStatusLine(step, { request: { ...waiting, stopped: true, followup: null } }), `Paused: ${named}. Choose Continue to go on`);
});

test("a title its author ended with a full stop keeps one stop in every line that goes on after it", () => {
  const item = { step: "implementation", item: 2, items: 3, title: "Replies join their thread. " };
  const owed = { status: "waiting", stage: "implementation", delivery: "pending", followup: { messageId: "followup", owed: true } };
  assert.equal(workPlanStatusLine(item), "Plan: implementing item 2 of 3, Replies join their thread");
  assert.equal(workPlanStatusLine(item, { freshness: { behind: true, changed: "2 files changed since" } }),
    "Plan: implementing item 2 of 3, Replies join their thread · 2 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(item, { request: owed }), "Plan: item 2 of 3, Replies join their thread, starts when this answer ends");
  const stopped = { status: "waiting", stage: "pass", delivery: "pending", followup: { messageId: "followup" }, stopped: true };
  const pass = { step: "pass", item: 2, items: 3, title: "Security pass.", scope: "the billing screens." };
  assert.equal(workPlanStatusLine(pass), "Plan: pass Security (2 of 3)");
  assert.equal(workPlanStatusLine(pass, { request: { ...owed, stage: "pass" } }), "Plan: pass Security (2 of 3) starts when this answer ends");
  // A pass the person stopped goes on only with the plan's Continue: a message is answered as its own turn.
  assert.equal(workPlanStatusLine(pass, { request: stopped }), "Paused: Security pass (the billing screens). Choose Continue to go on");
  assert.equal(workPlanStatusLine({ ...pass, title: "Deslop.", scope: "" }, { request: stopped }), "Paused: Deslop. Choose Continue to go on");
  // A title that ends with its own question or exclamation mark is a sentence already.
  assert.equal(workPlanStatusLine({ ...item, title: "Why does sign-in fail?" }, { request: { ...owed, followup: { messageId: "followup" } } }),
    "Waiting: item 2 of 3, Why does sign-in fail? Send a message to go on");
});

test("a waiting plan names what waits: the pass and its scope, while a turn runs too", () => {
  // Seen on 26 Nov 2026: "Plan: paused" while the person's request ran, with nothing saying it was the UI pass over
  // the whole app that waited.
  const ui = workPlanStep(plan(["- [x] One thread per contact"], ["- [ ] UI pass: whole app", "- [ ] Deslop: whole app"]));
  assert.deepEqual(ui, { step: "pass", item: 1, items: 2, title: "UI pass", scope: "whole app" });
  const waiting = { status: "waiting", stage: "pass", delivery: "pending", followup: { messageId: "followup" } };
  assert.equal(workPlanStatusLine(ui, { request: waiting }), "Waiting: UI pass (whole app). Send a message to go on");
  // A section pass names its section; a pass item with no scope, its title alone.
  const section = workPlanStep(plan(["- [x] One thread per contact"], ["- [ ] Security pass: this section of the app: Billing"]));
  assert.equal(workPlanStatusLine(section, { request: waiting }), "Waiting: Security pass (this section of the app: Billing). Send a message to go on");
  assert.equal(workPlanStatusLine({ step: "pass", item: 1, items: 1, title: "Visual identity", scope: "" }, { request: waiting }),
    "Waiting: Visual identity. Send a message to go on");
  // A plan that is not waiting keeps its own line.
  assert.equal(workPlanStatusLine(ui, { request: { status: "working", stage: "pass" } }), "Plan: pass UI (1 of 2)");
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
  const implementing = { step: "implementation", item: 1, items: 10, title: "Store threads" };
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 12, more: false } }), now) }),
    "Plan: implementing item 1 of 10, Store threads · 12 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 0, more: false } }), now) }),
    "Plan: implementing item 1 of 10, Store threads");
  assert.equal(workPlanStatusLine({ step: "completed" }, { freshness: workPlanFreshness(current({ changedSince: { files: 3 } }), now) }),
    "Plan: completed");
});

test("Senior's review step holds the plan's Review while it is the plan's next pass: the line names them as one step", () => {
  const review = ["- [ ] Review: the plan's changes", "- [ ] Security pass: the plan's changes"];
  const reviewing = { step: "review", pass: { title: "Review", scope: "the plan's changes", item: 1, items: 2 } };
  // Built, then proven: the review step lasts until its Review item is ticked too.
  assert.deepEqual(workPlanStep(plan(["- [~] One thread per contact"], review)), reviewing);
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], review)), reviewing);
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], review.map((line) => line.replace("- [ ] Review", "- [x] Review")))),
    { step: "pass", item: 2, items: 2, title: "Security pass", scope: "the plan's changes" });
  // A plan whose Review is not its next pass, or that has none, is reviewed alone.
  assert.deepEqual(workPlanStep(plan(["- [~] One thread per contact"], [review[1], review[0]])), { step: "review" });
  assert.deepEqual(workPlanStep(plan(["- [~] One thread per contact"], [review[1]])), { step: "review" });
  const working = { status: "working", stage: "review" };
  assert.equal(workPlanStatusLine(reviewing, { request: working }), "Plan: Senior review and Review pass");
  assert.equal(workPlanStatusLine(reviewing, { request: null }), "Plan: ready for Senior review and Review pass, ask Senior to start it");
  assert.equal(workPlanStatusLine(reviewing, { request: { status: "waiting", stage: "review", followup: { owed: true } } }),
    "Plan: Senior review and Review pass starts when this answer ends");
  assert.equal(workPlanStatusLine(reviewing, { request: { status: "waiting", stage: "review", stopped: true } }),
    "Paused: Senior review and Review pass. Send a message to go on");
  // A Review a request already runs as its own pass, decided before Senior's review ran it, is named as that pass.
  assert.equal(workPlanStatusLine(reviewing, { request: { status: "working", stage: "pass" } }), "Plan: pass Review (1 of 2)");
});
