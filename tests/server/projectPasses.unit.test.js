import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import process from "node:process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

import {
  EARLIER_GENESIS_IDENTITY_PASS,
  GENESIS_MASTER_PASS,
  GENESIS_PASSES,
  GENESIS_UI_MASTERCLASS_PASS,
  deepPassRuns
} from "../fixtures/genesisPasses.js";
import {
  PASS_INTERVALS,
  PASS_SNOOZE_DAYS,
  countChangedFiles,
  countSessionCommits,
  createProjectPasses,
  passRecommendation,
  readProjectPassRecords
} from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { recordFullTestSuitePass } from "../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js";

// No pass run is open: Genesis's pass status (genesisPassRun.js) answers none, and the real Genesis is never run here.
const NO_PASS_RUN = Object.freeze({ status: async () => ({ run: null, queue: null }) });

const execFileAsync = promisify(execFile);
// The Git these tests run reads no configuration of the machine (a signing, hooks or template setting would change
// what it does) and only the repository's own settings the tests give it.
const GIT_ENV = Object.freeze({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const runGit = (args, cwd) => execFileAsync("git", args, { cwd, env: GIT_ENV });
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-11-13T12:00:00.000Z");
const ago = (days) => new Date(START - days * DAY).toISOString();
// The commit a pass's last completed run at a time started from, as Genesis's since-last run names it: passes that
// completed at the same time started from the same commit.
const commitOf = (time) => createHash("sha1").update(time).digest("hex").slice(0, 7);

async function temporaryDirectory(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

// A project whose Genesis list reports lastRuns[id] for each pass, with the runs of the Genesis where every pass reads
// every file: a completed pass's since-last run starts from sinceCommits[id], or commitOf(its lastRun), and a pass whose
// sinceCommits[id] is null has none (a record with only a time, or a commit no longer in HEAD's history). When its own
// Genesis runs no pass, unavailable is the reason. Its session source answers every file count with files(commit) ("" for
// every file in HEAD) and every commit count with commits(since); Main chat's saved routing request is request. The
// project's full test suite last passed at fullTestSuitePassedAt, or never.
async function project(t, {
  lastRuns = {}, sinceCommits = {}, files = () => 60, commits = () => 60, unavailable = null, request = null, connected = [],
  fullTestSuitePassedAt = ""
} = {}) {
  const stateRoot = await temporaryDirectory(t, "v64-passes-");
  if (fullTestSuitePassedAt) await recordFullTestSuitePass(stateRoot, fullTestSuitePassedAt);
  const clock = { now: START };
  const counted = [];
  const countedFiles = [];
  const listed = [];
  const store = { paths: (sessionId) => ({ sessionRoot: path.join(stateRoot, "sessions", sessionId), conversationsRoot: path.join(stateRoot, "sessions", sessionId, "conversations") }) };
  const metadata = request ? { assistant_routing_request: JSON.stringify(request) } : {};
  if (connected.length) {
    metadata.connected_copies = JSON.stringify(Object.fromEntries(connected.map((root) => [path.basename(root), {
      repository: `example/${path.basename(root)}`, branch: "main", path: root, baseCommit: "a".repeat(40), canonicalCommit: "a".repeat(40)
    }])));
  }
  const passes = createProjectPasses({
    passRun: NO_PASS_RUN,
    sessionContext: async (sessionId) => ({ runtime: { stateRoot, store }, session: { sessionId, metadata } }),
    listPasses: async (options) => {
      listed.push(options);
      return {
        unavailable,
        passes: GENESIS_PASSES.map((pass) => {
          const lastRun = lastRuns[pass.id] ?? null;
          const commit = Object.hasOwn(sinceCommits, pass.id) ? sinceCommits[pass.id] : lastRun && commitOf(lastRun);
          return { ...pass, lastRun, runs: unavailable ? [] : deepPassRuns(pass, commit ? { commit, commitsSince: 3 } : null),
            ...(unavailable ? { unavailable } : {}) };
        }),
        master: { ...GENESIS_MASTER_PASS, ...(unavailable ? { unavailable, passes: [], runs: [] } : {}) }
      };
    },
    countCommits: async (_sourceRoot, since) => {
      counted.push(since);
      return commits(since);
    },
    countFiles: async (_sourceRoot, commit) => {
      countedFiles.push(commit);
      return files(commit);
    },
    now: () => clock.now
  });
  const read = async () => {
    const result = await passes.readSessionPasses("session-1");
    return { ...result, byId: Object.fromEntries(result.passes.map((pass) => [pass.id, pass])) };
  };
  return { clock, counted, countedFiles, listed, lastRuns, passes, read, stateRoot };
}

test("the Passes list is Genesis's passes, each with its last completed run from Genesis or none", async (t) => {
  const f = await project(t, { lastRuns: { "quality-pass": ago(3) }, files: (commit) => commit ? 4 : 120 });
  const result = await f.read();
  assert.equal(result.ok, true);
  assert.deepEqual(result.passes.map(({ id, title, description, recommend }) => ({ id, title, description, recommend })),
    GENESIS_PASSES.map(({ id, title, description, recommend }) => ({ id, title, description, recommend })));
  assert.equal(result.byId["quality-pass"].lastRun, ago(3), "a pass that ran shows when");
  assert.equal(result.byId["quality-pass"].filesSince, 4, "the files changed since its since-last run's commit");
  assert.equal(result.byId.deslop.lastRun, null, "a pass that never ran shows none");
  assert.equal(result.byId.deslop.filesSince, 120, "a pass that never ran counts every file in HEAD");
  assert.equal(Object.hasOwn(result.byId.deslop, "commitsSince"), false, "a pass counts files, never commits");
  assert.deepEqual(f.countedFiles.sort(), ["", commitOf(ago(3))].sort(), "one count of HEAD's files, which every pass never completed shares");
  assert.deepEqual(f.counted, [""], "the full test suite, never passed, counts every commit");
  // One count per distinct commit, never one per pass: passes that started from the same commit share it. The full test
  // suite's last pass is a time, which it counts commits since on its own.
  const shared = await project(t, { lastRuns: { "quality-pass": ago(3), "data-pass": ago(3), "ux-pass": ago(5) }, fullTestSuitePassedAt: ago(3) });
  await shared.read();
  assert.deepEqual(shared.countedFiles.sort(), ["", commitOf(ago(3)), commitOf(ago(5))].sort());
  assert.deepEqual(shared.counted, [ago(3)]);
  // A session's source is its clone's own root, so Genesis takes it as the project root without asking Git.
  assert.deepEqual(f.listed, [{ projectRoot: "", connectedRoots: [], rootMode: "directory" }], "Genesis lists the passes for the session's source, which has no connected copies");
  assert.equal(result.unavailable, null, "the Genesis serving the project runs passes");
  assert.deepEqual(result.byId.deslop.runs, deepPassRuns(GENESIS_PASSES[0]), "each pass carries the runs Genesis offers");
  assert.deepEqual(result.byId["quality-pass"].runs.map(({ id }) => id), ["whole", "since-last"]);
  // Genesis's Master pass gives the order several passes run in, and its runs, which Run sends when every pass is
  // selected (it gave only the order before the person could start a Master pass from Passes, 23 Dec 2026).
  assert.deepEqual(result.master, { ...GENESIS_MASTER_PASS }, "Genesis's Master pass, with its order and its runs");
  assert.equal(result.plan, undefined, "a plan has no passes to list");
});

// The owner, 13 Dec 2026: a plan's end-of-plan Review and Deslop stay light and never count as a Review or Deslop pass,
// so the Passes list offers nothing that records one: a pass's mark moves only when the pass itself runs.
test("the Passes list offers no Mark done: a plan's Review and Deslop never count as a pass", async (t) => {
  const f = await project(t);
  const result = await f.read();
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result, "markDone"), false, "nothing to mark done");
  assert.deepEqual(Object.keys(f.passes).sort(), ["abandonPassRun", "changePassRecommendation", "decidePassFiles", "readSessionPasses"], "nothing records a pass");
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
  const f = await project(t, { unavailable: reason, files: () => 500, commits: () => 500 });
  const result = await f.read();
  assert.equal(result.unavailable, reason);
  assert.ok(result.passes.every((pass) => pass.unavailable === reason && pass.runs.length === 0));
  assert.equal(result.recommendation, "full-test-suite",
    "every pass is due by its files, but none can run; the full test suite, which needs no Genesis, is suggested");
});

// The owner, 13 Dec 2026: every Save folds a session's work into one commit, so a pass that changed 2,150 files counted
// as 1 commit ("6 commits since" while about 1,900 files had changed). A pass counts the files changed since the commit
// its last completed run started from, as Genesis's since-last run names it.
async function changedSource(t) {
  const root = await temporaryDirectory(t, "v64-pass-files-");
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  const git = async (args) => (await runGit(args, source)).stdout.trim();
  await git(["init", "--initial-branch=main"]);
  await git(["config", "user.name", "Vibe64 Test"]);
  await git(["config", "user.email", "vibe64@example.test"]);
  await writeFile(path.join(source, "app.txt"), "one\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "The app"]);
  const start = await git(["rev-parse", "--short", "HEAD"]);
  // One saved session's work: forty files in one commit.
  for (let index = 0; index < 40; index += 1) await writeFile(path.join(source, "src", `part-${index}.js`), `export default ${index};\n`);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "One Save of a session's work"]);
  const head = await git(["rev-parse", "--short", "HEAD"]);
  return { root, source, start, head };
}

// A session on a real source whose Genesis list is `passes` (each pass's lastRun and runs), as listPasses gives it.
function sourcePasses({ root, source }, passes) {
  return createProjectPasses({
    passRun: NO_PASS_RUN,
    sessionContext: async (sessionId) => ({
      runtime: { stateRoot: path.join(root, "state") },
      session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } }
    }),
    listPasses: async () => ({ unavailable: null, passes, master: GENESIS_MASTER_PASS }),
    now: () => START
  });
}

test("a pass counts the files changed since its since-last run's commit: one Save that changed forty files is forty, not 1", async (t) => {
  const repository = await changedSource(t);
  const { start, head } = repository;
  // The Quality pass last completed 25 days ago from the app's first commit; every other pass a day ago, from HEAD.
  const passes = GENESIS_PASSES.map((pass) => {
    const [lastRun, commit] = pass.id === "quality-pass" ? [ago(25), start] : [ago(1), head];
    return { ...pass, lastRun, runs: deepPassRuns(pass, { commit, commitsSince: pass.id === "quality-pass" ? 1 : 0 }) };
  });
  const result = await sourcePasses(repository, passes).readSessionPasses("session-1");
  assert.equal(result.ok, true, JSON.stringify(result));
  const byId = Object.fromEntries(result.passes.map((pass) => [pass.id, pass]));
  assert.equal(byId["quality-pass"].filesSince, 40, "every file the one commit changed");
  assert.ok(result.passes.every(({ id, filesSince }) => id === "quality-pass" || filesSince === 0), "nothing changed since HEAD");
  assert.equal(result.recommendation, "quality-pass", "overdue, with 40 files changed against its 30");
});

test("a pass never completed counts every file in HEAD, however few commits hold them", async (t) => {
  const repository = await changedSource(t);
  const passes = GENESIS_PASSES.map((pass) => ({
    ...pass, lastRun: pass.id === "data-pass" ? null : ago(1),
    runs: deepPassRuns(pass, pass.id === "data-pass" ? null : { commit: repository.head, commitsSince: 0 })
  }));
  const result = await sourcePasses(repository, passes).readSessionPasses("session-1");
  assert.equal(result.ok, true, JSON.stringify(result));
  const data = result.passes.find(({ id }) => id === "data-pass");
  assert.deepEqual([data.lastRun, data.filesSince], [null, 41], "the app's 41 files, in 2 commits");
  assert.equal(result.recommendation, "data-pass", "41 files in all reach its 30");
});

test("a pass whose record names no commit to count from shows no count, never a guessed one, and is never suggested on files", async (t) => {
  // The Quality pass completed 400 days ago, but Genesis offers no since-last run: its record has only a time, or its
  // commit left HEAD's history. Every other pass completed a day ago with nothing changed since.
  const f = await project(t, {
    lastRuns: Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, id === "quality-pass" ? ago(400) : ago(1)])),
    sinceCommits: { "quality-pass": null },
    files: (commit) => commit ? 0 : 500,
    fullTestSuitePassedAt: ago(1),
    // 500 commits since its time: a count guessed from it would make the pass due.
    commits: (since) => since === ago(400) ? 500 : 0
  });
  const result = await f.read();
  assert.equal(result.byId["quality-pass"].lastRun, ago(400), "it shows when it last completed");
  assert.equal(result.byId["quality-pass"].filesSince, null, "and no count");
  assert.ok(!f.countedFiles.includes(""), "never HEAD's files in its place");
  assert.equal(result.recommendation, "", "with no count it is never due");
});

test("the suggestion rule: a never-run or overdue pass, never-run first, then the most overdue for its interval", () => {
  const pass = (id, state) => ({ ...GENESIS_PASSES.find((entry) => entry.id === id),
    lastRun: null, changes: 60, snoozedUntil: "", dismissed: false, ...state });
  // Genesis's periodic hint: Vibe64's interval for it is 21 days and 30 changes (a pass's files, the suite's commits).
  assert.deepEqual(PASS_INTERVALS.periodic, { days: 21, changes: 30 });
  assert.deepEqual(PASS_INTERVALS["after-change"], { days: 7, changes: 20 });
  const suggested = (state) => passRecommendation([pass("quality-pass", state)], START)?.id || "";
  assert.equal(suggested({ lastRun: ago(20) }), "", "not yet overdue");
  assert.equal(suggested({ lastRun: ago(21) }), "quality-pass", "overdue");
  assert.equal(suggested({ lastRun: ago(40), changes: 29 }), "", "overdue but barely changed");
  assert.equal(suggested({}), "quality-pass", "never run");
  assert.equal(suggested({ changes: 29 }), "", "a pass that never ran waits for enough changes in all");
  assert.equal(suggested({ changes: null }), "", "no suggestion without a count");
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

test("of the passes due, the one suggested is the first in the Master pass's order, as Genesis gives it", async (t) => {
  const pass = (id, state) => ({ ...GENESIS_PASSES.find((entry) => entry.id === id),
    lastRun: null, changes: 60, snoozedUntil: "", dismissed: false, ...state });
  const order = GENESIS_MASTER_PASS.passes;
  const due = (passes, given = order) => passRecommendation(passes, START, given)?.id || "";
  assert.equal(due([pass("quality-pass", { lastRun: ago(25) }), pass("security-pass", { lastRun: ago(25) })]), "security-pass",
    "Security comes before Quality in the order, though Genesis lists Quality first");
  assert.equal(due([pass("deslop", { lastRun: ago(70) }), pass("data-pass", { lastRun: ago(21) })]), "data-pass",
    "the first due in the order, however much more overdue a later one is");
  assert.equal(due([pass("ux-pass"), pass("security-pass", { lastRun: ago(30) })]), "security-pass",
    "the first due in the order, though a later one never ran");
  assert.equal(due([pass("security-pass", { lastRun: ago(1) }), pass("quality-pass", { lastRun: ago(25) })]), "quality-pass",
    "a pass earlier in the order that is not due is passed over");
  assert.equal(due([pass("security-pass", { lastRun: ago(25) }), pass("quality-pass", { lastRun: ago(25) })], ["quality-pass", "security-pass"]),
    "quality-pass", "the order is Genesis's, not one of Vibe64's own");

  // The Passes list takes the order from Genesis's Master pass: every other pass completed a day ago with nothing since,
  // and Quality and Security 25 days ago with 60 files since.
  const f = await project(t, {
    lastRuns: Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, ["quality-pass", "security-pass"].includes(id) ? ago(25) : ago(1)])),
    files: (commit) => commit === commitOf(ago(25)) ? 60 : 0,
    commits: () => 0,
    fullTestSuitePassedAt: ago(1)
  });
  assert.equal((await f.read()).recommendation, "security-pass", "Security is due before Quality, as the Master pass runs them");
});

test("a pass Genesis runs only when a person names it is never suggested, however long the app has waited", () => {
  // The UI masterclass pass and the Visual identity, which Genesis recommends on request, and the Visual identity as a
  // Genesis up to 1.10.41 lists it, once a first working version exists: Vibe64 has no interval for that hint.
  const identity = GENESIS_PASSES.find(({ id }) => id === "identity-pass");
  assert.equal(identity.recommend.when, "on-request");
  assert.equal(Object.hasOwn(PASS_INTERVALS, "first-version"), false);
  for (const named of [GENESIS_UI_MASTERCLASS_PASS, identity, EARLIER_GENESIS_IDENTITY_PASS]) {
    const waiting = (state) => ({ ...named, changes: 400, snoozedUntil: "", dismissed: false, ...state });
    assert.equal(passRecommendation([waiting()], START), null, `${named.recommend.when}: never completed, with 400 files`);
    assert.equal(passRecommendation([waiting({ lastRun: ago(400) })], START), null, `${named.recommend.when}: last completed 400 days ago`);
    const deslop = { ...GENESIS_PASSES.find(({ id }) => id === "deslop"), lastRun: ago(70), changes: 60, snoozedUntil: "", dismissed: false };
    assert.equal(passRecommendation([waiting(), deslop], START)?.id, "deslop", "the passes due beside it are suggested as before");
  }
});

test("Later hides a suggestion for a week and Dismiss until the pass completes again", async (t) => {
  // Every other pass ran a day ago, and the app has not changed since.
  const f = await project(t, {
    lastRuns: Object.fromEntries(GENESIS_PASSES.filter(({ id }) => id !== "deslop").map(({ id }) => [id, ago(1)])),
    files: (commit) => commit ? 0 : 60,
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

// Every Genesis pass completed a day ago with no file changed since, so only the full test suite can be due, but for a
// pass lastRuns names, which has `files` changed since; the suite last passed at passedAt (never when empty), and
// commits(since) answers its count.
function suiteProject(t, { passedAt = "", commits, lastRuns = {}, files = 60 } = {}) {
  return project(t, {
    lastRuns: { ...Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, ago(1)])), ...lastRuns },
    files: (commit) => commit === commitOf(ago(1)) ? 0 : files,
    commits,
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
  const read = async (count) => (await (await suiteProject(t, { lastRuns: { deslop: ago(70) }, commits: () => count })).read());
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

test("an unreadable suggestions file does not stop the Passes list, and Later or Dismiss writes it afresh", async (t) => {
  const f = await project(t, { lastRuns: Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, ago(1)])), files: () => 0, commits: () => 0, fullTestSuitePassedAt: ago(1) });
  const file = path.join(f.stateRoot, "settings", "pass-suggestions.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "{\"passes\": ");
  const listed = await f.read();
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.passes.length, GENESIS_PASSES.length);
  const dismissed = await f.passes.changePassRecommendation("session-1", { passId: GENESIS_PASSES[0].id, action: "dismiss" });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  assert.equal(dismissed.passes[0].dismissed, true);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, "utf8")).passes), [GENESIS_PASSES[0].id]);
  await writeFile(file, "{");
  await assert.rejects(readProjectPassRecords(f.stateRoot), /settings\/pass-suggestions\.json.*Remove that file/u);
});

test("Dismiss on a damaged suggestions file keeps its bytes beside it, timestamped, before writing the new record", async (t) => {
  const f = await project(t, { lastRuns: Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, ago(1)])), files: () => 0, commits: () => 0, fullTestSuitePassedAt: ago(1) });
  const settings = path.join(f.stateRoot, "settings");
  const damaged = `{"passes": {"${GENESIS_PASSES[1].id}": {"dismissedAt": "${ago(3)}"}, `;
  await mkdir(settings, { recursive: true });
  await writeFile(path.join(settings, "pass-suggestions.json"), damaged);
  const dismissed = await f.passes.changePassRecommendation("session-1", { passId: GENESIS_PASSES[0].id, action: "dismiss" });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  const kept = (await readdir(settings)).filter((name) => name.startsWith("pass-suggestions.json.damaged-"));
  assert.equal(kept.length, 1, `the damaged file is kept beside the new one: ${(await readdir(settings)).join(", ")}`);
  assert.equal(await readFile(path.join(settings, kept[0]), "utf8"), damaged);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(settings, "pass-suggestions.json"), "utf8")).passes), [GENESIS_PASSES[0].id]);
});

test("files are counted in the session source: those changed since a commit, or every file in HEAD", async (t) => {
  const { source, start, head } = await changedSource(t);
  assert.equal(await countChangedFiles(source, start), 40);
  assert.equal(await countChangedFiles(source, head), 0);
  assert.equal(await countChangedFiles(source), 41);
  assert.equal(await countChangedFiles(source, "--output=/dev/null"), null, "only a commit hash");
  assert.equal(await countChangedFiles(source, "0000000"), null, "a commit the source doesn't hold");
  assert.equal(await countChangedFiles(""), null, "a session without source has no count");
  assert.equal(await countChangedFiles(await temporaryDirectory(t, "v64-pass-files-not-git-")), null);
});

test("Genesis's pass record files are no change: a pass recorded just now has 0 files changed since, not 1", async (t) => {
  const { source, head } = await changedSource(t);
  const git = async (args) => (await runGit(args, source)).stdout.trim();
  // Genesis commits the record after the commit the pass saw through, in both of its record files.
  await mkdir(path.join(source, "genesis"));
  await writeFile(path.join(source, "genesis", "passes.json"), `${JSON.stringify({ "quality-pass": { lastRun: START } })}\n`);
  await writeFile(path.join(source, "genesis", "passes-added.json"), `${JSON.stringify({ "ux-pass": { lastRun: START } })}\n`);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "Pass finished: Quality pass"]);
  assert.equal(await countChangedFiles(source, head), 0, "only the record changed since the commit the pass saw through");
  assert.equal(await countChangedFiles(source), 41, "nor are they among HEAD's files");
  await writeFile(path.join(source, "src", "later.js"), "export default 41;\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "Later work"]);
  assert.equal(await countChangedFiles(source, head), 1, "any other file still counts");
});

test("commits are counted in the session source's history, all of them or only those since a time", async (t) => {
  const source = await temporaryDirectory(t, "v64-pass-commits-");
  const git = (args) => runGit(args, source);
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
