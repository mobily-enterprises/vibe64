import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readVibe64ActivePlans } from "@local/vibe64-runtime/server/workingTurns";
import {
  manageWorkPlan, queueAdd, queueHead, queueList, queueMove, queuePause, queueRemove, queueResume, readWorkPlan, readWorkPlanPage,
  writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readQueue } from "../../packages/vibe64-terminals/src/server/workPlanQueue.js";

// Each session keeps a queue of plans beside its current plan, in its plans folder's queue/: the plan's text, title,
// who queued it, when, and the session it came from. It survives restarts and plan clean-ups, and a read of the plan
// shows it in order.

const ADA = Object.freeze({ id: "user-7", name: "Ada", username: "ada", role: "owner", email: "ada@example.com" });
const FROM = Object.freeze({ projectSlug: "shop", sessionId: "2026-12-20_10-00-00", sessionName: "Planning" });
const planText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;

/** A session's plans folder under its own temporary system root, laid out as a host keeps active sessions. */
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "2026-12-22_09-00-00";
  const sessionRoot = path.join(root, "projects", "shop", "sessions", "active", sessionId);
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const queueFolder = path.join(sessionRoot, "plans", "queue");
  const change = async (operation, role = "senior", extra = {}) => {
    const current = await readWorkPlan(context);
    return manageWorkPlan(context, { operation, expectedRevision: current?.revision || "",
      expectedProgressRevision: current?.progressRevision || "", ...extra }, role);
  };
  const titles = async (of = context) => (await queueList(of)).entries.map((entry) => entry.title);
  return { root, sessionRoot, context, queueFolder, change, titles };
}

test("plans queue in the order they are added, each with its text, title, queuer, time and origin", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await queueList(f.context), { entries: [], paused: false, reason: "", problems: [] }, "no queue folder: an empty queue");
  const first = await queueAdd(f.context, { text: planText("Registers, part 2"), queuedBy: ADA, from: FROM });
  assert.deepEqual([first.ordinal, first.ahead, first.paused], [1, null, false]);
  const second = await queueAdd(f.context, { text: planText("Registers, part 3"), queuedBy: ADA });
  assert.deepEqual([second.ordinal, second.ahead], [2, "Registers, part 2"]);
  await queueAdd(f.context, { text: planText("Registers, part 4"), queuedBy: ADA });
  const { entries } = await queueList(f.context);
  assert.deepEqual(entries.map((entry) => entry.title), ["Registers, part 2", "Registers, part 3", "Registers, part 4"]);
  const [head] = entries;
  assert.equal(head.id, first.entry.id);
  assert.match(head.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  assert.equal(head.text, planText("Registers, part 2"));
  assert.deepEqual(head.queuedBy, ADA);
  assert.deepEqual(head.from, FROM);
  assert.equal(entries[1].from, null, "queued in this session");
  assert.ok(Number.isFinite(Date.parse(head.queuedAt)));
});

test("a queued plan moves up or down one place, and one already at an end stays", async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA })).entry.id);
  assert.equal((await queueMove(f.context, ids[0], "up")).moved, false, "the first can't move up");
  assert.equal((await queueMove(f.context, ids[2], "down")).moved, false, "the last can't move down");
  assert.deepEqual(await f.titles(), ["A", "B", "C"]);
  const moved = await queueMove(f.context, ids[2], "up");
  assert.deepEqual([moved.moved, moved.entries.map((entry) => entry.title)], [true, ["A", "C", "B"]]);
  assert.deepEqual(await f.titles(), ["A", "C", "B"]);
  await queueMove(f.context, ids[0], "down");
  assert.deepEqual(await f.titles(), ["C", "A", "B"]);
  await queueMove(f.context, ids[1], "up");
  assert.deepEqual(await f.titles(), ["C", "B", "A"]);
  await assert.rejects(queueMove(f.context, ids[0], "sideways"), { code: "vibe64_work_plan_queue_direction_invalid" });
  await assert.rejects(queueMove(f.context, "00000000-0000-4000-8000-000000000000", "up"), { code: "vibe64_work_plan_queue_entry_missing" });
});

test("a queued plan is removed, and removing it again says it is no longer queued", async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA, from: FROM })).entry.id);
  const removed = await queueRemove(f.context, ids[1]);
  assert.deepEqual([removed.title, removed.from], ["B", FROM], "the removed plan, with its origin");
  assert.deepEqual(await f.titles(), ["A", "C"]);
  await assert.rejects(queueRemove(f.context, ids[1]), { code: "vibe64_work_plan_queue_entry_missing" });
  await assert.rejects(queueRemove(f.context, "../current"), { code: "vibe64_work_plan_queue_id_invalid" });
});

test("the queue pauses with its reason and resumes", async (t) => {
  const f = await fixture(t);
  await queueAdd(f.context, { text: planText("A"), queuedBy: ADA });
  await assert.rejects(queuePause(f.context, "  "), { code: "vibe64_work_plan_queue_reason_required" });
  const paused = await queuePause(f.context, "Ada stopped Registers, part 1");
  assert.deepEqual([paused.paused, paused.reason], [true, "Ada stopped Registers, part 1"]);
  assert.ok(Number.isFinite(Date.parse(paused.pausedAt)));
  const list = await queueList(f.context);
  assert.deepEqual([list.paused, list.reason, list.entries.length], [true, "Ada stopped Registers, part 1", 1]);
  assert.deepEqual(await queueResume(f.context), { paused: false, resumed: true });
  assert.deepEqual(await queueResume(f.context), { paused: false, resumed: false }, "a queue that runs stays running");
  const resumed = await queueList(f.context);
  assert.deepEqual([resumed.paused, resumed.reason, resumed.entries.length], [false, "", 1]);
});

test("pausing an empty queue changes nothing: it stays running, as an empty queue is never paused", async (t) => {
  const f = await fixture(t);
  assert.equal(await queuePause(f.context, "Ada stopped Registers"), null, "no queue folder");
  const { entry } = await queueAdd(f.context, { text: planText("A"), queuedBy: ADA });
  await queueRemove(f.context, entry.id);
  assert.equal(await queuePause(f.context, "Ada stopped Registers"), null, "its last plan removed");
  assert.deepEqual(await queueList(f.context), { entries: [], paused: false, reason: "", problems: [] });
});

test("queued plans and the pause are kept on disk: a restarted editor reads them as they were", async (t) => {
  const f = await fixture(t);
  const { entry } = await queueAdd(f.context, { text: planText("A"), queuedBy: ADA, from: FROM });
  await queueAdd(f.context, { text: planText("B"), queuedBy: ADA });
  await queuePause(f.context, "Automatic save didn't run: no network");
  const stored = JSON.parse(await readFile(path.join(f.queueFolder, `${entry.id}.json`), "utf8"));
  assert.deepEqual(stored, { schemaVersion: 1, ...entry });
  const state = JSON.parse(await readFile(path.join(f.queueFolder, "state.json"), "utf8"));
  assert.deepEqual([state.schemaVersion, state.paused, state.reason], [1, true, "Automatic save didn't run: no network"]);
  // A fresh copy of the module, as a restarted editor loads it: no lock, cache or memory of the earlier one.
  const restarted = await import(new URL("../../packages/vibe64-terminals/src/server/assistantWorkPlan.js?restart", import.meta.url).href);
  const read = await restarted.queueList(f.context);
  assert.deepEqual(read.entries.map((queued) => [queued.title, queued.from]), [["A", FROM], ["B", null]]);
  assert.deepEqual([read.paused, read.reason], [true, "Automatic save didn't run: no network"]);
  assert.deepEqual((await restarted.queueHead(f.context)).head, entry);
});

test("plan clean-ups leave the queue: replacing, archiving and reopening plans keep every queued plan", async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (const title of ["A", "B"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA })).entry.id);
  await queuePause(f.context, "Ada paused Registers");
  await f.change("new", "senior", { text: planText("Current one") });
  // A plan document nothing references, which each change's cleanup retires: the proof that cleanup ran.
  const orphanText = "Status: active\n" + planText("Orphan");
  const orphan = path.join(f.sessionRoot, "plans", "plan", createHash("sha256").update(orphanText).digest("hex") + ".md");
  await writeFile(orphan, orphanText);
  await f.change("new", "senior", { text: planText("Current two"), archiveCurrent: true });
  assert.equal(await lstat(orphan).catch(() => null), null, "cleanup retired the unreferenced document");
  await f.change("archive");
  const archived = (await manageWorkPlan(f.context, { operation: "history" }, "user")).history;
  await manageWorkPlan(f.context, { operation: "reopen", archiveId: archived[0].id }, "user");
  await f.change("archive");
  assert.deepEqual((await readdir(f.queueFolder)).sort(), [...ids.map((id) => `${id}.json`), "state.json"].sort());
  const list = await queueList(f.context);
  assert.deepEqual([list.entries.map((entry) => entry.title), list.paused, list.problems], [["A", "B"], true, []]);
});

test("a read of the plan shows the queue in order without plans' text, and a queueId reads one plan's text", async (t) => {
  const f = await fixture(t);
  const empty = await manageWorkPlan(f.context, { operation: "read" }, "junior");
  assert.deepEqual(empty.queue, { entries: [], paused: false, reason: "" });
  await f.change("new", "senior", { text: planText("Building now") });
  const first = await queueAdd(f.context, { text: planText("Next up"), queuedBy: ADA, from: FROM });
  const second = await queueAdd(f.context, { text: planText("After that"), queuedBy: ADA });
  await queuePause(f.context, "Ada stopped Building now");
  const read = await manageWorkPlan(f.context, { operation: "read" }, "junior");
  assert.equal(read.title, "Building now");
  // Who queued each plan, as their id and name only: never their username, role or email.
  const queuedBy = { id: ADA.id, name: ADA.name };
  assert.deepEqual(read.queue, {
    entries: [
      { id: first.entry.id, title: "Next up", queuedAt: first.entry.queuedAt, queuedBy, from: FROM },
      { id: second.entry.id, title: "After that", queuedAt: second.entry.queuedAt, queuedBy, from: null }
    ],
    paused: true,
    reason: "Ada stopped Building now"
  });
  assert.equal(JSON.stringify(read.queue).includes("First part"), false, "no queued plan's text in the list");
  assert.deepEqual((await readWorkPlanPage(f.context, { summary: true })).queue, read.queue, "the plan button's summary read shows it too");
  const one = await manageWorkPlan(f.context, { operation: "read", queueId: first.entry.id }, "junior");
  assert.deepEqual(one, { queued: {
    id: first.entry.id, title: "Next up", text: planText("Next up"), queuedAt: first.entry.queuedAt, queuedBy, from: FROM
  } });
  assert.deepEqual((await queueList(f.context)).entries[0].queuedBy, ADA, "the queue itself keeps what starting work as Ada needs");
  await assert.rejects(manageWorkPlan(f.context, { operation: "read", queueId: first.entry.id, offset: 10 }, "junior"),
    { code: "vibe64_work_plan_queue_read_invalid" });
  await queueRemove(f.context, first.entry.id);
  await assert.rejects(manageWorkPlan(f.context, { operation: "read", queueId: first.entry.id }, "junior"),
    { code: "vibe64_work_plan_queue_entry_missing" });
  await assert.rejects(manageWorkPlan(f.context, { operation: "read", queueText: "x" }, "junior"),
    { code: "vibe64_command_input_unread" }, "a field read does not take is still refused");
});

test("a queued plan's text is read as plan new reads a plan, and an invalid one is refused and changes nothing", async (t) => {
  const f = await fixture(t);
  for (const [text, code] of [
    ["", "vibe64_work_plan_structure_invalid"],
    ["- [ ] No title\n", "vibe64_work_plan_structure_invalid"],
    ["# A title only\n\nNo checklist.\n", "vibe64_work_plan_structure_invalid"],
    [`# Too large\n\n- [ ] Item\n${"x".repeat(256 * 1024)}\n`, "vibe64_work_plan_too_large"]
  ]) {
    await assert.rejects(queueAdd(f.context, { text, queuedBy: ADA }), { code }, JSON.stringify(text.slice(0, 30)));
  }
  await assert.rejects(queueAdd(f.context, { text: planText("A"), queuedBy: { id: "user-7" } }), { code: "vibe64_work_plan_queue_queuer_invalid" });
  await assert.rejects(queueAdd(f.context, { text: planText("A"), queuedBy: ADA, from: { sessionId: "x" } }),
    { code: "vibe64_work_plan_queue_origin_invalid" });
  assert.equal(await lstat(f.queueFolder).catch(() => null), null, "nothing was written");
  // A Status line is the plan's own, never the queued text's, as plan new drops it.
  const { entry } = await queueAdd(f.context, { text: "Status: completed\n" + planText("Clean"), queuedBy: ADA });
  assert.equal(entry.text, planText("Clean"));
});

test("a temporary chat keeps its own queue, apart from the session's", async (t) => {
  const f = await fixture(t);
  const chat = { ...f.context, routingConversationId: "chat-1" };
  await queueAdd(f.context, { text: planText("Session plan"), queuedBy: ADA });
  await queueAdd(chat, { text: planText("Chat plan"), queuedBy: ADA });
  assert.deepEqual(await f.titles(), ["Session plan"]);
  assert.deepEqual(await f.titles(chat), ["Chat plan"]);
});

test("a host's report of active plans answers the same with a queue beside the plan", async (t) => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: planText("Building now") });
  await writePlanState(f.context, { on: true, phase: "building", at: "2026-12-22T09:00:00.000Z" });
  const before = await readVibe64ActivePlans({ systemRoot: f.root });
  assert.deepEqual(before.map((plan) => [plan.projectSlug, plan.sessionId, plan.state]), [["shop", f.context.session.sessionId, "building"]]);
  await queueAdd(f.context, { text: planText("Next up"), queuedBy: ADA, from: FROM });
  await queuePause(f.context, "Ada paused Building now");
  assert.deepEqual(await readVibe64ActivePlans({ systemRoot: f.root }), before);
});

/** A queued plan's record as the queue stores it, for a queue written on disk as it is found there. */
const storedRecord = (place, title, extra = {}) => ({
  schemaVersion: 1, id: `00000000-0000-4000-8000-${String(place).padStart(12, "0")}`, title, text: planText(title),
  queuedAt: "2026-12-22T09:00:00.000Z", queuedBy: ADA, from: null, position: place, ...extra
});
async function storeRecords(f, records) {
  await mkdir(f.queueFolder, { recursive: true });
  for (const record of records) await writeFile(path.join(f.queueFolder, `${record.id}.json`), JSON.stringify(record) + "\n");
}

test("removing the last queued plan clears the pause: an empty queue is never paused", async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (const title of ["A", "B"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA })).entry.id);
  await queuePause(f.context, "Ada stopped Registers");
  await queueRemove(f.context, ids[0]);
  const left = await queueList(f.context);
  assert.deepEqual([left.paused, left.reason], [true, "Ada stopped Registers"], "a plan still waits: the queue stays paused");
  await queueRemove(f.context, ids[1]);
  const emptied = await queueList(f.context);
  assert.deepEqual([emptied.entries, emptied.paused, emptied.reason], [[], false, ""]);
  const { entry: last } = await queueAdd(f.context, { text: planText("C"), queuedBy: ADA });
  await queuePause(f.context, "Ada stopped Registers");
  assert.equal((await queueRemove(f.context, last.id)).title, "C");
  assert.deepEqual(await queueList(f.context), { entries: [], paused: false, reason: "", problems: [] });
});

test("a queue state Vibe64 can't read pauses the queue, saying why, until Resume queue writes it again", async (t) => {
  const f = await fixture(t);
  await queueAdd(f.context, { text: planText("A"), queuedBy: ADA });
  const state = path.join(f.queueFolder, "state.json");
  for (const [source, problem] of [
    ["{\"schemaVersion\":1,\"paused\":fal", "it is not valid JSON"],
    [JSON.stringify({ schemaVersion: 2, paused: false }), "it is not a queue state this release reads"],
    [JSON.stringify({ schemaVersion: 1, paused: "no" }), "it is not a queue state this release reads"]
  ]) {
    await writeFile(state, source);
    const read = await queueList(f.context);
    assert.deepEqual([read.paused, read.reason, read.entries.length], [true, `The queue's state can't be read: ${problem}`, 1], source);
  }
  await rm(state);
  await symlink(path.join(f.root, "elsewhere.json"), state);
  const linked = await queueList(f.context);
  assert.equal(linked.paused, true);
  assert.match(linked.reason, /^The queue's state can't be read: \S/u);
  assert.deepEqual(await queueResume(f.context), { paused: false, resumed: true });
  const resumed = await queueList(f.context);
  assert.deepEqual([resumed.paused, resumed.reason], [false, ""]);
  assert.equal((await lstat(state)).isFile(), true, "Resume queue wrote the state in the link's place");
});

test("a queue holds at most 100 plans: the 101st is refused and nothing is written", async (t) => {
  const f = await fixture(t);
  await storeRecords(f, Array.from({ length: 100 }, (_, place) => storedRecord(place, `Plan ${place}`)));
  assert.equal((await queueList(f.context)).entries.length, 100);
  await assert.rejects(queueAdd(f.context, { text: planText("One more"), queuedBy: ADA }), { code: "vibe64_work_plan_queue_full" });
  assert.equal((await readdir(f.queueFolder)).length, 100);
});

// Several sessions, or Colleague and the person, may queue into one session at the same moment: each add reads the
// queue, then writes after its last place, so only the session's plan lock keeps the cap and the places right.
test("plans queued at once each get their own place, and at 98 plans only two of them are added", async (t) => {
  const f = await fixture(t);
  const AT_ONCE = 8;
  const added = await Promise.all(Array.from({ length: AT_ONCE }, (_, index) =>
    queueAdd(f.context, { text: planText(`At once ${index}`), queuedBy: ADA })));
  assert.deepEqual(added.map((result) => result.ordinal).sort((a, b) => a - b), Array.from({ length: AT_ONCE }, (_, index) => index + 1));
  assert.deepEqual(added.map((result) => result.entry.position).sort((a, b) => a - b), Array.from({ length: AT_ONCE }, (_, index) => index));
  assert.equal((await queueList(f.context)).entries.length, AT_ONCE);

  const full = await fixture(t);
  await storeRecords(full, Array.from({ length: 98 }, (_, place) => storedRecord(place, `Plan ${place}`)));
  const outcomes = await Promise.allSettled(Array.from({ length: AT_ONCE }, (_, index) =>
    queueAdd(full.context, { text: planText(`Late ${index}`), queuedBy: ADA })));
  const kept = outcomes.filter((outcome) => outcome.status === "fulfilled").map((outcome) => outcome.value);
  const refused = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => outcome.reason.code);
  assert.deepEqual(kept.map((result) => result.entry.position).sort((a, b) => a - b), [98, 99]);
  assert.deepEqual(refused, Array.from({ length: AT_ONCE - 2 }, () => "vibe64_work_plan_queue_full"));
  assert.equal((await readdir(full.queueFolder)).length, 100);
});

test("a queue folder that is a link is named, never read through, and refuses a plan queued into it", async (t) => {
  const f = await fixture(t);
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(path.dirname(f.queueFolder), { recursive: true });
  await symlink(elsewhere, f.queueFolder);
  const refused = { code: "vibe64_work_plan_queue_link" };
  const named = [{ path: f.queueFolder, problem: "The plan queue must not be a link." }];
  assert.deepEqual(await queueList(f.context), { entries: [], paused: false, reason: "", problems: named });
  assert.deepEqual(await queueHead(f.context), { head: null, size: 0, paused: false, reason: "", problems: named });
  await assert.rejects(queueAdd(f.context, { text: planText("A"), queuedBy: ADA }), refused);
  const read = await manageWorkPlan(f.context, { operation: "read" }, "junior");
  assert.deepEqual([read.queue.entries, read.planFileProblems], [[], named]);
  assert.deepEqual(await readdir(elsewhere), []);
});

test("a queued plan's file that is corrupt or of another schema is skipped and named, and the queue's head skips it", async (t) => {
  const f = await fixture(t);
  const [first, second] = [storedRecord(1, "A"), storedRecord(2, "B")];
  // Ahead of both by position, if it were a record this release reads.
  const other = storedRecord(0, "Other schema", { schemaVersion: 2 });
  const corrupt = "00000000-0000-4000-8000-00000000000f";
  await storeRecords(f, [first, second, other]);
  await writeFile(path.join(f.queueFolder, `${corrupt}.json`), "{\"schemaVersion\":1,\"id\":");
  const named = [other.id, corrupt].map((id) => path.join(f.queueFolder, `${id}.json`)).sort();
  const list = await queueList(f.context);
  assert.deepEqual(list.entries.map((entry) => entry.title), ["A", "B"]);
  assert.deepEqual(list.problems.map((problem) => problem.path), named);
  assert.ok(list.problems.every((problem) => problem.problem === "it is not a queued plan's record"), JSON.stringify(list.problems));
  const read = await manageWorkPlan(f.context, { operation: "read" }, "junior");
  assert.deepEqual(read.queue.entries.map((entry) => entry.title), ["A", "B"]);
  assert.deepEqual(read.planFileProblems.map((problem) => problem.path), named);
  assert.ok(named.every((file) => read.warning.includes(file)), read.warning);
  for (const title of ["A", "B"]) {
    const { head } = await queueHead(f.context);
    assert.equal(head.title, title);
    await queueRemove(f.context, head.id);
  }
  assert.equal((await queueHead(f.context)).head, null);
  assert.deepEqual((await readdir(f.queueFolder)).sort(), [`${corrupt}.json`, `${other.id}.json`].sort(), "the files it skipped stay");
});

test("Vibe64's start of a queued plan only makes it current, and only while no plan is active", async (t) => {
  const f = await fixture(t);
  for (const operation of ["read", "history", "write", "progress-write", "complete", "archive", "reopen"]) {
    await assert.rejects(manageWorkPlan(f.context, { operation, text: planText("A") }, "queue"),
      { code: "vibe64_work_plan_queue_new_only" }, operation);
  }
  const started = await manageWorkPlan(f.context, { operation: "new", text: planText("Started") }, "queue",
    { queuedProgress: "# Progress\n\nQueued by Ada.\n" });
  assert.deepEqual([started.title, started.status, started.progressText], ["Started", "active", "# Progress\n\nQueued by Ada.\n"]);
  await assert.rejects(manageWorkPlan(f.context, { operation: "new", text: planText("Another"), expectedRevision: started.revision,
    expectedProgressRevision: started.progressRevision, archiveCurrent: true }, "queue"), { code: "vibe64_work_plan_queue_current_active" });
  assert.equal((await readWorkPlan(f.context)).title, "Started", "the active plan stays current");
});

test("the queue's head and size are read without reading the other plans' text", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await queueHead(f.context), { head: null, size: 0, paused: false, reason: "", problems: [] }, "no queue folder");
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA, from: FROM })).entry.id);
  await queueMove(f.context, ids[2], "up");
  await queueMove(f.context, ids[2], "up");
  const { entries } = await queueList(f.context);
  assert.deepEqual(entries.map((entry) => entry.title), ["C", "A", "B"]);
  assert.deepEqual(await queueHead(f.context), { head: entries[0], size: 3, paused: false, reason: "", problems: [] },
    "the head with its text and its queuer in full, as starting it needs");
  // A plan's text past the fields that order the queue is never read unless it is the head: a record broken there
  // is named by a full read and not by this one.
  const broken = path.join(f.queueFolder, `${ids[1]}.json`);
  const stored = await readFile(broken, "utf8");
  await writeFile(broken, stored.slice(0, stored.indexOf("First part")));
  assert.deepEqual((await queueList(f.context)).problems.map((problem) => problem.path), [broken]);
  const cheap = await queueHead(f.context);
  assert.deepEqual([cheap.head.title, cheap.size, cheap.problems], ["C", 3, []]);
  const { pausedAt } = await queuePause(f.context, "Ada stopped Registers");
  assert.deepEqual(await queueHead(f.context), { ...cheap, paused: true, reason: "Ada stopped Registers", pausedAt });
});

test("a list of the queue without its plans' text, and queueing a plan, read no queued plan's text", async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push((await queueAdd(f.context, { text: planText(title), queuedBy: ADA, from: FROM })).entry.id);
  // Every record cut short in its plan's text: only a read of that text finds it broken.
  for (const id of ids) {
    const file = path.join(f.queueFolder, `${id}.json`);
    const stored = await readFile(file, "utf8");
    await writeFile(file, stored.slice(0, stored.indexOf("First part")));
  }
  const plans = path.dirname(f.queueFolder);
  assert.equal((await readQueue(plans)).problems.length, 3, "a full read reads each plan's text");
  const listed = await readQueue(plans, { text: false });
  assert.deepEqual([listed.entries.map((entry) => entry.title), listed.problems], [["A", "B", "C"], []]);
  assert.deepEqual(listed.entries[0], { id: ids[0], title: "A", queuedAt: listed.entries[0].queuedAt, queuedBy: ADA, from: FROM, position: 0 });
  const added = await queueAdd(f.context, { text: planText("D"), queuedBy: ADA });
  assert.deepEqual([added.ordinal, added.ahead, added.entry.position], [4, "C", 3]);
  // A record stored in another key order is read in full, as the queue's head reads it.
  const reordered = storedRecord(9, "Reordered");
  const { text, ...fields } = reordered;
  await storeRecords(f, [{ text, ...fields }]);
  assert.deepEqual((await readQueue(plans, { text: false })).entries.map((entry) => entry.title), ["A", "B", "C", "D", "Reordered"]);
});

test("the queue's head skips a broken record at its head, naming it, and reads a record stored in any key order", async (t) => {
  const f = await fixture(t);
  const [first, second, third] = [storedRecord(1, "A"), storedRecord(2, "B"), storedRecord(3, "C")];
  // Fields in another order (the order the store wrote them in before): read in full, and still ordered by position.
  const { position, ...rest } = third;
  await storeRecords(f, [first, second, { ...rest, position: 0 }]);
  assert.equal((await queueHead(f.context)).head.title, "C");
  await storeRecords(f, [third]);
  // First by position and whole up to its text, which is cut short: found broken only once read as the head.
  const broken = path.join(f.queueFolder, `${first.id}.json`);
  const { schemaVersion, id, queuedAt, title, queuedBy, from, text } = first;
  const source = JSON.stringify({ schemaVersion, id, position: -1, queuedAt, title, queuedBy, from, text });
  await writeFile(broken, source.slice(0, source.indexOf("First part")));
  const read = await queueHead(f.context);
  assert.deepEqual([read.head.title, read.size, read.problems.map((problem) => problem.path)], ["B", 2, [broken]]);
  assert.equal(position, 3);
});
