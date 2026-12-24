import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The pass-run page's view (passRunPage/view.js, which the page loads beside index.html): what it shows from Genesis's run
// status, in the design one project's Master pass page showed (21 Dec 2026, version 66): what happens now first, with the
// step running now in words, its pass marked in the list and that pass's own steps, each pass with its own
// checklist and its catch-up runs inside it, what needs the person, the newest changes only, and, from Vibe64's first
// page, passes undoing each other and the whole-suite question. It runs here as the page runs it, in a sandbox.
const SOURCE = readFileSync(new URL("../../packages/vibe64-terminals/src/server/passRunPage/view.js", import.meta.url), "utf8");
const passRunView = (() => {
  const sandbox = {};
  vm.runInNewContext(SOURCE, sandbox);
  // The sandbox's objects are another realm's: copied out, they compare as this one's.
  return (...input) => JSON.parse(JSON.stringify(sandbox.passRunView(...input)));
})();

// A checklist item as Genesis gives it (genesis 1.10.57): its text, its mark (to-do, built or done) and whether it is done.
const item = (text, done, mark = done ? "done" : "to-do") => ({ text, mark, done });
const pass = (id, title, state, runs = [], fields = {}) => ({ id, title, state, runs, questions: [], ...fields });
const full = (fields = {}) => ({ kind: "full", from: { short: "aaa1111" }, to: { short: "bbb2222" }, itemsDone: 2, itemsTotal: 3, fixes: 4,
  startedAt: "2026-12-20T01:00:00Z", endedAt: "2026-12-20T02:00:00Z", ...fields });
const catchUp = (round, fields = {}) => ({ kind: "catch-up", round, from: { short: "bbb2222" }, to: null, itemsDone: 1, itemsTotal: 0, fixes: 0,
  startedAt: "2026-12-20T03:00:00Z", ...fields });

// A Master pass re-checking what the Test pass changed: Review's catch-up runs, Test is done, Security is next. Genesis
// gives each pass its checklist (`checklist.items`); the run says what needs the person.
const RECHECKING = {
  schema: "genesis.pass-run.v1",
  run: "master-pass",
  request: "Master pass the whole app.",
  state: "running",
  startedAt: "2026-12-20T00:00:00Z",
  startCommit: { short: "abc1234" },
  step: { pass: "review", kind: "catch-up", round: 1 },
  passes: [
    pass("review", "Review", "catching-up", [full(), catchUp(1)],
      { checklist: { items: [item("Part 1: config", true), item("Part 2: server", false)] } }),
    pass("test-pass", "Test pass", "settled", [full({ itemsDone: 3, itemsTotal: 3 })],
      { checklist: { items: [item("Part 1", true), item("Part 2", true), item("Part 3", true)] } }),
    pass("security-pass", "Security pass", "to-do")
  ],
  catchUps: [{ after: "test-pass", round: 1, passes: ["review"], changed: true, startedAt: "2026-12-20T03:00:00Z" }],
  bounces: [{ passes: ["review", "test-pass"], files: [{ path: "src/a.js" }], question: "Keep the guard?", at: "2026-12-20T03:30:00Z" }],
  changes: Array.from({ length: 20 }, (_, index) => ({ commit: { short: `c${index}` }, subject: `Change ${index}`, pass: "review" })),
  needsYou: ["Before the next Production deploy: 7 checks."],
  wholeSuite: { asked: true },
  generatedAt: "2026-12-20T03:40:00Z"
};

test("it leads with what happens now: a catch-up round, its runs with their checklists, and the Master pass's progress", () => {
  const view = passRunView(RECHECKING);
  assert.equal(view.title, "Master pass");
  assert.deepEqual([view.now.eyebrow, view.now.headline], ["Now · catch-up round 1", "Re-checking what Test pass changed"]);
  assert.match(view.now.why, /before Security pass\.$/u);
  assert.deepEqual(view.now.progress, { done: 0, total: 1, status: "running", label: "0 of 1 catch-ups finished in this round", right: "Next: Security pass" });
  assert.deepEqual(view.now.rows.map((row) => [row.title, row.pill.label, row.progress.label]), [["Review catch-up", "running", "1 of 2 checks"]]);
  assert.deepEqual(view.now.rows[0].items, [item("Part 1: config", true), item("Part 2: server", false)]);
  assert.deepEqual(view.now.stepper.map((entry) => [entry.label, entry.mark, entry.state]),
    [["Review", "1", "recheck"], ["Test pass", "✓", "done"], ["Security pass", "3", ""]]);
  assert.deepEqual(view.now.overall, { done: 1, total: 3, label: "1 of 3 passes done", right: "33%" });
});

test("each pass shows its own checklist, ticked or not, with its catch-up runs folded inside it", () => {
  const [review, testPass, security] = passRunView(RECHECKING).passes;
  assert.deepEqual([review.title, review.pill], ["1. Review", { status: "running", label: "re-checking" }]);
  assert.equal(review.checklist.summary, "Checklist: 1 of 2");
  assert.deepEqual(review.checklist.items, [item("Part 1: config", true), item("Part 2: server", false)]);
  assert.deepEqual(review.catchUps, [{ done: false, text: "Round 1: bbb2222 → — · 1 items · 0 fixes · running" }]);
  assert.match(review.meta, /^1 of 2 checklist items · 4 fixes · finished /u);
  assert.deepEqual([testPass.pill.label, testPass.checklist.summary, testPass.catchUps], ["done", "Checklist: 3 of 3", []]);
  assert.deepEqual([security.meta, security.checklist, security.pill.label], ["Not started", null, "to do"]);
});

test("needs you, the newest changes with a count of the rest, passes undoing each other and the whole-suite question", () => {
  const view = passRunView(RECHECKING);
  assert.deepEqual(view.needs, ["Before the next Production deploy: 7 checks.", "The whole test suite waits for your OK."]);
  assert.deepEqual(view.tiles.at(-1), { status: "attention", value: "2", label: "Need you" });
  assert.equal(view.changes.summary, "newest 15 of 20");
  assert.deepEqual(view.changes.rows[0], ["c19", "Review", "Change 19"]);
  assert.equal(view.changes.rows.length, 15);
  assert.deepEqual(view.bounces, [["review ↔ test-pass", "src/a.js", "Keep the guard?", "2026-12-20T03:30:00Z"]]);
  assert.equal(view.wholeSuite, "Asked, waiting for your OK.");
});

test("a pass running its own checklist, a single pass's page, a finished run, and the run's map of checklists", () => {
  const running = passRunView({ ...RECHECKING, step: { pass: "security-pass", kind: "full" }, catchUps: [],
    passes: [...RECHECKING.passes.slice(0, 2), pass("security-pass", "Security pass", "running", [full({ endedAt: null, itemsDone: 0, itemsTotal: 0 })])],
    checklists: { "security-pass": { items: [item("Every way in", false)] } } });
  assert.deepEqual([running.now.eyebrow, running.now.headline, running.now.progress.label], ["Now · pass 3 of 3", "Security pass", "0 of 1 checklist items"]);
  assert.deepEqual(running.now.items, [item("Every way in", false)]);
  const single = passRunView({ ...RECHECKING, run: "review", step: { pass: "review", kind: "full" }, passes: [RECHECKING.passes[0]] });
  assert.deepEqual([single.title, single.now.eyebrow, single.now.stepper, single.now.overall], ["Pass: review", "Now", [], null]);
  const done = passRunView({ ...RECHECKING, state: "finished", step: null });
  assert.deepEqual([done.now.eyebrow, done.now.headline], ["Finished", "Every pass is done"]);
  // A question Genesis left open needs the person too, and leads when nothing runs.
  const asked = passRunView({ ...RECHECKING, step: null, needsYou: [], wholeSuite: null,
    passes: [pass("review", "Review", "questions", [full()], { questions: [{ text: "Which owner keeps the cache?" }] })] });
  assert.deepEqual([asked.now.eyebrow, asked.needs], ["Needs you", ["Review: Which owner keeps the cache?"]]);
});

test("missing or empty data never fails: no run yet, or a run with none of its lists", () => {
  assert.deepEqual(passRunView({ run: "master-pass", state: "none", generatedAt: "2026-12-20T03:40:00Z" }),
    { empty: true, title: "Master pass", subtitle: "Updated 2026-12-20T03:40:00Z" });
  assert.equal(passRunView(null).empty, true);
  const bare = passRunView({ run: "master-pass", state: "running" });
  assert.deepEqual([bare.passes, bare.needs, bare.bounces, bare.changes.rows, bare.wholeSuite], [[], [], [], [], "Not asked yet."]);
  assert.equal(bare.now.headline, "0 of 0 passes done");
});

test("a single pass's run reads its own checklist at the top level, and a built item is not yet done", () => {
  const view = passRunView({ run: "security-pass", state: "running", step: { pass: "security-pass", kind: "full" },
    passes: [pass("security-pass", "Security pass", "running", [full({ endedAt: null })], { checklist: null })],
    checklist: { items: [item("Every way in", true), item("Every lock", false, "built"), item("Cross-subsystem", false)], done: 1, total: 3 } });
  assert.deepEqual([view.now.progress.label, view.now.items.map((entry) => entry.mark)], ["1 of 3 checklist items", ["done", "built", "to-do"]]);
  assert.deepEqual(view.passes[0].checklist.summary, "Checklist: 1 of 3");
});

test("the step running now leads in words, and exactly the pass running now is marked, with its own pill", () => {
  const step = "Speed (pass 6 of 9), fixing: all 23 parts read";
  const passes = [...RECHECKING.passes, pass("speed-pass", "Speed pass", "running", [full({ endedAt: null })])];
  const running = { ...RECHECKING, step: { pass: "speed-pass", kind: "full" }, catchUps: [], passes };
  const view = passRunView({ ...running, nowStep: step });
  assert.equal(view.now.step, step);
  assert.deepEqual(view.passes.map((row) => row.isNow), [false, false, false, true]);
  assert.deepEqual(view.passes[3].pill, { status: "running", label: "now" });
  assert.deepEqual(view.passes[1].pill, { status: "done", label: "done" });
  // Without the ledger's words the pass is still the one running now, with no step to show.
  const unknown = passRunView(running);
  assert.equal("step" in unknown.now, false);
  assert.deepEqual(unknown.passes.map((row) => row.isNow), [false, false, false, true]);
  // A catch-up step marks no pass, as the stepper marks none current; a finished run marks none and shows no step.
  assert.deepEqual(passRunView({ ...RECHECKING, nowStep: step }).passes.map((row) => row.isNow), [false, false, false]);
  const finished = passRunView({ ...running, state: "finished", nowStep: step });
  assert.deepEqual(finished.passes.map((row) => row.isNow), [false, false, false, false]);
  assert.equal("step" in finished.now, false);
});

// The running pass's own steps, from the Master pass ledger's `## Steps` (the five fixed steps agreed with Genesis), and
// each pass's commits from the run log's fix events (version 66).
const genesisStep = (name, done, total, unit) => ({ name, done, total, unit });
const STEPS = { pass: "speed-pass", steps: [genesisStep("Read every part", 23, 23, "parts"), genesisStep("Fix and prove", 7, 9, "findings"),
  genesisStep("Checkpoint", 0, 1, "run"), genesisStep("Catch-ups", 0, 5, "catch-ups"), genesisStep("Record", 0, 1, "step")] };
const SPEED_RUNNING = { ...RECHECKING, step: { pass: "speed-pass", kind: "full" }, catchUps: [],
  passes: [...RECHECKING.passes, pass("speed-pass", "Speed pass", "running", [full({ endedAt: null })])],
  checklists: { "speed-pass": { items: [item("Part 1", true), item("Part 2", false)] } } };
const withSteps = (...counts) => ({ pass: "speed-pass", steps: STEPS.steps.map((entry, index) => ({ ...entry, done: counts[index][0], total: counts[index][1] })) });

test("the running pass's steps say which step of five it is on and how far through the pass, in place of the checklist bar", () => {
  const { now } = passRunView({ ...SPEED_RUNNING, passSteps: STEPS });
  assert.deepEqual([now.stepBar.head, now.stepBar.percent, now.stepBar.donePercent, now.stepBar.label],
    ["Step 2 of 5: Fix and prove · 7 of 9 findings", Math.round((100 * (1 + 7 / 9)) / 5), 20, "36% of this pass"]);
  assert.equal(now.stepBar.percent, 36);
  assert.deepEqual(now.stepBar.steps.map((entry) => [entry.mark, entry.state, entry.name, entry.amount]), [
    ["✓", "done", "Read every part", "23 of 23 parts"], ["2", "current", "Fix and prove", "7 of 9 findings"], ["3", "", "Checkpoint", "0 of 1 run"],
    ["4", "", "Catch-ups", "0 of 5 catch-ups"], ["5", "", "Record", "0 of 1 step"]]);
  assert.equal("progress" in now, false);
  assert.equal(now.checklistLine, "Checklist: 1 of 2 items ticked (an item is ticked once its fixes are measured and its tests pass)");
  assert.deepEqual(now.items, [item("Part 1", true), item("Part 2", false)]);
});

test("a running pass whose checklist isn't known yet shows its steps without a checklist line, never \"0 of ?\"", () => {
  // The run status gives no checklist and a run with no items yet, as a project's Speed pass had (21 Dec 2026).
  const unknown = { ...SPEED_RUNNING, checklists: {},
    passes: [...RECHECKING.passes, pass("speed-pass", "Speed pass", "running", [full({ endedAt: null, itemsDone: 0, itemsTotal: 0 })])] };
  const { now } = passRunView({ ...unknown, passSteps: STEPS });
  assert.equal(now.stepBar.head, "Step 2 of 5: Fix and prove · 7 of 9 findings");
  assert.equal("checklistLine" in now, false);
});

test("0 of 0 counts as done and is never the current step; with every step done the pass is all done", () => {
  const skipped = passRunView({ ...SPEED_RUNNING, passSteps: withSteps([23, 23], [9, 9], [1, 1], [0, 0], [0, 1]) }).now.stepBar;
  assert.deepEqual([skipped.head, skipped.percent, skipped.steps[3].state, skipped.steps[3].mark], ["Step 5 of 5: Record · 0 of 1 step", 80, "done", "✓"]);
  const done = passRunView({ ...SPEED_RUNNING, passSteps: withSteps([23, 23], [9, 9], [1, 1], [0, 0], [1, 1]) }).now.stepBar;
  assert.deepEqual([done.head, done.percent, done.donePercent, done.label], ["All 5 steps done", 100, 100, "100% of this pass"]);
  assert.deepEqual(done.steps.map((entry) => entry.mark), ["✓", "✓", "✓", "✓", "✓"]);
});

test("steps are shown only for the pass running now, or the pass a catch-up round follows", () => {
  const other = passRunView({ ...SPEED_RUNNING, passSteps: { ...STEPS, pass: "review" } });
  assert.equal("stepBar" in other.now, false);
  assert.equal(other.now.progress.label, "1 of 2 checklist items");
  assert.equal(other.passes.some((row) => "stepBar" in row), false);
  assert.equal("stepBar" in passRunView({ ...SPEED_RUNNING, state: "finished", passSteps: STEPS }).now, false);
  // A catch-up round after the Test pass shows the Test pass's steps in full, step by step; another pass's none.
  const after = passRunView({ ...RECHECKING, passSteps: { ...STEPS, pass: "test-pass" } }).now.stepByStep;
  assert.deepEqual([after.title, after.stepBar.head, after.stepBar.steps.length], ["Test pass, step by step", "Step 2 of 5: Fix and prove · 7 of 9 findings", 5]);
  assert.equal("stepByStep" in passRunView({ ...RECHECKING, passSteps: { ...STEPS, pass: "review" } }).now, false);
});

test("the running pass's card carries the compact steps and drops its meta line; other cards keep theirs", () => {
  const rows = passRunView({ ...SPEED_RUNNING, passSteps: STEPS }).passes;
  assert.deepEqual(rows[3].stepBar, { head: "Step 2 of 5: Fix and prove · 7 of 9 findings", donePercent: 20, percent: 36, label: "36% of this pass" });
  assert.equal(rows[3].meta, "");
  assert.match(passRunView(SPEED_RUNNING).passes[3].meta, /checklist items · 4 fixes · running$/u);
  assert.match(rows[0].meta, /^1 of 2 checklist items · 4 fixes · finished /u);
  assert.equal("stepBar" in rows[0], false);
});

test("the run log's fix count replaces a pass's commit count, and without it the run's own count stays", () => {
  const rows = passRunView({ ...RECHECKING, fixCounts: { review: 9 } }).passes;
  assert.match(rows[0].meta, /^1 of 2 checklist items · 9 fixes in all · finished /u);
  assert.match(rows[1].meta, /^3 of 3 checklist items · 4 fixes · finished /u);
});

// Genesis counts every fix event to the pass's latest run, even an ended one (pass-run-log.js), so the run log's count
// is the full run's fixes and its catch-ups' together: the card says so, beside catch-up lines that show their own.
test("the run log's count is every fix of the pass, its catch-ups' included, and says so", () => {
  const endedAt = "2026-12-20T04:00:00Z";
  const review = pass("review", "Review", "settled", [full({ fixes: 4 }), catchUp(1, { fixes: 2, endedAt })]);
  const [row] = passRunView({ ...RECHECKING, step: null, catchUps: [], passes: [review], fixCounts: { review: 6 } }).passes;
  assert.match(row.meta, /^\d+ of \d+ checklist items · 6 fixes in all · finished /u);
  assert.deepEqual(row.catchUps.map((entry) => entry.text), ["Round 1: bbb2222 → — · 1 items · 2 fixes"]);
});

// 21 Dec 2026, a project: Security's catch-up hadn't started, yet its row and card read "11 of 11", the round before's
// ticks still in its checklist file. A catch-up not started yet shows no checklist and says so.
test("a catch-up not started yet shows no checklist: its pass's file still holds the round before's ticks", () => {
  const stale = { checklist: { items: [item("Every way in", true), item("Every lock", true)] } };
  const view = passRunView({ ...RECHECKING, catchUps: [{ after: "test-pass", round: 2, passes: ["review", "security-pass"], startedAt: "2026-12-20T03:00:00Z" }],
    step: { pass: "review", kind: "catch-up", round: 2 },
    passes: [pass("review", "Review", "catching-up", [full(), catchUp(2)], { checklist: RECHECKING.passes[0].checklist }),
      RECHECKING.passes[1], pass("security-pass", "Security pass", "settled", [full({ itemsDone: 2, itemsTotal: 2 }), catchUp(1, { endedAt: "2026-12-20T02:30:00Z" })], stale)] });
  const waitingRow = view.now.rows.find((row) => row.title === "Security pass catch-up");
  assert.deepEqual([waitingRow.pill.label, waitingRow.progress.label, waitingRow.items], ["to do", "Not started yet", []]);
  const card = view.passes.find((entry) => entry.title.endsWith("Security pass"));
  assert.deepEqual([card.checklist, card.catchUpWaiting], [null, "Catch-up round 2: not started yet"]);
  assert.equal(view.now.rows[0].items.length, 2, "the running catch-up keeps its checklist");
});

// Genesis 1.10.64 names each checklist's run (`checklist.request`): ticks count only for the run they name.
test("a checklist naming another run than the one going on shows no ticks; one naming it does", () => {
  const view = (request) => passRunView({ ...RECHECKING, passes: [pass("review", "Review", "catching-up", [full(), catchUp(1, { from: { id: "bbb2222ffff", short: "bbb2222" } })],
    { checklist: { request, items: [item("Part 1: config", true), item("Part 2: server", true)] } }), ...RECHECKING.passes.slice(1)] });
  const rowItems = (request) => view(request).now.rows[0].items.length;
  assert.equal(rowItems("Review: the changes since commit bbb2222, judged against the whole app."), 2);
  assert.equal(rowItems("Review deeply: the changes since base commit bbb2222, judged against the whole app."), 2, "the wording before 1.10.63");
  assert.equal(rowItems("Review: the changes since commit 9999999, judged against the whole app."), 0, "an earlier round's ticks");
  assert.equal(rowItems("Review the whole app."), 0, "the full run's ticks");
  assert.equal(rowItems(null), 2, "a checklist with no request is taken as it is");
});

// 23 Dec 2026: a project's page led with the ledger's "Review: 65 of 149 parts read in full ... 9% of this pass" all night
// while the plan bar said 156 of 157 built, and its five steps weigh the same, so a pass still reading showed about 4%
// with a third of its checklist proven. The plan's count (the plan bar's) is the headline, and the step bar follows it.
const PLAN = { built: 52, items: 157, updatedAt: "2026-12-23T08:31:00.000Z" };
const READING = withSteps([10, 149], [0, 0], [0, 1], [0, 0], [0, 1]);

test("the plan's count is what runs now's headline: the step bar's bar and label follow it, the ledger's steps stay words", () => {
  const ledgerOnly = passRunView({ ...SPEED_RUNNING, passSteps: READING }).now.stepBar;
  assert.deepEqual([ledgerOnly.percent, ledgerOnly.label], [1, "1% of this pass"], "the ledger alone weighs its five steps the same");
  const view = passRunView({ ...SPEED_RUNNING, passSteps: READING, plan: PLAN });
  const { stepBar } = view.now;
  assert.deepEqual([stepBar.head, stepBar.donePercent, stepBar.percent, stepBar.label],
    ["Step 1 of 5: Read every part · 10 of 149 parts", 0, 33, "Plan: 52 of 157 built · 33%"]);
  assert.deepEqual(stepBar.steps.map((entry) => [entry.mark, entry.state, entry.amount]),
    [["1", "current", "10 of 149 parts"], ["2", "", "0 of 0 findings"], ["3", "", "0 of 1 run"], ["4", "", "0 of 0 catch-ups"], ["5", "", "0 of 1 step"]]);
  assert.equal("plan" in view.now, false, "one bar: the step bar carries the plan's count");
  assert.equal(view.now.checklistLine, "Checklist: 1 of 2 items ticked (an item is ticked once its fixes are measured and its tests pass)");
  assert.deepEqual(view.passes[3].stepBar, { head: "Step 1 of 5: Read every part · 10 of 149 parts", donePercent: 0, percent: 33, label: "Plan: 52 of 157 built · 33%" });
});

test("without the ledger's steps the plan's bar leads; a catch-up round leads with it too; a finished run shows none", () => {
  const plain = passRunView({ ...SPEED_RUNNING, plan: PLAN }).now;
  assert.deepEqual(plain.plan, { done: 52, total: 157, status: "running", label: "Plan: 52 of 157 built", right: "33%" });
  assert.deepEqual(["progress" in plain, plain.checklistLine], [false, "Checklist: 1 of 2 items ticked (an item is ticked once its fixes are measured and its tests pass)"]);
  const recheck = passRunView({ ...RECHECKING, plan: PLAN, passSteps: { ...STEPS, pass: "test-pass" } }).now;
  assert.deepEqual([recheck.plan.label, recheck.progress.label], ["Plan: 52 of 157 built", "0 of 1 catch-ups finished in this round"]);
  assert.equal(recheck.stepByStep.stepBar.label, "36% of this pass", "the pass a round follows keeps its own steps' bar: the plan is the catch-up's");
  assert.equal("plan" in passRunView({ ...SPEED_RUNNING, state: "finished", plan: PLAN }).now, false);
  // A count that isn't one (none, more built than items, no items) is no plan: the page leads as it did.
  for (const plan of [null, { built: 3, items: 2 }, { built: 0, items: 0 }, { built: "52", items: 157 }]) {
    const { now } = passRunView({ ...SPEED_RUNNING, passSteps: STEPS, plan });
    assert.deepEqual([now.stepBar.label, "plan" in now], ["36% of this pass", false], JSON.stringify(plan));
  }
});

// The page sends a count only for the plan of the run going on now (passRunPage.js): without one the page says no count.
test("without the plan's count the page has no count line", () => {
  for (const fields of [{}, { passSteps: STEPS }, { passSteps: READING }]) {
    const view = passRunView({ ...SPEED_RUNNING, ...fields });
    assert.equal(JSON.stringify(view).includes("Plan:"), false, JSON.stringify(fields));
    assert.equal("plan" in view.now, false);
  }
  assert.equal(JSON.stringify(passRunView(RECHECKING)).includes("Plan:"), false, "a catch-up round");
});

test("the page says when each source was last written: the plan, and the ledger", () => {
  const sources = (fields) => passRunView({ ...SPEED_RUNNING, ...fields }).sources;
  assert.equal(sources({ plan: PLAN, ledgerWrittenAt: "2026-12-22T18:34:00.000Z" }), "plan: 2026-12-23T08:31:00.000Z · ledger: written 2026-12-22T18:34:00.000Z");
  assert.equal(sources({ ledgerWrittenAt: "2026-12-22T18:34:00.000Z" }), "ledger: written 2026-12-22T18:34:00.000Z");
  assert.equal(sources({ plan: PLAN }), "plan: 2026-12-23T08:31:00.000Z");
  assert.equal(sources({}), "");
  assert.equal(sources({ state: "finished", plan: PLAN }), "plan: 2026-12-23T08:31:00.000Z", "a finished run still says how old its plan is");
});

// 24 Dec 2026 (the owner's design): each pass keeps its files in a ledger beside the plan, which the session sends as
// passLedgers (passRunPage.js): each pass's card shows its latest ledger, and what happens now the running pass's, only
// while its run is the one going on: files read of those to read, unread and left out, left out by reason, and the first
// unread files with how many more.
const speedLedger = (fields = {}) => ({ request: "Speed pass the whole app.", run: "first", since: null, start: "2026-12-24T08:00:00.000Z",
  goingOn: true, read: 120, unread: 23, leftOut: 7, leftOutReasons: [{ reason: "lockfiles", count: 4 }, { reason: "binary files", count: 3 }],
  unreadPaths: ["src/a.js", "src/b.js"], ...fields });

test("a pass's ledger shows on its card, and in what happens now while its run is the one going on", () => {
  const view = passRunView({ ...SPEED_RUNNING, passLedgers: { "speed-pass": speedLedger(), review: speedLedger({ goingOn: false, read: 9, unread: 0,
    leftOut: 0, leftOutReasons: [], unreadPaths: [] }) } });
  const ledger = { done: 120, total: 143, status: "running", label: "Files: 120 of 143 read", right: "23 unread · 7 left out",
    leftOut: ["lockfiles: 4", "binary files: 3"], unread: ["src/a.js", "src/b.js"], unreadMore: 21 };
  assert.deepEqual(view.now.ledger, ledger);
  assert.deepEqual(view.passes[3].ledger, ledger);
  assert.deepEqual(view.passes[0].ledger, { done: 9, total: 9, status: "done", label: "Files: 9 of 9 read", right: "0 unread", leftOut: [], unread: [],
    unreadMore: 0 }, "a finished pass's card shows its ledger all read");
  assert.equal("ledger" in view.passes[1], false, "a pass without a ledger shows none");
  // A ledger of another run than the one going on stays on its card only; counts that aren't counts are no ledger.
  const other = passRunView({ ...SPEED_RUNNING, passLedgers: { "speed-pass": speedLedger({ goingOn: false }) } });
  assert.deepEqual(["ledger" in other.now, other.passes[3].ledger.label], [false, "Files: 120 of 143 read"]);
  for (const broken of [speedLedger({ read: "120" }), speedLedger({ unread: -1 }), null]) {
    const view2 = passRunView({ ...SPEED_RUNNING, passLedgers: { "speed-pass": broken } });
    assert.deepEqual(["ledger" in view2.now, "ledger" in view2.passes[3]], [false, false], JSON.stringify(broken));
  }
  // A catch-up's row shows its pass's ledger of that catch-up.
  const recheck = passRunView({ ...RECHECKING, passLedgers: { review: speedLedger() } });
  assert.equal(recheck.now.rows[0].ledger.label, "Files: 120 of 143 read");
});

// A single pass run on its own logs no run with Genesis (only a Master pass logs its steps), so its run status says
// none for as long as it runs; its page still shows the pass's ledger, the one source it has. A Master pass's page with
// no run logged shows nothing: its ledgers are those of runs before.
test("a single pass's page with no run logged shows its ledger; a Master pass's page with none stays empty", () => {
  const generatedAt = "2026-12-24T09:00:00.000Z";
  const view = passRunView({ schema: "genesis.pass-run.v1", run: "speed-pass", state: "none", generatedAt,
    passLedgers: { "speed-pass": speedLedger({ goingOn: false }) } });
  assert.equal(view.empty, false);
  assert.equal(view.title, "Pass: speed-pass");
  assert.equal(view.subtitle, "Speed pass the whole app. · started 2026-12-24T08:00:00.000Z · updated 2026-12-24T09:00:00.000Z");
  assert.deepEqual([view.now.tone, view.now.eyebrow, view.now.headline], ["running", "Reading every file", "speed-pass"]);
  assert.deepEqual(view.now.ledger, { done: 120, total: 143, status: "running", label: "Files: 120 of 143 read", right: "23 unread · 7 left out",
    leftOut: ["lockfiles: 4", "binary files: 3"], unread: ["src/a.js", "src/b.js"], unreadMore: 21 });
  assert.deepEqual([view.now.stepper, view.passes, view.needs, view.tiles, view.bounces, view.changes.rows], [[], [], [], [], [], []]);
  const read = passRunView({ run: "speed-pass", state: "none", generatedAt,
    passLedgers: { "speed-pass": speedLedger({ read: 143, unread: 0, unreadPaths: [] }) } });
  assert.deepEqual([read.now.tone, read.now.eyebrow], ["done", "Every file read"]);
  // Another pass's ledger, a broken one, or a Master pass's page: nothing to show yet.
  for (const data of [{ run: "speed-pass", state: "none", passLedgers: { review: speedLedger() } },
    { run: "speed-pass", state: "none", passLedgers: { "speed-pass": speedLedger({ read: "120" }) } },
    { run: "master-pass", state: "none", passLedgers: { "speed-pass": speedLedger() } }]) {
    assert.equal(passRunView({ ...data, generatedAt }).empty, true, JSON.stringify(data));
  }
});
