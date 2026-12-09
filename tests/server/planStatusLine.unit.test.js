import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKGROUND_WORK_SHORT, workPlanBackgroundWork, workPlanFreshness, workPlanItems, workPlanStartNote, workPlanStateWord, workPlanStatusLine,
  workPlanStep, workPlanStopped
} from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { PLAN_STOP_AFTER_FIX, planStopRecord, planStopWhy, workPlanState } from "../../packages/vibe64-terminals/src/shared/planState.js";

const plan = (items, status = "active") => ({
  status,
  text: `# Contact threads\nStatus: ${status}\n\n${items.join("\n")}\n\n## Technical details\nGroup by contact.\n`
});
const work = ["- [x] One thread per contact", "- [ ] Replies join their thread", "- [ ] Old messages move over"];
const fields = (stopped) => ({ reason: stopped?.reason, stoppedIn: stopped?.stoppedIn });

test("a plan's step is read from the plan: its items not built or not proven, its Review and Deslop once every item is proven, or completed", () => {
  // A plan written without Depends on lines keeps its order: each item depends on every earlier one.
  assert.deepEqual(workPlanStep(plan(work)), { step: "implementation", items: 3, built: 1, tested: 0, working: [],
    ready: [{ item: 2, title: "Replies join their thread" }], blocked: [], waiting: [{ item: 3, title: "Old messages move over" }], unproven: [] });
  // A half-ticked item is built: implementation moves to the next one, and the built item waits for its proof.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "- [~] Replies join their thread", "- [ ] Old messages move over"])),
    { step: "implementation", items: 3, built: 2, tested: 0, working: [], ready: [{ item: 3, title: "Old messages move over" }], blocked: [], waiting: [],
      unproven: [{ item: 2, title: "Replies join their thread" }] });
  // Every item proven: its Review and Deslop.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "- [x] Replies join their thread"])), { step: "review", items: 2 });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"])), { step: "review", items: 1 });
  // A Passes heading is ordinary text now: its items are the plan's items like any other.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "## Passes", "- [ ] Security pass"])),
    { step: "implementation", items: 2, built: 1, tested: 0, working: [], ready: [{ item: 2, title: "Security pass" }], blocked: [], waiting: [], unproven: [] });
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact"], "completed")), { step: "completed" });
  // A fenced example is not an item, and a plan without items has no step.
  assert.deepEqual(workPlanStep(plan(["```md", "- [ ] literal example", "```", "- [x] One thread per contact"])), { step: "review", items: 1 });
  assert.equal(workPlanStep(plan(["No checklist yet."])), null);
  assert.equal(workPlanStep(null), null);
});

// The owner, 9 Dec 2026: only proven, or not provable / otherwise proved, things go to Review and Deslop. A session's plan
// went to its Review and Deslop with four items built and no recorded passing check.
test("only proven items go to Review and Deslop: every item built with one not proven stays in Implementation, and its turn hears which to prove and why", () => {
  const step = workPlanStep(plan(["- [~] One thread per contact", "- [x] Replies join their thread"]));
  assert.deepEqual(step, { step: "implementation", items: 2, built: 2, tested: 0, working: [], ready: [], blocked: [], waiting: [],
    unproven: [{ item: 1, title: "One thread per contact" }] });
  // The bar says why it still builds: every item built, not every item proven.
  assert.equal(workPlanStatusLine({ ...step, planState: { state: "building" } }), "Plan: building · 2 of 2 built, 1 proven");
  assert.equal(workPlanStatusLine(step), "Plan ready: 2 of 2 built, 1 proven");
  // A plan an earlier editor sent to its Review and Deslop with items only built comes back here: its implementing
  // turn hears which items to prove, how, and why the review waits.
  const note = workPlanStartNote(step);
  assert.match(note, /^Every item is built, but the plan's Review and Deslop starts only once every item is proven \(- \[x\]\)\. Prove these now: item 1, “One thread per contact”\./u);
  assert.match(note, /run vibe64-helper plan check --item N and full-tick it \(- \[x\]\) once its check passes; where no automated check can cover it, write under it " {2}Checked: by hand — <why no automated check can cover it, and how it was proven>" and full-tick it\./u);
  // Review starts once every item is proven, by a recorded check or by hand alike.
  assert.deepEqual(workPlanStep(plan(["- [x] One thread per contact", "  Checked: by hand — a real phone only: tapped through it on one",
    "- [x] Replies join their thread"])), { step: "review", items: 2 });
  assert.equal(workPlanStartNote({ step: "review", items: 2 }), "");
});

test("a Checked line by hand says how an item no automated check covers was proven; a recorded pass stays the green Proven", () => {
  const text = "# Plan\n\n- [x] Phone layout\n  Depends on: none\n  Checked: by hand — a real phone only: tapped through every screen on one\n" +
    "- [x] Saves the draft\n  Depends on: none\n  Tests: `tests/server/draft.test.js`\n- [x] Old style\n  Depends on: none\n  Checked: npm test, 3 pass\n";
  const { items } = workPlanItems(text, { passed: [2] });
  assert.deepEqual(items.map((entry) => [entry.status, entry.byHand]),
    [["byHand", "a real phone only: tapped through every screen on one"], ["proven", ""], ["proven", ""]]);
});

// The owner's simple model (7 Dec 2026): the plan bar says one of four things once the plan runs, read from the
// plan's state record (step.planState) or, for an earlier editor's request, from what that request says.
test("the plan bar gives four texts: building, waiting on background commands, done and stopped", () => {
  const implementing = workPlanStep(plan(work));
  const building = { ...implementing, planState: { state: "building" } };
  assert.equal(workPlanStatusLine(building), "Plan: building · 1 of 3 built");
  // Every item built: its Review and Deslop runs, and the bar names it (8 Dec 2026, the owner: "12 of 12 built"
  // should say "Review and Deslop").
  assert.equal(workPlanStatusLine({ step: "review", items: 3, planState: { state: "building" } }), "Plan: building · Review and Deslop");
  // Its Review and Deslop has completed the plan while its turn still runs (7 Dec 2026: "undefined of undefined built").
  assert.equal(workPlanStatusLine({ step: "completed", planState: { state: "building" } }), "Plan: building · Review and Deslop");
  // Its full test suite runs in the background: the one wording for background work, with the part once one runs.
  assert.equal(workPlanStatusLine({ step: "completed", planState: { state: "checking" } }), "Plan: waiting on background commands · the full test suite");
  assert.equal(workPlanStatusLine({ step: "completed", planState: { state: "checking", part: { index: 2, count: 4, label: "unit tests" } } }),
    "Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)");
  // The plan view's chip: the short wording and the part, without its label, so it doesn't wrap.
  assert.equal(workPlanStateWord({ step: "completed", planState: { state: "checking" } }), "Waiting on background commands");
  assert.equal(workPlanStateWord({ step: "completed", planState: { state: "checking", part: { index: 2, count: 4, label: "unit tests" } } }),
    "Waiting on background commands · part 2 of 4");
  assert.equal(BACKGROUND_WORK_SHORT, "Waiting on background commands");
  // The detail the chat's working line names: "" when nothing runs in the background.
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: { state: "checking", part: { index: 2, count: 4, label: "unit tests" } } }),
    "the full test suite, part 2 of 4");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: { state: "checking" } }), "the full test suite");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: { state: "building" } }), "");
  assert.equal(workPlanBackgroundWork(null), "");
  assert.equal(workPlanStatusLine({ step: "completed" }), "Plan done");
  const stopped = (fields) => ({ ...implementing, planState: { state: "stopped", stopped: planStopRecord({ message: "", ...fields }) } });
  // A failed check's line names no part (the owner, 9 Dec 2026: a short plain headline, no internal labels).
  assert.equal(workPlanStatusLine(stopped({ reason: "check-failed", part: "mercbot's tests (its connected copy, else at the pin)", stoppedIn: "checking" })),
    "Plan stopped: the final check failed");
  assert.equal(workPlanStatusLine(stopped({ reason: "check-failed", part: "unit tests", summary: PLAN_STOP_AFTER_FIX, stoppedIn: "checking" })),
    "Plan stopped: tests still failing after one fix");
  assert.equal(workPlanStatusLine(stopped({ reason: "check-not-run" })), "Plan stopped: the final check couldn't run");
  assert.equal(workPlanStatusLine(stopped({ reason: "message" })), "Plan stopped: you sent a message");
  assert.equal(workPlanStatusLine(stopped({ reason: "stop" })), "Plan stopped: you pressed Stop");
  // Item 33: a question's plan waits for the answer, which carries it on.
  assert.equal(workPlanStatusLine(stopped({ reason: "question" })), "Plan waiting: the AI asked you something");
  assert.equal(workPlanStatusLine(stopped({ reason: "ended" })), "Plan stopped: the AI ended its turn without finishing");
  assert.equal(workPlanStatusLine(stopped({ reason: "stalled" })), "Plan stopped: 2 turns without progress");
  assert.equal(workPlanStatusLine(stopped({ reason: "interrupted", summary: "the connection was lost" })), "Plan stopped: the connection was lost");
  // Behind its work, the count follows; a done plan's line is final.
  assert.equal(workPlanStatusLine(building, { freshness: { behind: true, changed: "2 files changed since" } }),
    "Plan: building · 1 of 3 built · 2 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(null), "");
});

// 9 Dec 2026: a plan stopped at a quick check a test machine refused read only "the final check couldn't run". Why it
// stopped is the stop's own message, for every stop but a final check's (the owner, 9 Dec 2026: its explanation is the
// AI's, written in its report turn's reply, not under the headline), a question and a message, whose cards say what waits.
test("a stopped plan's why is its stop's message, except a final check's, a question's and a message's", () => {
  const stopped = (fields) => ({ step: "completed", planState: { state: "stopped", stopped: planStopRecord(fields) } });
  const refused = "The plan's final check couldn't run (jskit check): the test machine refused the check.";
  assert.deepEqual(workPlanStopped(stopped({ reason: "check-not-run", stoppedIn: "checking", message: refused })),
    { line: "Plan stopped: the final check couldn't run", why: "" });
  for (const reason of ["stalled", "ended", "interrupted", "stop"]) {
    assert.equal(workPlanStopped(stopped({ reason, message: `Why: ${reason}.` })).why, `Why: ${reason}.`, reason);
  }
  const failed = "The plan's final check failed in one part: unit tests (npm test) exited 1; its log: vibe64-helper check follow c-1.";
  for (const reason of ["check-failed", "question", "message"]) {
    assert.equal(workPlanStopped(stopped({ reason, part: "unit tests", message: failed })).why, "", reason);
  }
  assert.equal(workPlanStopped(stopped({ reason: "check-failed", part: "unit tests", message: failed })).line, "Plan stopped: the final check failed");
  assert.equal(planStopWhy(null), "");
  assert.equal(workPlanStopped({ step: "completed", planState: { state: "checking" } }), null);
  assert.equal(workPlanStopped(null), null);
});

test("a plan not running is ready: it waits for Implement plan", () => {
  const unstarted = workPlanStep(plan(["- [ ] One thread per contact", "- [ ] Replies join their thread"]));
  assert.equal(workPlanStatusLine(unstarted), "Plan ready: approve it to start One thread per contact");
  assert.equal(workPlanStatusLine(unstarted, { request: { status: "complete", stopped: true } }), "Plan ready: approve it to start One thread per contact");
  assert.deepEqual(workPlanState(unstarted, null), { state: "ready" });
});

test("an earlier editor's request loads as the new states", () => {
  const step = workPlanStep(plan(work));
  const request = (fields) => ({ stage: "implementation", planInvolved: true, ...fields });
  assert.equal(workPlanState(step, request({ status: "working" })).state, "building");
  for (const status of ["running", "pending", "ai"]) {
    assert.equal(workPlanState({ step: "review", items: 3 }, request({ status: "working", planVerification: { status } })).state, "checking", status);
  }
  // Waiting at a step of the plan: stopped, with the reason it waited for.
  assert.deepEqual(fields(workPlanState(step, request({ status: "waiting", stopped: true })).stopped), { reason: "stop", stoppedIn: "building" });
  assert.deepEqual(fields(workPlanState(step, request({ status: "waiting", awaitingAnswer: true })).stopped), { reason: "question", stoppedIn: "building" });
  assert.deepEqual(fields(workPlanState(step, request({ status: "waiting", error: "Eight automatic workflow steps completed." })).stopped),
    { reason: "ended", stoppedIn: "building" });
  assert.deepEqual(fields(workPlanState(step, { status: "complete", planPaused: { stage: "review" } }).stopped), { reason: "stop", stoppedIn: "building" });
  // A record, when there is one, is what counts.
  assert.equal(workPlanState({ ...step, planState: { state: "building" } }, request({ status: "waiting", stopped: true })).state, "building");
  assert.equal(workPlanStatusLine(step, { request: request({ status: "waiting", stopped: true }) }), "Plan stopped: you pressed Stop");
});

test("a title its author ended with a full stop keeps one stop where words follow it", () => {
  const item = { step: "implementation", items: 3, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Replies join their thread. " }], blocked: [], waiting: [],
    unproven: [] };
  assert.equal(workPlanStatusLine(item), "Plan ready: approve it to start Replies join their thread");
  assert.equal(workPlanStatusLine(item, { freshness: { behind: true, changed: "2 files changed since" } }),
    "Plan ready: approve it to start Replies join their thread · 2 files changed since the plan's last update");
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
  const implementing = { step: "implementation", items: 10, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Store threads" }], blocked: [],
    waiting: [], unproven: [], planState: { state: "building" } };
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 12, more: false } }), now) }),
    "Plan: building · 0 of 10 built · 12 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 0, more: false } }), now) }),
    "Plan: building · 0 of 10 built");
  assert.equal(workPlanStatusLine({ step: "completed" }, { freshness: workPlanFreshness(current({ changedSince: { files: 3 } }), now) }),
    "Plan done");
});


test("tested counts every built item whose recorded check passed, proven ones included, and never one not built", () => {
  const text = "Status: active\n# Plan\n\n- [x] One\n  Depends on: none\n- [~] Two\n  Depends on: none\n- [ ] Three\n  Depends on: none\n";
  const step = workPlanStep({ status: "active", text }, { passed: [1, 2, 3] });
  assert.deepEqual([step.built, step.tested], [2, 2]);
  assert.equal(workPlanStatusLine({ ...step, planState: { state: "building" } }), "Plan: building · 2 of 3 built");
});
