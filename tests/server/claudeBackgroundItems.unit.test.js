import assert from "node:assert/strict";
import test from "node:test";
import { backgroundItemsFrom, backgroundItemsKey } from "../../packages/vibe64-terminals/src/server/backgroundItems.js";

// A Claude turn's open tasks as JSKIT lists them (read().tasks and the background_tasks diagnostic), oldest first.
const task = (id, fields = {}) => ({ id, kind: "local_bash", description: `Runs ${id}`, startedAt: "2026-12-11T10:00:00.000Z",
  status: "running", ...fields });

test("each open background task is an item on the working line: its id, kind, Claude's own words, start and status", () => {
  assert.deepEqual(backgroundItemsFrom([task("watch"), task("agent", { kind: "local_agent", status: "stopping" })]), [
    { id: "watch", kind: "local_bash", label: "Runs watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" },
    { id: "agent", kind: "local_agent", label: "Runs agent", startedAt: "2026-12-11T10:00:00.000Z", status: "stopping" }
  ]);
  // Nothing listed, or nothing an engine could name, shows nothing.
  assert.deepEqual(backgroundItemsFrom(undefined), []);
  assert.deepEqual(backgroundItemsFrom([null, { description: "no id" }, task("  ")]), []);
});

test("an item's label is at most 200 characters, whole characters, and the line shows at most 50 items, oldest first", () => {
  const [item] = backgroundItemsFrom([task("long", { description: "🙂".repeat(250) })]);
  assert.equal(Array.from(item.label).length, 200);
  assert.equal(item.label, "🙂".repeat(200));
  const many = backgroundItemsFrom(Array.from({ length: 60 }, (_, index) => task(`task-${index}`)));
  assert.equal(many.length, 50);
  assert.deepEqual([many[0].id, many.at(-1).id], ["task-0", "task-49"]);
});

test("the working line republishes when its items' ids or statuses change, not when they stay the same", () => {
  const shown = backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build")]));
  assert.equal(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build", { description: "Other words" })])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("build", { status: "stopping" })])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch"), task("test")])), shown);
  assert.notEqual(backgroundItemsKey(backgroundItemsFrom([task("watch")])), shown);
});
