import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { markdownLines, workPlanItems } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { refuseUnreadLinesDropped } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanAgentWrites.js";
import { PAGE_LIMIT } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";

// Tickets #111 and #114: `vibe64-helper plan read` failed on a plan whose lines end in CRLF (an editor on Windows, or a
// paste), since its lines were split on "\n" alone and each kept its "\r". A line ends at "\r\n" as at "\n".
const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n" +
  "- [ ] Show the refusal\n  Depends on: 1\n\n## Technical details\n```js\nconst form = {};\n```\nCheck in form.js.\n";
const CRLF = PLAN.replaceAll("\n", "\r\n");

test("a plan's lines that end in CRLF read as the same items, lines and fences as with LF", () => {
  const items = (text) => workPlanItems(text).items.map(({ item, title, built, dependsOn, tests, status }) => ({ item, title, built, dependsOn, tests, status }));
  assert.deepEqual(items(CRLF), items(PLAN));
  assert.equal(items(CRLF).length, 2);
  assert.deepEqual(markdownLines(CRLF), markdownLines(PLAN));
});

test("plan read answers a plan saved with CRLF line endings, its items counted", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, CRLF);
  const { plan } = await planCommands(f);
  const read = await plan({ operation: "read" });
  assert.equal(read.current.step.items, 2, JSON.stringify(read.current.step));
  assert.equal(read.text, CRLF, "the plan's own text is read as it is");
});

// A Progress saved with CRLF and written back whole with LF drops none of its lines: each line is compared without its
// "\r", as it ends at "\r\n" as at "\n". A line it does drop past the first page is still refused, naming it.
test("a CRLF Progress rewritten with LF drops nothing, and one that drops a line past the first page is still refused", () => {
  const lines = Array.from({ length: 1200 }, (_, index) => `- Step ${index + 1}: the form refuses a blank name, checked in its own test file.`);
  const progressText = `# Progress\n\n${lines.join("\n")}\n`;
  const current = { text: "Status: active\n# Required name\n", revision: "r1", progressText: progressText.replaceAll("\n", "\r\n"), progressRevision: "p1" };
  assert.ok(progressText.length > PAGE_LIMIT, "its later lines are past a read's first page");
  refuseUnreadLinesDropped("progress-write", {}, current, progressText);
  assert.throws(() => refuseUnreadLinesDropped("progress-write", {}, current, progressText.replace(`${lines.at(-1)}\n`, "")),
    (error) => error.code === "vibe64_work_plan_unread_dropped" && error.message.includes(lines.at(-1)));
});
