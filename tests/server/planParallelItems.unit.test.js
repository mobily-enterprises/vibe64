import assert from "node:assert/strict";
import test from "node:test";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import {
  WORK_PLAN_ITEM_STATUS, workPlanItems, workPlanItemsKey, workPlanScope, workPlanStartNote, workPlanStatusLine, workPlanStep, workPlanWork
} from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

// A plan runs every item whose dependencies are built together: each item says what it depends on ("Depends on:"),
// and records its own state ("State: working", "State: blocked: <why>"); its mark says when it is done.
const plan = (items, status = "active") => ({
  status,
  text: `# Shop launch\nStatus: ${status}\n\n${items.join("\n")}\n\n## Technical details\nState: not an item's line.\n`
});
const entry = (item, title) => ({ item, title });

test("two independent ready items both start: the plan's step names both, and the implementing turn is told to start both together", () => {
  const independent = plan([
    "- [ ] Console message", "  Depends on: none",
    "- [ ] Credit grants", "  Depends on: none"
  ]);
  const step = workPlanStep(independent);
  assert.deepEqual(step, {
    step: "implementation", items: 2, built: 0, tested: 0, working: [],
    ready: [entry(1, "Console message"), entry(2, "Credit grants")], blocked: [], waiting: [], unproven: []
  });
  assert.equal(workPlanWork(step), "0 of 2 built, 0 tested · Console message and Credit grants");
  // The plan bar says only how far it is (shared/planState.js); the items it is on are its progress's.
  assert.equal(workPlanStatusLine({ ...step, planState: { on: true, phase: "building" } }), "Plan: working · 0 of 2 built");
  const note = workPlanStartNote(step);
  assert.match(note, /Start these plan items now, together: item 1, “Console message”, and item 2, “Credit grants”\./u);
  assert.ok(note.includes(PLAN_ITEMS_TOGETHER), "the start note carries the plan's split, in its owner's words");
  assert.doesNotMatch(note, /Run them at the same time as parallel helpers or subagents/u);
  // Once the turn marks them, the plan records both as working, in the plan itself.
  const started = workPlanStep(plan([
    "- [ ] Console message", "  Depends on: none", "  State: working",
    "- [ ] Credit grants", "  Depends on: none", "  State: working"
  ]));
  assert.deepEqual([started.working, started.ready], [[entry(1, "Console message"), entry(2, "Credit grants")], []]);
  assert.equal(workPlanWork(started), "0 of 2 built, 0 tested · Console message and Credit grants");
  // One started while the other waits its turn (they share a file): only the working one is named.
  const one = workPlanStep(plan(["- [ ] Console message", "  Depends on: none", "  State: working", "- [ ] Credit grants", "  Depends on: none"]));
  assert.equal(workPlanWork(one), "0 of 2 built, 0 tested · Console message");
});

test("an item waits until every item it depends on is built; a plan without Depends on lines keeps its order", () => {
  const dependent = (mark) => plan([
    `- [${mark}] Store threads`, "  Depends on: none",
    "- [ ] Replies join their thread", "  Depends on: 1",
    "- [ ] Export threads", "  Depends on: 1, 2"
  ]);
  const before = workPlanStep(dependent(" "));
  assert.deepEqual([before.ready, before.waiting], [[entry(1, "Store threads")], [entry(2, "Replies join their thread"), entry(3, "Export threads")]]);
  assert.equal(workPlanWork(before), "0 of 3 built, 0 tested · Store threads");
  const after = workPlanStep(dependent("~"));
  assert.deepEqual([after.built, after.ready, after.waiting], [1, [entry(2, "Replies join their thread")], [entry(3, "Export threads")]]);
  // An item with no Depends on line depends on every earlier item, so a plan written before the line keeps today's order.
  const old = workPlanStep(plan(["- [x] Store threads", "- [ ] Replies join their thread", "- [ ] Export threads"]));
  assert.deepEqual([old.built, old.ready, old.waiting], [1, [entry(2, "Replies join their thread")], [entry(3, "Export threads")]]);
  // A reference to no item, or to itself, holds nothing back.
  const odd = workPlanStep(plan(["- [ ] Store threads", "  Depends on: 1, 9"]));
  assert.deepEqual(odd.ready, [entry(1, "Store threads")]);
});

test("an item blocked on the person never holds back the others, only the items that depend on it", () => {
  const step = workPlanStep(plan([
    "- [x] Signup form", "  Depends on: none",
    "- [ ] Console message", "  Depends on: 1",
    "- [ ] Storage bucket", "  Depends on: none", "  State: blocked: the owner binds a storage bucket",
    "- [ ] Credit grants", "  Depends on: 1",
    "- [ ] Upload avatars", "  Depends on: 3"
  ]));
  assert.deepEqual(step, {
    step: "implementation", items: 5, built: 1, tested: 0, working: [],
    ready: [entry(2, "Console message"), entry(4, "Credit grants")],
    blocked: [{ item: 3, title: "Storage bucket", reason: "the owner binds a storage bucket" }],
    waiting: [entry(5, "Upload avatars")], unproven: []
  });
  assert.equal(workPlanWork(step), "1 of 5 built, 0 tested · Console message and Credit grants · blocked: Storage bucket");
  const note = workPlanStartNote(step);
  assert.match(note, /item 2, “Console message”, and item 4, “Credit grants”/u);
  assert.match(note, /Item 3, “Storage bucket”, is blocked on the person \(the owner binds a storage bucket\): it holds back only the items that depend on it/u);
  // Only blocked items left: the line says so, and nothing is started.
  const stuck = workPlanStep(plan(["- [~] Signup form", "- [ ] Storage bucket", "  Depends on: none", "  State: blocked: the owner binds a bucket"]));
  assert.equal(workPlanWork(stuck), "1 of 2 built, 0 tested · blocked: Storage bucket");
  assert.equal(workPlanStartNote(stuck), "");
});

test("the plan's Review and Deslop comes only at the end: never while an item is not built or not proven, a blocked one included", () => {
  const blockedLeft = workPlanStep(plan(["- [~] Console message", "- [~] Credit grants", "- [ ] Storage bucket", "  Depends on: none",
    "  State: blocked: the owner binds a bucket"]));
  assert.equal(blockedLeft.step, "implementation");
  // A working mark on a proven item is history: the mark says it is done.
  assert.deepEqual(workPlanStep(plan(["- [x] Console message", "  State: working", "- [x] Credit grants", "  Depends on: none"])), { step: "review", items: 2 });
});

test("a turn that only ticks may change an item's State and Checked lines as it changes ticks; every other Plan line is scope", () => {
  const agreed = plan(["- [ ] Console message", "  Depends on: none", "- [ ] Credit grants", "  Depends on: none"]).text;
  const marked = plan(["- [~] Console message", "  Depends on: none", "  State: working", "  Checked: npm test -- tests/server/console.test.js, 4 pass",
    "- [ ] Credit grants", "  Depends on: none", "  State: blocked: the owner picks a price"]).text;
  assert.equal(workPlanScope(marked), workPlanScope(agreed));
  // Dependencies are scope, and so is a State line that belongs to no item.
  assert.notEqual(workPlanScope(agreed.replace("- [ ] Credit grants\n  Depends on: none", "- [ ] Credit grants\n  Depends on: 1")),
    workPlanScope(agreed));
  assert.notEqual(workPlanScope(agreed.replace("State: not an item's line.", "State: changed.")), workPlanScope(agreed));
});

test("each item reads as one of plain statuses, and an agent's Checked line never makes an item Built, tests pass", () => {
  const { items } = workPlanItems(plan([
    "- [ ] Console message", "  Depends on: none", "  State: working",
    "- [~] Credit grants", "  Depends on: none",
    "- [~] Upload avatars", "  Depends on: none", "  Checked: npm test -- tests/server/avatars.test.js, 6 pass",
    "- [x] Signup form", "  Depends on: none",
    "- [ ] Storage bucket", "  Depends on: none", "  State: blocked: the owner binds a bucket",
    "- [ ] Export", "  Depends on: 5",
    "- [ ] Receipts", "  Depends on: none"
  ]).text);
  assert.deepEqual(items.map((entry) => WORK_PLAN_ITEM_STATUS[entry.status]),
    ["Working on", "Built", "Built", "Proven", "Needs you", "Waiting", "Not started"]);
  assert.equal(items[2].checkedBy, "npm test -- tests/server/avatars.test.js, 6 pass");
  // The status line counts what is built, and how much of it passed a test run Vibe64 recorded: none from Checked lines.
  const step = workPlanStep(plan([
    "- [~] Console message", "  Depends on: none", "  Checked: npm test -- tests/server/console.test.js, 4 pass",
    "- [~] Credit grants", "  Depends on: none",
    "- [ ] Upload avatars", "  Depends on: none", "  State: working",
    "- [ ] Receipts", "  Depends on: none", "  State: working",
    "- [ ] Export", "  Depends on: 3", "- [ ] Archive", "  Depends on: 3"
  ]));
  assert.deepEqual([step.built, step.tested], [2, 0]);
  assert.equal(workPlanWork(step), "2 of 6 built, 0 tested · Upload avatars and Receipts");
});

test("an item's moves are what the implementing turn records: its mark, State and Checked lines, never other wording", () => {
  const before = plan(["- [ ] Console message", "  Depends on: none"]).text;
  assert.equal(workPlanItemsKey(before), workPlanItemsKey(`${before}\nMore technical notes.\n`));
  for (const moved of [before.replace("- [ ]", "- [~]"), before.replace("  Depends on: none", "  Depends on: none\n  State: working"),
    before.replace("  Depends on: none", "  Depends on: none\n  Checked: npm test -- tests/server/console.test.js, 4 pass")]) {
    assert.notEqual(workPlanItemsKey(moved), workPlanItemsKey(before), moved);
  }
});

test("the status line shows progress, not position, with every item in progress and no raw Markdown", () => {
  const step = workPlanStep(plan([
    "- [x] **Signup** form", "  Depends on: none",
    "- [ ] Send the `welcome` email", "  Depends on: none", "  State: working",
    "- [ ] Link [the docs](https://example.com/docs)", "  Depends on: none", "  State: working",
    "- [ ] Grant __credits__ to *new* accounts", "  Depends on: none", "  State: working"
  ]));
  assert.equal(workPlanWork(step), "1 of 4 built, 0 tested · Send the welcome email, Link the docs and Grant credits to new accounts");
  assert.equal(workPlanStatusLine({ ...step, planState: { on: true, phase: "building" } }), "Plan: working · 1 of 4 built");
  const unstarted = workPlanStep(plan(["- [ ] Console message", "  Depends on: none", "- [ ] Credit grants", "  Depends on: none"]));
  assert.equal(workPlanStatusLine(unstarted, { request: { status: "complete" } }), "Plan ready: approve it to start Console message and Credit grants");
  assert.equal(workPlanStatusLine({ step: "review", items: 1, planState: { on: true, phase: "building" } }), "Plan: working · Review and Deslop");
  assert.equal(workPlanStatusLine(workPlanStep(plan(["- [x] Console message"], "completed"))), "Plan done");
});
