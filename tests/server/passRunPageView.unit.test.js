import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { appendPassTicks, createPassLedger, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { passRunPageData } from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// The Master pass page, simple (the owner's request, 24 Dec 2026): which pass runs (N of M, by name), each pass's state
// (done with its done commit and date, running, not started), and for the running pass one bar of files ticked of
// total (ranges for a run since a commit), its findings found and fixed, and the time since its last tick, flagged after
// 3 hours with none; nothing else. The data comes straight from a real ledger beside the plan (passLedger.js), Genesis's
// pass record (its listing's last completed run and done commit) and Genesis's run status (the passes and the running
// run's finding and fix counts); the view (passRunPage/view.js) runs here as the page runs it, in a sandbox.
const SOURCE = readFileSync(new URL("../../packages/vibe64-terminals/src/server/passRunPage/view.js", import.meta.url), "utf8");
const passRunView = (() => {
  const sandbox = {};
  vm.runInNewContext(SOURCE, sandbox);
  // The sandbox's objects are another realm's: copied out, they compare as this one's.
  return (...input) => JSON.parse(JSON.stringify(sandbox.passRunView(...input)));
})();

const RUN_START = "2026-12-24T08:00:00.000Z";
const SECURITY_START = "2026-12-24T10:00:00.000Z";
const GENERATED = "2026-12-24T12:00:00.000Z";
const MINUTE = 60_000;
const at = (iso, minutes) => new Date(Date.parse(iso) + minutes * MINUTE).toISOString();

// Genesis's run status of a Master pass of three passes, with what the page must never show: a catch-up round, the
// request, a plan check's words, and a run's own finding and fix counts for the Security pass running now.
const STATUS = {
  schema: "genesis.pass-run.v1",
  run: "master-pass",
  request: "Master pass the whole app (plan check 39123e75).",
  state: "running",
  startedAt: RUN_START,
  startCommit: { id: "1".repeat(40), short: "1111111" },
  step: { pass: "security-pass", kind: "full", round: null },
  passes: [
    { id: "review", title: "Review", state: "settled", runs: [{ kind: "full", endedAt: at(RUN_START, 90), findings: 2, fixes: 2 }], questions: [] },
    { id: "security-pass", title: "Security pass", state: "running",
      runs: [{ kind: "full", endedAt: null, findings: 5, fixes: 3, itemsDone: 1, itemsTotal: 4 }], questions: [] },
    { id: "speed-pass", title: "Speed pass", state: "to-do", runs: [], questions: [] }
  ],
  catchUps: [{ after: "review", round: 1, passes: ["review"], startedAt: at(RUN_START, 95), endedAt: null }],
  changes: [{ commit: { short: "c0ffee1" }, subject: "Catch-up round 1 fix", pass: "review" }]
};

// Genesis's pass listing: Review done in this run at its done commit, Speed done in an earlier run only.
const LISTING = {
  passes: [
    { id: "review", title: "Review", lastRun: "2026-12-24T09:40:00Z",
      runs: [{ id: "whole", request: "Review the whole app." }, { id: "since-last", request: "Review since", commit: "abc1234def5678".padEnd(40, "0") }] },
    { id: "security-pass", title: "Security pass", lastRun: null, runs: [{ id: "whole", request: "Security pass the whole app." }] },
    { id: "speed-pass", title: "Speed pass", lastRun: "2026-12-20T09:00:00Z",
      runs: [{ id: "whole" }, { id: "since-last", commit: "9".repeat(40) }] }
  ]
};

const FIRST_RUN = { pass: "security-pass", request: "Security pass the whole app.", run: "first", base: "b".repeat(40), start: SECURITY_START };
const FIRST_LINES = [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }, { path: "src/d.js" },
  { path: "package-lock.json", state: "left-out", info: "lockfile" }];
// Ticks carry the reading agent and its transcript, which the page never shows.
const tick = (file, minutes) => ({ path: file, at: at(SECURITY_START, minutes), agent: "agent-7f3a", transcript: "transcript-9e1.jsonl" });

/** A plan folder of its own with the run's ledger and ticks, removed after the test; answers the ledger as read now. */
async function ledgerOf(t, run, lines, ticks = []) {
  const planFolder = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-view-"));
  t.after(() => rm(planFolder, { recursive: true, force: true }));
  await createPassLedger(planFolder, run, lines);
  if (ticks.length) await appendPassTicks(planFolder, run.pass, ticks);
  return readPassLedger(planFolder, run.pass);
}

const dataOf = (ledger, fields = {}) => passRunPageData({ run: "master-pass", status: STATUS, listing: LISTING, ledger, now: new Date(GENERATED), ...fields });
const view = (data, minutesAfterGenerated = 0) => passRunView(data, { now: Date.parse(GENERATED) + minutesAfterGenerated * MINUTE });

test("a Master pass's data: pass N of M by name, each pass's state with its done commit and date, and the running pass's counts", async (t) => {
  const ledger = await ledgerOf(t, FIRST_RUN, FIRST_LINES, [tick("src/a.js", 10), tick("src/c.js", 70)]);
  const data = dataOf(ledger);
  assert.deepEqual(data, {
    run: "master-pass",
    title: "Master pass",
    passes: [
      { id: "review", title: "Review", state: "done", commit: "abc1234", doneAt: "2026-12-24T09:40:00Z" },
      { id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null },
      // Done in an earlier run only: this run hasn't started it.
      { id: "speed-pass", title: "Speed pass", state: "not-started", commit: null, doneAt: null }
    ],
    running: { id: "security-pass", title: "Security pass", number: 2, of: 3, unit: "files", ticked: 2, total: 4, waiting: 0,
      findings: 5, fixes: 3, start: SECURITY_START, lastTickAt: at(SECURITY_START, 70) },
    generatedAt: GENERATED
  });
  const shown = view(data);
  assert.equal(shown.headline, "Pass 2 of 3: Security pass");
  assert.deepEqual(shown.passes.map((pass) => [pass.title, pass.pill.label, pass.pill.status, pass.meta]), [
    ["1. Review", "Done", "done", "abc1234 · 2026-12-24T09:40:00Z"],
    ["2. Security pass", "Running", "running", ""],
    ["3. Speed pass", "Not started", "neutral", ""]
  ]);
  assert.deepEqual(shown.progress, { percent: 50, label: "2 of 4 files read" });
  // The share read is the bar's alone: no tile repeats it.
  assert.deepEqual(shown.tiles, [
    { status: "done", value: "1 / 3", label: "Passes done" },
    { status: "neutral", value: "5", label: "Findings found" },
    { status: "done", value: "3", label: "Fixed" }
  ]);
});

test("a run since a commit counts changed ranges: a ranged line's ranges tick with it, a new file is one range", async (t) => {
  const since = { ...FIRST_RUN, run: "since", since: "abc1234def5678".padEnd(40, "0") };
  const lines = [{ path: "src/a.js", info: "3-9,20-25" }, { path: "src/b.js", info: "1-4" }, { path: "src/new.js" },
    { path: "logo.png", state: "left-out", info: "binary" }];
  const data = dataOf(await ledgerOf(t, since, lines, [tick("src/a.js", 5)]));
  assert.deepEqual([data.running.unit, data.running.ticked, data.running.total], ["ranges", 2, 4]);
  assert.deepEqual(view(data).progress, { percent: 50, label: "2 of 4 changed ranges read" });
  // A run since a commit that fell back to the whole app (no line has ranges) counts files.
  const whole = dataOf(await ledgerOf(t, since, [{ path: "src/a.js" }, { path: "src/b.js" }]));
  assert.deepEqual([whole.running.unit, whole.running.total], ["files", 2]);
});

test("the time since the last tick is flagged with words, in an error chip, once 3 hours pass with none", async (t) => {
  const data = dataOf(await ledgerOf(t, FIRST_RUN, FIRST_LINES, [tick("src/a.js", 10), tick("src/c.js", 70)]));
  // The last tick was at 11:10; the page was sent at 12:00, and the reader's clock moves on without a new send.
  const sinceTick = (minutes) => view(data, minutes - 50).lastRead;
  assert.deepEqual(sinceTick(179), { stalled: false, text: "Last file read 2 h 59 min ago" });
  assert.deepEqual(sinceTick(181), { stalled: true, text: "No file read for 3 h 1 min" });
  assert.deepEqual(sinceTick(12), { stalled: false, text: "Last file read 12 min ago" });
  // With no tick yet the time counts from the pass's start; with every file read nothing is flagged.
  const unread = dataOf(await ledgerOf(t, FIRST_RUN, FIRST_LINES));
  assert.deepEqual(view(unread, 72).lastRead, { stalled: true, text: "No file read for 3 h 12 min" });
  assert.deepEqual(view(unread, 0).lastRead, { stalled: false, text: "No file read yet, 2 h 0 min since the pass started" });
  const all = dataOf(await ledgerOf(t, FIRST_RUN, FIRST_LINES.slice(0, 2), [tick("src/a.js", 1), tick("src/b.js", 2)]));
  assert.deepEqual(view(all, 600).lastRead, { stalled: false, text: "Every file read" });
});

// Security pass, 24 Dec 2026 (the owner's decision 34): a file the AI left out on its own waits for the person, whose
// Leave out or Add is in the session chat's Passes; the page says how many and where, never which (it lists no file)
// and never with a button of its own. What a declared rule left out waits for no one.
test("files the AI left out wait for the person: the page counts them and sends the person to Passes", async (t) => {
  const lines = [...FIRST_LINES, { path: "vendor/big.js", state: "left-out", info: "vendored (the AI)" },
    { path: "notes.md", state: "left-out", info: "notes (the AI, at the person's word)" }];
  const data = dataOf(await ledgerOf(t, FIRST_RUN, lines, [tick("src/a.js", 10)]));
  assert.deepEqual([data.running.ticked, data.running.total, data.running.waiting], [1, 4, 2]);
  assert.equal(view(data).waiting,
    "2 files the AI left out wait for you: Leave out or Add each in the session's chat, under Passes. The pass completes once you decide.");
  assert.doesNotMatch(JSON.stringify(data), /vendor|notes/u, "the page lists no file");
  assert.equal(view(dataOf(await ledgerOf(t, FIRST_RUN, FIRST_LINES))).waiting, null, "a rule's leave-out waits for no one");
});

test("the data holds no round, catch-up, plan-check, request, transcript or agent text", async (t) => {
  const data = dataOf(await ledgerOf(t, FIRST_RUN, FIRST_LINES, [tick("src/a.js", 10)]));
  const text = JSON.stringify([data, view(data)]);
  for (const word of [/round/iu, /catch-up/iu, /plan check/iu, /39123e75/u, /request/iu, /transcript/iu, /agent/iu, /7f3a/u, /c0ffee1/u, /src\/a\.js/u]) {
    assert.equal(word.test(text), false, `${word} in ${text}`);
  }
});

test("a single pass's page shows the same for that pass alone; a run with no finding counts shows none", async (t) => {
  const ledger = await ledgerOf(t, FIRST_RUN, FIRST_LINES, [tick("src/a.js", 10)]);
  // A pass run on its own logs no run with Genesis: its status says none, so no finding or fix count is recorded.
  const data = passRunPageData({ run: "security-pass", status: { run: "security-pass", state: "none" }, listing: LISTING, ledger,
    now: new Date(GENERATED) });
  assert.deepEqual(data.passes, [{ id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null }]);
  assert.deepEqual([data.title, data.running.number, data.running.findings, data.running.fixes], ["Security pass", 1, null, null]);
  const shown = view(data);
  assert.equal(shown.headline, "Security pass");
  assert.deepEqual(shown.tiles, []);
  // Once Genesis records it done after its ledger started, it is done with its commit and date, and nothing runs.
  const doneListing = { passes: [{ ...LISTING.passes[1], lastRun: "2026-12-24T11:30:00Z", runs: [{ id: "since-last", commit: "d".repeat(40) }] }] };
  const done = passRunPageData({ run: "security-pass", status: { state: "none" }, listing: doneListing, ledger, now: new Date(GENERATED) });
  assert.deepEqual([done.passes[0].state, done.passes[0].commit, done.running], ["done", "ddddddd", null]);
  assert.equal(view(done).headline, "Security pass is done");
});

test("between passes, after the last pass and with no Master pass run logged", async (t) => {
  // The running pass's ledger is an earlier run's: started before this Master pass did, so nothing runs now.
  const earlier = await ledgerOf(t, { ...FIRST_RUN, start: "2026-12-23T08:00:00.000Z" }, FIRST_LINES);
  const between = dataOf(earlier);
  assert.equal(between.running, null);
  assert.deepEqual(between.passes.map((pass) => pass.state), ["done", "not-started", "not-started"]);
  assert.equal(view(between).headline, "1 of 3 passes done");
  assert.equal(view(between).lastRead, null);
  const allDone = { passes: LISTING.passes.map((pass) => ({ ...pass, lastRun: "2026-12-24T11:00:00Z", runs: [] })) };
  const finished = dataOf(earlier, { status: { ...STATUS, state: "finished" }, listing: allDone });
  assert.deepEqual(finished.passes.map((pass) => [pass.state, pass.commit]), [["done", null], ["done", null], ["done", null]]);
  assert.equal(view(finished).headline, "All 3 passes done");
  assert.equal(view(finished).passes[0].meta, "2026-12-24T11:00:00Z", "a done record with no commit shows its date");
  // No Master pass logged: nothing to show yet, and a listing Genesis can't give leaves every pass not done.
  const none = passRunPageData({ run: "master-pass", status: { state: "none" }, listing: null, ledger: null, now: new Date(GENERATED) });
  assert.deepEqual(none, { run: "master-pass", title: "Master pass", empty: true, generatedAt: GENERATED });
  assert.deepEqual(view(none), { empty: true, title: "Master pass", subtitle: `Updated ${GENERATED}` });
  assert.equal(passRunView(null).empty, true);
  assert.deepEqual(dataOf(null, { listing: null }).passes.map((pass) => pass.state), ["not-started", "not-started", "not-started"]);
});
