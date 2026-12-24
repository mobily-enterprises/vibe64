import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKGROUND_WORK_SHORT, workPlanBackgroundWork, workPlanFreshness, workPlanItems, workPlanStartNote, workPlanStateWord, workPlanStatusLine,
  workPlanStep, workPlanWaiting
} from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import {
  CHECK_FAILED_AFTER_FIX, PLAN_WAITING_WHY, planRunState, planWaiting, planWaitingLine, workPlanState
} from "../../packages/vibe64-terminals/src/shared/planState.js";

const plan = (items, status = "active") => ({
  status,
  text: `# Contact threads\nStatus: ${status}\n\n${items.join("\n")}\n\n## Technical details\nGroup by contact.\n`
});
const work = ["- [x] One thread per contact", "- [ ] Replies join their thread", "- [ ] Old messages move over"];
// A plan's record (schemaVersion 2, without it, as readPlanState gives it): on, in its phase, with any other fields.
const record = (fields = {}) => ({ on: true, phase: "building", at: "2026-12-15T09:00:00.000Z", ...fields });
const working = record();
const checking = (fields = {}) => record({ phase: "checking", ...fields });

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
  assert.equal(workPlanStatusLine({ ...step, planState: working }), "Plan: working · 2 of 2 built, 1 proven");
  assert.equal(workPlanStatusLine(step), "Plan ready: 2 of 2 built, 1 proven");
  // A plan an earlier editor sent to its Review and Deslop with items only built comes back here: its implementing
  // turn hears which items to prove, how, and why the review waits.
  const note = workPlanStartNote(step);
  assert.match(note, /^Every item is built, but the plan's Review and Deslop starts only once every item is proven \(- \[x\]\)\. Prove these now: item 1, “One thread per contact”\./u);
  // The owner's decision, 24 Dec 2026: a Checked line by hand may name the fixer's own red-then-green run.
  assert.match(note, /run vibe64-helper plan check --item N and full-tick it \(- \[x\]\) once its check passes, or write under it " {2}Checked: by hand — <the fixer's red-then-green check ids and counts, or why no automated check can cover it and how it was proven>" and full-tick it\./u);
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

// The plan bar says one of five things once the plan runs (15 Dec 2026: a plan is on until the person pauses it, and no
// longer says "stopped" while the work is done), read from the plan's record (step.planState).
test("the plan bar gives five texts: working, checking, waiting for you, paused and done", () => {
  const implementing = workPlanStep(plan(work));
  const building = { ...implementing, planState: working };
  assert.equal(workPlanStatusLine(building), "Plan: working · 1 of 3 built");
  // Every item built: its Review and Deslop runs, and the bar names it (8 Dec 2026, the owner: "12 of 12 built"
  // should say "Review and Deslop").
  assert.equal(workPlanStatusLine({ step: "review", items: 3, planState: working }), "Plan: working · Review and Deslop");
  // Its Review and Deslop has completed the plan while its turn still runs (7 Dec 2026: "undefined of undefined built").
  assert.equal(workPlanStatusLine({ step: "completed", planState: working }), "Plan: working · Review and Deslop");
  // Its full test suite runs in the background: the one wording for background work, with the part once one runs.
  assert.equal(workPlanStatusLine({ step: "completed", planState: checking() }), "Plan: waiting on background commands · the full test suite");
  const part = { index: 2, count: 4, label: "unit tests" };
  assert.equal(workPlanStatusLine({ step: "completed", planState: checking({ part }) }),
    "Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)");
  // The plan view's chip: one word each, and the part without its label, so it doesn't wrap.
  assert.equal(workPlanStateWord({ ...implementing, planState: working }), "Working");
  assert.equal(workPlanStateWord({ step: "completed", planState: checking() }), "Checking");
  assert.equal(workPlanStateWord({ step: "completed", planState: checking({ part }) }), "Checking · part 2 of 4");
  assert.equal(workPlanStateWord({ step: "completed", planState: checking({ waiting: planWaiting({ kind: "check-failed" }) }) }), "Waiting for you");
  assert.equal(workPlanStateWord({ ...implementing, planState: record({ on: false }) }), "Paused");
  // Without a record the panel shows the plan's own status (Active, Completed): no word here.
  assert.equal(workPlanStateWord(implementing), "");
  assert.equal(BACKGROUND_WORK_SHORT, "Waiting on background commands");
  // The detail the chat's working line names: "" when nothing runs in the background.
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: checking({ part }) }), "the full test suite, part 2 of 4");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: checking() }), "the full test suite");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: working }), "");
  assert.equal(workPlanBackgroundWork(null), "");
  // Paused during its final check, the check still runs to its end (Pause interrupts nothing), so the working line keeps
  // naming it; once it waits for the person, nothing runs.
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: checking({ on: false, part }) }), "the full test suite, part 2 of 4");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: checking({ on: false, waiting: planWaiting({ kind: "check-failed" }) }) }), "");
  assert.equal(workPlanBackgroundWork({ step: "completed", planState: checking({ waiting: planWaiting({ kind: "check-failed" }) }) }), "");
  assert.equal(workPlanStatusLine({ step: "completed" }), "Plan done");
  // Waiting for you: its kind's words, or the wait's own; a failed check's line names no part (the owner, 9 Dec 2026: a
  // short plain headline, no internal labels).
  const waits = (fields, phase = "building") => ({ ...implementing, planState: record({ phase, waiting: planWaiting(fields) }) });
  assert.equal(workPlanStatusLine(waits({ kind: "check-failed", part: "shop's tests (its connected copy, else at the pin)" }, "checking")),
    "Waiting for you: the final check failed");
  assert.equal(workPlanStatusLine(waits({ kind: "check-failed", part: "unit tests", why: CHECK_FAILED_AFTER_FIX }, "checking")),
    "Waiting for you: the final check still fails after one fix");
  for (const [kind, why] of Object.entries(PLAN_WAITING_WHY)) assert.equal(workPlanStatusLine(waits({ kind })), `Waiting for you: ${why}`, kind);
  assert.equal(workPlanStatusLine(waits({ kind: "interrupted", why: "the connection was lost" })), "Waiting for you: the connection was lost");
  // The AI's wait for something outside the chat names it in the AI's words.
  assert.equal(workPlanStatusLine(waits({ kind: "outside", why: "another session's commit" })), "Waiting for: another session's commit");
  // Paused: what is built, and never why it waited, which shows again on Resume.
  assert.equal(workPlanStatusLine({ ...implementing, planState: record({ on: false }) }), "Paused · 1 of 3 built");
  assert.equal(workPlanStatusLine({ ...implementing, planState: record({ on: false, waiting: planWaiting({ kind: "question" }) }) }),
    "Paused · 1 of 3 built");
  // Paused once every item was proven (before its final check passed): no count is left to show.
  assert.equal(workPlanStatusLine({ step: "completed", planState: checking({ on: false }) }), "Paused · every item built");
  // A completed plan never reads Done while its record says it waits, or is paused (a project's case of 14 Dec 2026).
  assert.equal(workPlanStatusLine({ step: "completed", planState: checking({ waiting: planWaiting({ kind: "check-failed" }) }) }),
    "Waiting for you: the final check failed");
  // Behind its work, the count follows; a done plan's line is final.
  assert.equal(workPlanStatusLine(building, { freshness: { behind: true, changed: "2 files changed since" } }),
    "Plan: working · 1 of 3 built · 2 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(null), "");
});

// A waiting plan's line is the plan panel's banner; its record keeps the facts the report and fix turns read.
test("a waiting plan's line says what it waits for, and its record keeps the check's facts, trimmed", () => {
  const failed = "The plan's final check failed in one part: unit tests (npm test) exited 1; its log: vibe64-helper check follow c-1.";
  const waiting = planWaiting({ kind: "check-failed", part: "unit tests", message: ` ${failed} `,
    firstLines: [...Array.from({ length: 25 }, (_, index) => `line ${index}`), 7], checkId: "c-1", owed: "report" });
  assert.deepEqual(Object.keys(waiting), ["kind", "why", "message", "part", "firstLines", "checkId", "log", "owed"]);
  assert.deepEqual([waiting.why, waiting.message, waiting.firstLines.length, waiting.log],
    ["the final check failed", failed, 20, "vibe64-helper check follow c-1"]);
  // What it no longer owes, and a wait with nothing to say, keep no field for it.
  assert.deepEqual(planWaiting({ kind: "question", owed: "nothing" }), { kind: "question", why: "the AI asked you something", message: "" });
  assert.deepEqual(workPlanWaiting({ step: "completed", planState: checking({ waiting }) }), { line: "Waiting for you: the final check failed" });
  assert.deepEqual(workPlanWaiting({ step: "completed", planState: record({ waiting: planWaiting({ kind: "outside", why: "a deploy" }) }) }),
    { line: "Waiting for: a deploy" });
  // Paused hides it; a plan that doesn't wait has none.
  assert.equal(workPlanWaiting({ step: "completed", planState: checking({ on: false, waiting }) }), null);
  assert.equal(workPlanWaiting({ step: "completed", planState: checking() }), null);
  assert.equal(workPlanWaiting(null), null);
  assert.equal(planWaitingLine(null), "Waiting for you: your next message carries it on");
});

test("a plan not running is ready: it waits for Implement plan", () => {
  const unstarted = workPlanStep(plan(["- [ ] One thread per contact", "- [ ] Replies join their thread"]));
  assert.equal(workPlanStatusLine(unstarted), "Plan ready: approve it to start One thread per contact");
  assert.equal(workPlanStatusLine(unstarted, { request: { status: "complete", stopped: true } }), "Plan ready: approve it to start One thread per contact");
  assert.deepEqual(workPlanState(unstarted), { state: "ready" });
});

// A plan's state is its record's alone (10 Dec 2026: no reading of what an earlier editor's request said): a request,
// waiting or stopped, says nothing of it. Done needs a completed plan with no record: paused hides waiting, waiting hides
// the phase (15 Dec 2026).
test("a plan's state is its record's alone: without one it is ready, and a request changes nothing", () => {
  const step = workPlanStep(plan(work));
  const waiting = planWaiting({ kind: "stalled" });
  assert.deepEqual(workPlanState(step), { state: "ready" });
  assert.deepEqual(workPlanState({ ...step, planState: working }), { state: "working" });
  assert.deepEqual(workPlanState({ step: "review", items: 3, planState: checking({ part: { index: 1, count: 2, label: "lint" } }) }),
    { state: "checking", part: { index: 1, count: 2, label: "lint" } });
  assert.deepEqual(workPlanState({ step: "completed", planState: checking({ waiting }) }), { state: "waiting", waiting });
  assert.deepEqual(workPlanState({ step: "completed", planState: checking({ on: false, waiting }) }), { state: "paused" });
  assert.deepEqual(workPlanState({ step: "completed" }), { state: "done" });
  // Server code that has only the record reads the same precedence.
  assert.deepEqual([record({ on: false, waiting }), record({ waiting }), checking(), working, null].map(planRunState),
    ["paused", "waiting", "checking", "working", null]);
  assert.equal(workPlanStatusLine(step, { request: { stage: "implementation", planInvolved: true, status: "complete", stopped: true } }),
    workPlanStatusLine(step));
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
    waiting: [], unproven: [], planState: working };
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 12, more: false } }), now) }),
    "Plan: working · 0 of 10 built · 12 files changed since the plan's last update");
  assert.equal(workPlanStatusLine(implementing, { freshness: workPlanFreshness(current({ changedSince: { files: 0, more: false } }), now) }),
    "Plan: working · 0 of 10 built");
  assert.equal(workPlanStatusLine({ step: "completed" }, { freshness: workPlanFreshness(current({ changedSince: { files: 3 } }), now) }),
    "Plan done");
});


test("tested counts every built item whose recorded check passed, proven ones included, and never one not built", () => {
  const text = "Status: active\n# Plan\n\n- [x] One\n  Depends on: none\n- [~] Two\n  Depends on: none\n- [ ] Three\n  Depends on: none\n";
  const step = workPlanStep({ status: "active", text }, { passed: [1, 2, 3] });
  assert.deepEqual([step.built, step.tested], [2, 2]);
  assert.equal(workPlanStatusLine({ ...step, planState: working }), "Plan: working · 2 of 3 built");
});
