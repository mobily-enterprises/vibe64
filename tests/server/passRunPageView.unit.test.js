import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The pass-run page's view (passRunPage/view.js, which the page loads beside index.html): what it shows from Genesis's run
// status, in the design beepollen's Master pass page showed (20 Dec 2026): what happens now first, each pass with its own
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
