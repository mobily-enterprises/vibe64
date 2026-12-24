import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PLAN_LIMIT } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";
import { assignPartFiles, parseDeepRunPlan } from "../../packages/vibe64-terminals/src/server/deepRunParts.js";

// A hosted Master pass, 23 Dec 2026: one folder's 209 parts listed 3,112 paths (a 152,000-character plan) and were refused
// for size. A part may name a glob too, so a big inventory's plan names folders and globs, not every file.
const INVENTORY = [
  "src/client/app.js",
  "src/client/app.test.js",
  "src/client/views/list.js",
  "src/client/views/list.test.js",
  "src/server/orders.js",
  "src/server/orders.test.js"
];
const part = (item, names) => ({ item, title: `Part ${item}`, names });
const filesOf = (assigned, parts) => parts.map((entry) => assigned.files.get(entry));

test("a glob part takes the inventory files it matches, and the parts cover the inventory once expanded", () => {
  const parts = [part(1, ["src/**/*.test.js"]), part(2, ["src/"])];
  const assigned = assignPartFiles(parts, INVENTORY);
  assert.deepEqual(filesOf(assigned, parts), [
    ["src/client/app.test.js", "src/client/views/list.test.js", "src/server/orders.test.js"],
    ["src/client/app.js", "src/client/views/list.js", "src/server/orders.js"]
  ]);
  assert.deepEqual([assigned.missing, assigned.invented, assigned.doubled, assigned.empty], [[], [], [], []]);
  // A glob that matches nothing names no inventory file.
  assert.deepEqual(assignPartFiles([part(1, ["src/**/*.vue"]), part(2, ["src/"])], INVENTORY).invented, ["src/**/*.vue"]);
});

test("an exact path beats a glob, a glob with a deeper literal prefix a shallower one, and a glob beats a folder", () => {
  const parts = [part(1, ["src/client/app.test.js"]), part(2, ["src/client/**/*.test.js"]), part(3, ["src/**/*.test.js"]),
    part(4, ["src/client/views/"]), part(5, ["src/"])];
  const assigned = assignPartFiles(parts, INVENTORY);
  assert.deepEqual(filesOf(assigned, parts), [
    ["src/client/app.test.js"],
    ["src/client/views/list.test.js"],
    ["src/server/orders.test.js"],
    ["src/client/views/list.js"],
    ["src/client/app.js", "src/server/orders.js"]
  ]);
  // At the same literal prefix, the glob with more literal characters wins.
  const same = [part(1, ["src/**/*.test.js"]), part(2, ["src/**/*.js"])];
  assert.deepEqual(filesOf(assignPartFiles(same, INVENTORY), same), [
    ["src/client/app.test.js", "src/client/views/list.test.js", "src/server/orders.test.js"],
    ["src/client/app.js", "src/client/views/list.js", "src/server/orders.js"]
  ]);
});

test("two globs of equal rank in different parts are refused, naming both", () => {
  const parts = [part(1, ["src/*/app.js"]), part(2, ["src/client/*.js"]), part(3, ["src/"])];
  const assigned = assignPartFiles(parts, INVENTORY);
  // `src/*/app.js` and `src/client/*.js`: prefix depth 1 and 2, so the second wins there; equal ones tie.
  assert.deepEqual(assigned.doubled, []);
  const tied = [part(1, ["src/client/*.js"]), part(2, ["src/client/a*.js"]), part(3, ["src/"])];
  const equal = [part(1, ["src/client/app*"]), part(2, ["src/client/*.js"]), part(3, ["src/"])];
  assert.deepEqual(assignPartFiles(tied, INVENTORY).doubled, [], "more literal characters win: `a*.js` beats `*.js`");
  const refused = assignPartFiles(equal, INVENTORY);
  // Both match `app.js` and `app.test.js`.
  const entries = [{ title: "Part 1", name: "src/client/app*" }, { title: "Part 2", name: "src/client/*.js" }];
  assert.deepEqual(refused.doubled, ["src/client/app.js", "src/client/app.test.js"]);
  assert.deepEqual(refused.ties, [{ file: "src/client/app.js", entries }, { file: "src/client/app.test.js", entries }]);
  // A tie a more specific entry settles is no tie: the exact path settles `app.js`, and `app.test.js` still ties.
  const settled = [...equal, part(4, ["src/client/app.js"])];
  assert.deepEqual(assignPartFiles(settled, INVENTORY).doubled, ["src/client/app.test.js"]);
});

// A big app's inventory, as a deep run's plan names it: 5,500 files in 60 packages of four folders each, a part per
// folder, a glob part splitting the Vue files out of 20 client folders and 40 big files split out alone: 300 parts.
function bigInventory() {
  const inventory = [];
  const parts = [];
  const add = (names) => parts.push({ title: `Review ${names[0].replace(/\/$/u, "")} for the pass's findings`, names });
  for (let index = 0; index < 240; index += 1) {
    const folder = `packages/vibe64-feature-${String(Math.floor(index / 4)).padStart(2, "0")}/` +
      ["src/server/", "src/client/components/", "src/shared/", "tests/server/"][index % 4];
    const vue = index % 4 === 1 && index < 80;
    for (let file = 0; file < (index < 220 ? 23 : 22); file += 1) {
      inventory.push(`${folder}module${String(file).padStart(2, "0")}${vue && file % 2 ? "View.vue" : "Service.js"}`);
    }
    add([folder]);
    if (vue) add([`${folder}**/*.vue`]);
    if (index % 6 === 0) add([`${folder}module00Service.js`]);
  }
  return { inventory, parts };
}

test("a deep run's plan for a 5,500-file, 300-part inventory fits the plan limit, writes, reads back whole and covers it once", async (t) => {
  const { inventory, parts } = bigInventory();
  assert.equal(inventory.length, 5500);
  assert.equal(parts.length, 300);
  const plan = ["# Security pass: the whole app", "", "Deep run: Review the whole app.", "",
    ...parts.flatMap(({ title, names }, index) => [
      `- [${index % 3 ? " " : "~"}] ${title}`,
      `  Files: ${names.map((name) => `\`${name}\``).join(", ")}`,
      `  Depends on: ${index ? index : "none"}`,
      "  Tests: `public/tests/server/assistantRoutingLifecycle.test.js`, `public/tests/server/deepRunCoverage.test.js`",
      "  State: read every file in full; two findings fixed (an unchecked owner on the update route, a token logged at " +
        "debug level), each proved by its request refused once fixed; one left for the person: the export's rate limit",
      "  Checked: `vibe64-helper check -- npm --prefix editor run verify:server -- public/tests/server/deepRunCoverage.test.js` " +
        "passed, 48 tests, after the fixes; red before them on the owner check"
    ])].join("\n") + "\n";
  const bytes = Buffer.byteLength(`Status: active\n${plan}`);
  t.diagnostic(`plan size: ${bytes} bytes, ${(bytes / 1024).toFixed(1)} KiB of PLAN_LIMIT's ${PLAN_LIMIT / 1024} KiB`);
  assert.ok(bytes < PLAN_LIMIT, `the plan is ${bytes} bytes, over PLAN_LIMIT (${PLAN_LIMIT})`);

  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-big-deep-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionRoot = path.join(root, "big-plan-session");
  const context = { session: { sessionId: "big-plan-session" }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const started = await manageWorkPlan(context, { operation: "new", text: "# Security pass: the whole app\n\n- [ ] Make the plan\n" }, "senior");
  await manageWorkPlan(context, { operation: "write", text: plan, expectedRevision: started.revision,
    expectedProgressRevision: started.progressRevision }, "senior");
  let page = await readWorkPlanPage(context);
  const pair = { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
  let text = page.text;
  let pages = 1;
  while (page.hasMore) {
    page = await readWorkPlanPage(context, { offset: page.nextOffset, ...pair });
    text += page.text;
    pages += 1;
  }
  assert.ok(pages > 1, "the plan reads across pages");
  assert.equal(text, `Status: active\n${plan.trim()}\n`, "read back whole");

  const read = parseDeepRunPlan(text);
  assert.deepEqual([read.request, read.scope, read.parts.length], ["Review the whole app.", { kind: "whole" }, 300]);
  const assigned = assignPartFiles(read.parts, inventory);
  assert.deepEqual([assigned.missing, assigned.invented, assigned.doubled, assigned.empty], [[], [], [], []]);
  assert.equal([...assigned.files.values()].reduce((sum, files) => sum + files.length, 0), 5500, "each file in one part");
});

// Node's path.matchesGlob never matches a name starting with a dot, so `public/**` left every `.github/` and `.eslintrc*`
// file of a whole app's inventory missing, and the plan was refused a dot file at a time.
test("a glob part covers dot names too: dot folders, dotfiles and the glob's own dot segments", () => {
  const inventory = ["public/a.js", "public/.github/ci.yml", "public/a/.eslintrc.js", "public/.gitignore", "public/a/b.js"];
  const whole = [part(1, ["public/**"])];
  const assigned = assignPartFiles(whole, inventory);
  assert.deepEqual(assigned.missing, [], "every inventory file below public/ is the glob's");
  assert.deepEqual(filesOf(assigned, whole), [[...inventory].sort()]);
  // `*` and `**` match a leading dot in any segment; a glob naming the dot itself still matches as before.
  const split = [part(1, ["public/**/*.js"]), part(2, ["public/.github/*.yml"]), part(3, ["public/"])];
  assert.deepEqual(filesOf(assignPartFiles(split, inventory), split), [
    ["public/a.js", "public/a/.eslintrc.js", "public/a/b.js"],
    ["public/.github/ci.yml"],
    ["public/.gitignore"]
  ]);
});
