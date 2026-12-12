import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { EARLIER_GENESIS_IDENTITY_PASS, GENESIS_MASTER_PASS, GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS } from "../fixtures/genesisPasses.js";
import {
  PASS_INTERVALS,
  PASS_SNOOZE_DAYS,
  countSessionCommits,
  createProjectPasses,
  passRecommendation,
  readProjectPassRecords
} from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { recordFullTestSuitePass } from "../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js";

const execFileAsync = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-11-13T12:00:00.000Z");
const ago = (days) => new Date(START - days * DAY).toISOString();

async function temporaryDirectory(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

// A project whose Genesis list reports lastRuns[id] for each pass and, when its own Genesis runs no
// pass, unavailable as the reason, and whose session source answers every commit count with
// commits(since); Main chat's saved routing request is request. The project's full test suite last passed at
// fullTestSuitePassedAt, or never.
async function project(t, { lastRuns = {}, commits = () => 60, unavailable = null, request = null, connected = [], fullTestSuitePassedAt = "" } = {}) {
  const stateRoot = await temporaryDirectory(t, "v64-passes-");
  if (fullTestSuitePassedAt) await recordFullTestSuitePass(stateRoot, fullTestSuitePassedAt);
  const clock = { now: START };
  const counted = [];
  const listed = [];
  const store = { paths: (sessionId) => ({ sessionRoot: path.join(stateRoot, "sessions", sessionId), conversationsRoot: path.join(stateRoot, "sessions", sessionId, "conversations") }) };
  const metadata = request ? { assistant_routing_request: JSON.stringify(request) } : {};
  if (connected.length) {
    metadata.connected_copies = JSON.stringify(Object.fromEntries(connected.map((root) => [path.basename(root), {
      repository: `example/${path.basename(root)}`, branch: "main", path: root, baseCommit: "a".repeat(40), canonicalCommit: "a".repeat(40)
    }])));
  }
  const passes = createProjectPasses({
    sessionContext: async (sessionId) => ({ runtime: { stateRoot, store }, session: { sessionId, metadata } }),
    listPasses: async (options) => {
      listed.push(options);
      return {
        unavailable,
        passes: GENESIS_PASSES.map((pass) => ({
          ...pass, lastRun: lastRuns[pass.id] ?? null, ...(unavailable ? { unavailable, runs: [] } : {})
        })),
        master: { ...GENESIS_MASTER_PASS, ...(unavailable ? { unavailable, passes: [], runs: [] } : {}) }
      };
    },
    countCommits: async (_sourceRoot, since) => {
      counted.push(since);
      return commits(since);
    },
    now: () => clock.now
  });
  const read = async () => {
    const result = await passes.readSessionPasses("session-1");
    return { ...result, byId: Object.fromEntries(result.passes.map((pass) => [pass.id, pass])) };
  };
  return { clock, counted, listed, lastRuns, passes, read, stateRoot };
}

test("the Passes list is Genesis's passes, each with its last completed run from Genesis or none", async (t) => {
  const f = await project(t, { lastRuns: { "quality-pass": ago(3) }, commits: (since) => since ? 4 : 120 });
  const result = await f.read();
  assert.equal(result.ok, true);
  assert.deepEqual(result.passes.map(({ id, title, description, recommend }) => ({ id, title, description, recommend })),
    GENESIS_PASSES.map(({ id, title, description, recommend }) => ({ id, title, description, recommend })));
  assert.equal(result.byId["quality-pass"].lastRun, ago(3), "a pass that ran shows when");
  assert.equal(result.byId["quality-pass"].commitsSince, 4);
  assert.equal(result.byId.deslop.lastRun, null, "a pass that never ran shows none");
  assert.equal(result.byId.deslop.commitsSince, 120, "a pass that never ran counts the whole history");
  assert.deepEqual(f.counted.sort(), ["", ago(3)], "passes that last ran at the same time share one count");
  // The full test suite's last pass is one more time to count, shared with a pass's when it is the same time: a read
  // counts once per distinct time, never once per pass.
  const shared = await project(t, { lastRuns: { "quality-pass": ago(3) }, fullTestSuitePassedAt: ago(3) });
  await shared.read();
  assert.deepEqual(shared.counted.sort(), ["", ago(3)]);
  const own = await project(t, { lastRuns: { "quality-pass": ago(3) }, fullTestSuitePassedAt: ago(5) });
  await own.read();
  assert.deepEqual(own.counted.sort(), ["", ago(3), ago(5)].sort());
  // A session's source is its clone's own root, so Genesis takes it as the project root without asking Git.
  assert.deepEqual(f.listed, [{ projectRoot: "", connectedRoots: [], rootMode: "directory" }], "Genesis lists the passes for the session's source, which has no connected copies");
  assert.equal(result.unavailable, null, "the Genesis serving the project runs passes");
  assert.deepEqual(result.byId.deslop.runs, GENESIS_PASSES[0].runs, "each pass carries the runs Genesis offers");
  assert.deepEqual(result.master, { passes: GENESIS_MASTER_PASS.passes }, "Genesis's Master pass gives only the order several passes run in");
  assert.equal(result.plan, undefined, "a plan has no passes to list");
});

// The owner, 13 Dec 2026: a plan's end-of-plan Review and Deslop stay light and never count as a Review or Deslop pass,
// so the Passes list offers nothing that records one: a pass's mark moves only when the pass itself runs.
test("the Passes list offers no Mark done: a plan's Review and Deslop never count as a pass", async (t) => {
  const f = await project(t);
  const result = await f.read();
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result, "markDone"), false, "nothing to mark done");
  assert.deepEqual(Object.keys(f.passes).sort(), ["changePassRecommendation", "readSessionPasses"], "nothing records a pass");
});

test("the Passes list and a suggestion's Later give Genesis the session's connected copies, which a deep run is sized over too", async (t) => {
  const connected = ["/srv/projects/shop/sessions/active/session-1/connected/ui-kit", "/srv/projects/shop/sessions/active/session-1/connected/billing"];
  const f = await project(t, { connected });
  assert.equal((await f.read()).ok, true);
  assert.equal((await f.passes.changePassRecommendation("session-1", { passId: "deslop", action: "snooze" })).ok, true);
  // The list lists once; Later lists to check the pass, then for the list it answers with.
  assert.deepEqual(f.listed, [1, 2, 3].map(() => ({ projectRoot: "", connectedRoots: connected, rootMode: "directory" })));
});

test("a project whose own Genesis runs no pass lists its passes with Genesis's reason and suggests none of them", async (t) => {
  const reason = "This Genesis source (genesis-compiler 1.10.15) cannot run passes.";
  const f = await project(t, { unavailable: reason, commits: () => 500 });
  const result = await f.read();
  assert.equal(result.unavailable, reason);
  assert.ok(result.passes.every((pass) => pass.unavailable === reason && pass.runs.length === 0));
  assert.equal(result.recommendation, "full-test-suite",
    "every pass is due by its commits, but none can run; the full test suite, which needs no Genesis, is suggested");
});

test("the suggestion rule: a never-run or overdue pass, never-run first, then the most overdue for its interval", () => {
  const pass = (id, state) => ({ ...GENESIS_PASSES.find((entry) => entry.id === id),
    lastRun: null, commitsSince: 60, snoozedUntil: "", dismissed: false, ...state });
  // Genesis's periodic hint: Vibe64's interval for it is 21 days and 30 commits.
  assert.deepEqual(PASS_INTERVALS.periodic, { days: 21, commits: 30 });
  const suggested = (state) => passRecommendation([pass("quality-pass", state)], START)?.id || "";
  assert.equal(suggested({ lastRun: ago(20) }), "", "not yet overdue");
  assert.equal(suggested({ lastRun: ago(21) }), "quality-pass", "overdue");
  assert.equal(suggested({ lastRun: ago(40), commitsSince: 29 }), "", "overdue but barely changed");
  assert.equal(suggested({}), "quality-pass", "never run");
  assert.equal(suggested({ commitsSince: 29 }), "", "a pass that never ran waits for enough commits in all");
  assert.equal(suggested({ commitsSince: null }), "", "no suggestion without a commit count");
  assert.equal(suggested({ dismissed: true }), "");
  assert.equal(suggested({ snoozedUntil: ago(-1) }), "");
  assert.equal(suggested({ snoozedUntil: ago(1) }), "quality-pass", "a snooze that ended no longer hides it");
  assert.equal(suggested({ unavailable: "This Genesis source (genesis-compiler 1.10.21) has no Quality pass.", runs: [] }), "",
    "a pass the Genesis serving the project cannot run is never suggested");
  assert.equal(passRecommendation([{ ...pass("data-pass"), recommend: { when: "someday", hint: "" }, lastRun: ago(21) }], START)?.id,
    "data-pass", "a hint Vibe64 does not know is periodic");

  const due = (passes) => passRecommendation(passes, START)?.id || "";
  // Deslop's after-change interval is 7 days and the data pass's periodic one 21: 28 days is four Deslop intervals, 42 two data ones.
  assert.equal(due([pass("data-pass", { lastRun: ago(42) }), pass("deslop", { lastRun: ago(28) })]), "deslop", "the most overdue");
  assert.equal(due([pass("deslop", { lastRun: ago(70) }), pass("ux-pass")]), "ux-pass",
    "a pass that never ran comes before an overdue one");
  assert.equal(due([pass("ui-pass"), pass("quality-pass")]), "ui-pass", "passes that never ran keep Genesis's order");
  assert.equal(due([pass("deslop", { lastRun: ago(1) })]), "", "nothing due, nothing suggested");
});

test("a pass Genesis runs only when a person names it is never suggested, however long the app has waited", () => {
  // The UI masterclass pass and the Visual identity, which Genesis recommends on request, and the Visual identity as a
  // Genesis up to 1.10.41 lists it, once a first working version exists: Vibe64 has no interval for that hint.
  const identity = GENESIS_PASSES.find(({ id }) => id === "identity-pass");
  assert.equal(identity.recommend.when, "on-request");
  assert.equal(Object.hasOwn(PASS_INTERVALS, "first-version"), false);
  for (const named of [GENESIS_UI_MASTERCLASS_PASS, identity, EARLIER_GENESIS_IDENTITY_PASS]) {
    const waiting = (state) => ({ ...named, commitsSince: 400, snoozedUntil: "", dismissed: false, ...state });
    assert.equal(passRecommendation([waiting()], START), null, `${named.recommend.when}: never completed, with 400 commits`);
    assert.equal(passRecommendation([waiting({ lastRun: ago(400) })], START), null, `${named.recommend.when}: last completed 400 days ago`);
    const deslop = { ...GENESIS_PASSES.find(({ id }) => id === "deslop"), lastRun: ago(70), commitsSince: 60, snoozedUntil: "", dismissed: false };
    assert.equal(passRecommendation([waiting(), deslop], START)?.id, "deslop", "the passes due beside it are suggested as before");
  }
});

test("Later hides a suggestion for a week and Dismiss until the pass completes again", async (t) => {
  // Every other pass ran a day ago, and the app has not changed since.
  const f = await project(t, {
    lastRuns: Object.fromEntries(GENESIS_PASSES.filter(({ id }) => id !== "deslop").map(({ id }) => [id, ago(1)])),
    commits: (since) => since ? 0 : 60,
    fullTestSuitePassedAt: ago(1)
  });
  assert.equal((await f.read()).recommendation, "deslop", "the one pass that never ran");

  const snoozed = await f.passes.changePassRecommendation("session-1", { passId: "deslop", action: "snooze" });
  assert.equal(snoozed.recommendation, "");
  assert.equal(snoozed.passes[0].snoozedUntil, new Date(START + PASS_SNOOZE_DAYS * DAY).toISOString());
  f.clock.now = START + PASS_SNOOZE_DAYS * DAY - 1;
  assert.equal((await f.read()).recommendation, "");
  f.clock.now = START + PASS_SNOOZE_DAYS * DAY;
  assert.equal((await f.read()).recommendation, "deslop", "the snooze is over");

  const dismissed = await f.passes.changePassRecommendation("session-1", { passId: "deslop", action: "dismiss" });
  assert.equal(dismissed.recommendation, "");
  assert.equal(dismissed.passes[0].dismissed, true);
  f.clock.now += 365 * DAY;
  const later = await f.read();
  assert.equal(later.byId.deslop.dismissed, true, "a dismissed suggestion stays hidden");
  assert.notEqual(later.recommendation, "deslop");

  // Genesis records Deslop's next completed run: the dismissal ends, and the pass waits for its interval.
  f.lastRuns.deslop = new Date(f.clock.now).toISOString();
  const ran = await f.read();
  assert.equal(ran.byId.deslop.dismissed, false);
  assert.notEqual(ran.recommendation, "deslop");
  const stored = JSON.parse(await readFile(path.join(f.stateRoot, "settings", "pass-suggestions.json"), "utf8"));
  assert.deepEqual(Object.keys(stored.passes.deslop).sort(), ["dismissedAt", "snoozedUntil"], "Vibe64 keeps no run times");

  const refused = await f.passes.changePassRecommendation("session-1", { passId: "no-such-pass", action: "snooze" });
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /vibe64_project_pass_unknown/u);
});

// Every Genesis pass completed a day ago with no commits since, so only the full test suite can be due; it last passed
// at passedAt (never when empty), and commits(since) answers its count.
function suiteProject(t, { passedAt = "", commits, lastRuns = {} } = {}) {
  return project(t, {
    lastRuns: { ...Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, ago(1)])), ...lastRuns },
    commits: (since) => since === ago(1) ? 0 : commits(since),
    fullTestSuitePassedAt: passedAt
  });
}

test("the full test suite is due 7 days and 20 commits after it last passed, not before either", async (t) => {
  const due = async (days, count) => (await (await suiteProject(t, { passedAt: ago(days), commits: () => count })).read()).recommendation;
  assert.equal(await due(7, 20), "full-test-suite");
  assert.equal(await due(6, 400), "", "not 7 days yet");
  assert.equal(await due(30, 19), "", "not 20 commits yet");
  const f = await suiteProject(t, { passedAt: ago(7), commits: (since) => since === ago(7) ? 20 : 500 });
  const result = await f.read();
  assert.deepEqual(result.fullTestSuite, { lastPassedAt: ago(7), commitsSince: 20, snoozedUntil: "", dismissed: false });
  assert.equal(result.passes.some(({ id }) => id === "full-test-suite"), false, "it is not one of Genesis's passes");
});

test("a full test suite never recorded passing is due at 20 commits in all, before an overdue Genesis pass", async (t) => {
  const read = async (count) => (await (await suiteProject(t, {
    lastRuns: { deslop: ago(70) }, commits: (since) => since === ago(70) ? 60 : count
  })).read());
  const due = await read(20);
  assert.equal(due.recommendation, "full-test-suite");
  assert.deepEqual(due.fullTestSuite, { lastPassedAt: null, commitsSince: 20, snoozedUntil: "", dismissed: false });
  assert.equal((await read(19)).recommendation, "deslop", "too few commits in all: the overdue pass is suggested");
});

test("the full test suite competes fairly with an overdue Genesis pass: the most overdue for its interval is suggested", async (t) => {
  // Both take the after-change interval (7 days): Deslop four intervals overdue.
  const due = async (passedAt) => (await (await suiteProject(t, { passedAt, lastRuns: { deslop: ago(28) }, commits: () => 60 })).read()).recommendation;
  assert.equal(await due(ago(14)), "deslop");
  assert.equal(await due(ago(35)), "full-test-suite");
});

test("Later hides the full test suite's reminder for a week, and Dismiss until the suite passes again", async (t) => {
  const f = await suiteProject(t, { passedAt: ago(10), commits: () => 60 });
  assert.equal((await f.read()).recommendation, "full-test-suite");
  const snoozed = await f.passes.changePassRecommendation("session-1", { passId: "full-test-suite", action: "snooze" });
  assert.equal(snoozed.ok, true);
  assert.equal(snoozed.recommendation, "");
  assert.equal(snoozed.fullTestSuite.snoozedUntil, new Date(START + PASS_SNOOZE_DAYS * DAY).toISOString());
  f.clock.now = START + PASS_SNOOZE_DAYS * DAY;
  assert.equal((await f.read()).recommendation, "full-test-suite", "the snooze is over");

  const dismissed = await f.passes.changePassRecommendation("session-1", { passId: "full-test-suite", action: "dismiss" });
  assert.equal(dismissed.recommendation, "");
  assert.equal(dismissed.fullTestSuite.dismissed, true);
  f.clock.now += 365 * DAY;
  assert.equal((await f.read()).fullTestSuite.dismissed, true, "a dismissed reminder stays hidden");
  const stored = JSON.parse(await readFile(path.join(f.stateRoot, "settings", "pass-suggestions.json"), "utf8"));
  assert.deepEqual(Object.keys(stored.passes["full-test-suite"]).sort(), ["dismissedAt", "snoozedUntil"]);

  // A newer pass ends the dismissal.
  await recordFullTestSuitePass(f.stateRoot, new Date(f.clock.now).toISOString());
  const passed = await f.read();
  assert.equal(passed.fullTestSuite.dismissed, false);
  assert.equal(passed.fullTestSuite.lastPassedAt, new Date(f.clock.now).toISOString());
});

test("stored suggestion records keep only their times, and unreadable ones are refused with a code", async (t) => {
  const stateRoot = await temporaryDirectory(t, "v64-pass-records-");
  assert.deepEqual(await readProjectPassRecords(stateRoot), {});
  const file = path.join(stateRoot, "settings", "pass-suggestions.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ passes: { "data-pass": { dismissedAt: ago(1), snoozedUntil: "not a time", extra: "dropped" } } }));
  assert.deepEqual(await readProjectPassRecords(stateRoot), { "data-pass": { dismissedAt: ago(1) } });
  await writeFile(file, "{");
  await assert.rejects(readProjectPassRecords(stateRoot), { code: "vibe64_project_passes_invalid" });
});

test("commits are counted in the session source's history, all of them or only those since a time", async (t) => {
  const source = await temporaryDirectory(t, "v64-pass-commits-");
  const git = (args) => execFileAsync("git", args, { cwd: source });
  await git(["init", "--initial-branch=main"]);
  await git(["config", "user.name", "Vibe64 Test"]);
  await git(["config", "user.email", "vibe64@example.test"]);
  for (const text of ["one", "two"]) {
    await writeFile(path.join(source, "app.txt"), `${text}\n`);
    await git(["add", "app.txt"]);
    await git(["commit", "-m", text]);
  }
  assert.equal(await countSessionCommits(source), 2);
  assert.equal(await countSessionCommits(source, new Date(Date.now() + DAY).toISOString()), 0);
  assert.equal(await countSessionCommits(""), null, "a session without source has no count");
  assert.equal(await countSessionCommits(await temporaryDirectory(t, "v64-pass-not-git-")), null);
});
