import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { passRunPageData } from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// The Master pass page, simple (the owner's request, 24 Dec 2026): which pass runs (N of M, by name), each pass's state
// (done with its done commit and date, running, not started), and for the running pass its step (N of 6), one bar of
// files ticked of those to read, its findings found and fixed, and the time since it started while no file is read,
// flagged after 3 hours; nothing else. The data comes straight from Genesis's pass status of the session's open run
// (genesisPassRun.js `status`: its run, step, ledger counts, waiting files and findings), Genesis's pass record (its
// listing's last completed run and done commit) and Genesis's run status (a Master pass's passes); the view
// (passRunPage/view.js) runs here as the page runs it, in a sandbox.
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
// request, a plan check's words, and the run log's own finding and fix counts, which Genesis's pass status replaces.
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
      runs: [{ kind: "full", endedAt: null, findings: 50, fixes: 30, itemsDone: 1, itemsTotal: 4 }], questions: [] },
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

// Genesis's pass status of the session's open Security pass run, with what the page must never show: the request, the
// unread and waiting files' names, a waiting file's reason, and a finding's summary, files and tests.
const finding = (n, state) => ({ n, summary: `Finding ${n} in src/a.js`, files: ["src/a.js"], tests: ["tests/a.test.js"], state });
const FINDINGS = [finding(1, "proven"), finding(2, "proven"), finding(3, "proven"), finding(4, "open"), finding(5, "dismissed")];
function passStatusOf({ ticked = 2, unread = ["src/b.js", "src/d.js"], waiting = [], findings = FINDINGS,
  step = { n: 3, of: 6, name: "fixed" }, startedAt = SECURITY_START, pass = "security-pass" } = {}) {
  return {
    run: { schema: "genesis.pass.v1", runId: `${pass}-20261224T100000Z`, pass, title: "Security pass", scope: { kind: "whole" },
      startCommit: "b".repeat(40), startedAt, request: "Security pass the whole app.", queueId: null },
    step,
    steps: [{ step: "started", at: startedAt, by: "host:vibe64", evidence: {} }],
    ledger: { total: ticked + unread.length + waiting.length + 1, ticked, leftOut: [{ path: "package-lock.json", reason: "lockfile" }], waiting, unread, unreadCount: unread.length },
    findings,
    queue: null
  };
}

const dataOf = (passStatus, fields = {}) => passRunPageData({ run: "master-pass", status: STATUS, listing: LISTING, passStatus,
  now: new Date(GENERATED), ...fields });
const view = (data, minutesAfterGenerated = 0) => passRunView(data, { now: Date.parse(GENERATED) + minutesAfterGenerated * MINUTE });

test("a Master pass's data: pass N of M by name, each pass's state, and the running pass's step and counts from Genesis's status", () => {
  const data = dataOf(passStatusOf());
  assert.deepEqual(data, {
    run: "master-pass",
    title: "Master pass",
    passes: [
      { id: "review", title: "Review", state: "done", commit: "abc1234", doneAt: "2026-12-24T09:40:00Z" },
      { id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null },
      // Done in an earlier run only: this run hasn't started it.
      { id: "speed-pass", title: "Speed pass", state: "not-started", commit: null, doneAt: null }
    ],
    // Files to read are those ticked and those still unread; findings found are Genesis's, fixed its proven ones.
    running: { id: "security-pass", title: "Security pass", number: 2, of: 3, step: { n: 3, of: 6, name: "fixed" },
      ticked: 2, total: 4, waiting: 0, findings: 5, fixes: 3, start: SECURITY_START },
    generatedAt: GENERATED
  });
  const shown = view(data);
  assert.equal(shown.headline, "Pass 2 of 3: Security pass");
  assert.equal(shown.step, "Step 3 of 6: Fixed");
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
  // A step Genesis doesn't name shows none.
  assert.equal(view(dataOf(passStatusOf({ step: null }))).step, null);
});

test("with no file read yet the time since the pass started is flagged with words once 3 hours pass; every file read says so", () => {
  // The pass started at 10:00 and the page was sent at 12:00; the reader's clock moves on without a new send.
  const unread = dataOf(passStatusOf({ ticked: 0 }));
  assert.deepEqual(view(unread, 72).lastRead, { stalled: true, text: "No file read for 3 h 12 min" });
  assert.deepEqual(view(unread, 0).lastRead, { stalled: false, text: "No file read yet, 2 h 0 min since the pass started" });
  // Genesis's status keeps no tick times, so once files are read the page says nothing of when.
  assert.equal(view(dataOf(passStatusOf()), 600).lastRead, null);
  const all = dataOf(passStatusOf({ ticked: 4, unread: [] }));
  assert.deepEqual(view(all, 600).lastRead, { stalled: false, text: "Every file read" });
  assert.equal(view(all).progress.percent, 100);
});

// Security pass, 24 Dec 2026 (the owner's decision 34): a file the AI asked to leave out waits for the person, whose
// Leave out or Add is in the session chat's Passes; the page says how many and where, never which (it lists no file)
// and never with a button of its own. What a declared rule left out waits for no one.
test("files waiting for the person: the page counts them and sends the person to Passes", () => {
  const waiting = [{ path: "vendor/big.js", reason: "vendored" }, { path: "notes.md", reason: "notes" }];
  const data = dataOf(passStatusOf({ ticked: 1, unread: ["src/b.js", "src/c.js", "src/d.js"], waiting }));
  assert.deepEqual([data.running.ticked, data.running.total, data.running.waiting], [1, 4, 2]);
  assert.equal(view(data).waiting,
    "2 files the AI left out wait for you: Leave out or Add each in the session's chat, under Passes. The pass completes once you decide.");
  assert.doesNotMatch(JSON.stringify(data), /vendor|notes/u, "the page lists no file");
  assert.equal(view(dataOf(passStatusOf())).waiting, null, "a rule's leave-out waits for no one");
});

test("the data holds no round, catch-up, plan-check, request, file, finding or run-log text", () => {
  const data = dataOf(passStatusOf({ waiting: [{ path: "vendor/big.js", reason: "vendored" }] }));
  const text = JSON.stringify([data, view(data)]);
  for (const word of [/round/iu, /catch-up/iu, /plan check/iu, /39123e75/u, /request/iu, /c0ffee1/u, /src\//u, /tests\//u,
    /Finding \d/u, /vendored/u, /20261224T/u]) {
    assert.equal(word.test(text), false, `${word} in ${text}`);
  }
});

test("a single pass's page shows the same for that pass alone; a status without findings shows no finding counts", () => {
  const passStatus = passStatusOf({ findings: null });
  // A pass run on its own logs no Master pass run with Genesis: its run status says none.
  const data = passRunPageData({ run: "security-pass", status: { run: "security-pass", state: "none" }, listing: LISTING, passStatus,
    now: new Date(GENERATED) });
  assert.deepEqual(data.passes, [{ id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null }]);
  assert.deepEqual([data.title, data.running.number, data.running.step, data.running.findings, data.running.fixes],
    ["Security pass", 1, { n: 3, of: 6, name: "fixed" }, null, null]);
  const shown = view(data);
  assert.equal(shown.headline, "Security pass");
  assert.deepEqual(shown.tiles, []);
  // Once Genesis records it done after its open run started, it is done with its commit and date, and nothing runs.
  const doneListing = { passes: [{ ...LISTING.passes[1], lastRun: "2026-12-24T11:30:00Z", runs: [{ id: "since-last", commit: "d".repeat(40) }] }] };
  const done = passRunPageData({ run: "security-pass", status: { state: "none" }, listing: doneListing, passStatus, now: new Date(GENERATED) });
  assert.deepEqual([done.passes[0].state, done.passes[0].commit, done.running], ["done", "ddddddd", null]);
  assert.equal(view(done).headline, "Security pass is done");
});

test("between passes, after the last pass and with no Master pass run logged", () => {
  // The open run started before this Master pass did: an earlier run's, so nothing runs now.
  const earlier = passStatusOf({ startedAt: "2026-12-23T08:00:00.000Z" });
  const between = dataOf(earlier);
  assert.equal(between.running, null);
  assert.deepEqual(between.passes.map((pass) => pass.state), ["done", "not-started", "not-started"]);
  assert.equal(view(between).headline, "1 of 3 passes done");
  assert.equal(view(between).lastRead, null);
  // An open run of a pass this Master pass doesn't name runs nothing here.
  assert.equal(dataOf(passStatusOf({ pass: "data-pass" })).running, null);
  const allDone = { passes: LISTING.passes.map((pass) => ({ ...pass, lastRun: "2026-12-24T11:00:00Z", runs: [] })) };
  const finished = dataOf(earlier, { status: { ...STATUS, state: "finished" }, listing: allDone });
  assert.deepEqual(finished.passes.map((pass) => [pass.state, pass.commit]), [["done", null], ["done", null], ["done", null]]);
  assert.equal(view(finished).headline, "All 3 passes done");
  assert.equal(view(finished).passes[0].meta, "2026-12-24T11:00:00Z", "a done record with no commit shows its date");
  // No Master pass logged: nothing to show yet, and a listing Genesis can't give leaves every pass not done.
  const none = passRunPageData({ run: "master-pass", status: { state: "none" }, listing: null, passStatus: null, now: new Date(GENERATED) });
  assert.deepEqual(none, { run: "master-pass", title: "Master pass", empty: true, generatedAt: GENERATED });
  assert.deepEqual(view(none), { empty: true, title: "Master pass", subtitle: `Updated ${GENERATED}` });
  assert.equal(passRunView(null).empty, true);
  assert.deepEqual(dataOf(null, { listing: null }).passes.map((pass) => pass.state), ["not-started", "not-started", "not-started"]);
});

// Passes out of plans, 26 Dec 2026: the running pass's place is Genesis's own step (its pass status's
// `step: { n, of: 6, name }`), shown as "Step N of 6" with the marker's name; the bar of files read stays, from the same
// status's ledger counts.
test("the running pass shows Genesis's step: Step N of 6 and its marker's name, beside the files read", () => {
  const running = { id: "security-pass", title: "Security pass", number: 1, of: 1, unit: "files", ticked: 4, total: 4, waiting: 0,
    findings: 2, fixes: 1, start: SECURITY_START, lastTickAt: at(SECURITY_START, 30) };
  const data = (step) => ({ run: "security-pass", title: "Security pass", generatedAt: GENERATED,
    passes: [{ id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null }], running: { ...running, step } });
  assert.equal(view(data({ n: 3, of: 6, name: "fixed" })).step, "Step 3 of 6: Fixed");
  assert.equal(view(data({ n: 2, of: 6, name: "read" })).step, "Step 2 of 6: Read");
  assert.deepEqual(view(data({ n: 3, of: 6, name: "fixed" })).progress, { percent: 100, label: "4 of 4 files read" });
  // A marker this page doesn't know shows as Genesis names it; a status with no step, or a broken one, shows none.
  assert.equal(view(data({ n: 4, of: 7, name: "checked twice" })).step, "Step 4 of 7: Checked twice");
  assert.equal(view(data(undefined)).step, null);
  assert.equal(view(data({ n: 9, of: 6, name: "read" })).step, null);
  assert.equal(view(data({ n: 2, of: 6, name: "" })).step, null);
});
