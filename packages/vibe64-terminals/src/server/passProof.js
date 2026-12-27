// A pass's fix proof: the runs behind `vibe64-helper pass fix check` (passLedgerCommands.js checkFix), as Genesis's own
// runs it, and the one owner of which trees they run on (proofTrees). The finding's tests pass on the session's current
// tree (F55, 27 Dec 2026), HEAD, so the run's later fixes it depends on count, and fail on HEAD with the fix commit's
// other changes reverted; or, when those changes don't revert cleanly there (a later commit of the run changed the same
// lines), on the fix's parent with HEAD's tests laid on (F67, 27 Dec 2026: a Data pass's six fixes, each changed again
// by later fixes, fell back to green at the fix commit, which failed there for want of those later fixes: F55's own
// problem again; and a fix's spec laid on its parent without the helper it changed beside it failed to list). Either way
// the tests are every test file the fix changed, its helpers under the test folders included (testLocation), as HEAD
// has them (only the finding's own when the fix changed none of them, F82), so a file the fix adds fails on the parent
// without a run. Never the session's uncommitted files, which no commit proves (26 Dec 2026: an uncommitted test passed
// on the tree and counted as new on any base). Both run through
// an item check's routing and runs (planItemChecks.js: namedFileRuns, runNamed, runBeforeChange, withPreChangeWorktree),
// on the host's check runner, and neither is ever answered from a stored pass (`proof`, checkRunnerRecords.js). Each
// run's verdict is read from the tests it ran, never its exit (runVerdict.js's judgeRun, the one an item's check uses,
// asked with the red side's run as `red`): a run that ran none of the named tests, or whose results can't be read,
// refuses the proof (F44, 26 Dec 2026: such runs read as red runs that passed, case after case). It records nothing:
// the caller gives the two runs to Genesis, which judges them. A coverage fix (proveCoverage) runs on HEAD with and
// without its recorded break, and gives Genesis its runs' per-test results (`--results`, pass contract addendum 1).
import path from "node:path";
import { stat } from "node:fs/promises";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { readTestResults } from "@local/vibe64-genesis/server";
import { sourceGit } from "./afterPlanBase.js";
import {
  BROWSER_CHECKS_ANSWER_MS, CURRENT_STACK, NOTHING_PROVEN_FIX, NO_CHECK_RUNNER, commitHolds, namedFileRuns, readStackChecks,
  runBeforeChange, runNamed, sourceUnread, unreadRefusal, withPreChangeWorktree
} from "./planItemChecks.js";
import { judgeRun, runResults } from "./runVerdict.js";
import { testLocation } from "./testLocation.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A fix check's two ways of proving a fix, both green on the session's HEAD (F55, 27 Dec 2026: a Data pass's start-up
// fix, committed after earlier fixes, left every earlier fix's commit unable to start the test app, red and green
// alike): red on HEAD with the fix reverted, or, when the fix's changes don't revert cleanly on HEAD, on the fix's parent
// with HEAD's tests (F67, 27 Dec 2026: until then green ran at the fix commit, where F55's problem came back).
const FIX_ON_CURRENT_TREE = "current-tree";
const FIX_ON_PARENT = "fallback-parent-with-todays-tests";
// A coverage fix's one way (F69, 27 Dec 2026): its tests on HEAD, green as it is and red with its recorded break laid on.
const COVERAGE_ON_HEAD = "coverage-on-head";
// The fallback's mode before F67 (green at the fix commit, red on its parent), which references written then name.
const FIX_COMMIT_PAIR = "fallback-commit-pair";

/**
 * Which trees a fix's proof runs on, in the order it tries them: the session's HEAD for green both times, and for red
 * HEAD with the fix's other changes reverted, then, when the fix doesn't revert there, its parent with the fix's tests and
 * the Stack laid on as HEAD has them. The one place that choice is made; `where` names each side in a refusal.
 * @param {{ commit: string, parent: string, head: string }} fix
 */
function proofTrees({ commit, parent, head }) {
  const green = { commit: head, where: "on HEAD" };
  return [
    { mode: FIX_ON_CURRENT_TREE, green, red: { commit: head, revert: { commit, parent }, where: "on HEAD with the fix reverted" } },
    { mode: FIX_ON_PARENT, green, red: { base: parent, from: head, where: "on the fix's parent with HEAD's tests" } }
  ];
}

/** A run that proves nothing (runVerdict.js), refused naming where it ran and why. */
const unproven = (where, verdict) => ({
  refusal: { code: verdict.refusal.code, reason: `${where}, ${verdict.refusal.reason}`, fix: NOTHING_PROVEN_FIX }
});

/**
 * Reverts, in the worktree `folder` of the session's HEAD, the fix commit's changes to every file but `keep` (the
 * fix's tests and the Stack, which stay as HEAD holds them): the fix's diff from its parent applied in reverse with a
 * three-way merge, as `git revert --no-commit` reverts. The patch is kept in the worktree's own Git folder, which goes
 * with it. Answers "" when it applied (or the fix changed nothing else), or what Git said when it didn't apply cleanly
 * (a later commit changed the same lines). A Git command that never reached its own verdict (refused, timed out) throws
 * sourceUnread: it never answers that the fix doesn't revert.
 */
async function revertFix(folder, { commit, parent }, keep, git) {
  const where = await git(folder, ["rev-parse", "--absolute-git-dir"]);
  if (!where.ok) throw sourceUnread("the check copy's Git folder", where.output || where.code);
  const patch = path.join(where.stdout.trim(), "fix-revert.patch");
  const diff = await git(folder, ["diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv",
    `--output=${patch}`, parent, commit, "--", ":/", ...keep.map((file) => `:(top,literal,exclude)${file}`)]);
  if (!diff.ok) throw sourceUnread(`${String(commit).slice(0, 12)}'s changes`, diff.output || diff.code);
  const written = await stat(patch).catch((error) => {
    throw sourceUnread(`${String(commit).slice(0, 12)}'s changes`, error?.message || error);
  });
  if (written.size === 0) return "";
  const applied = await git(folder, ["apply", "--reverse", "--3way", "--whitespace=nowarn", patch]);
  if (applied.ok) return "";
  if (applied.code) throw sourceUnread(`whether ${String(commit).slice(0, 12)} reverts on HEAD`, applied.output || applied.code);
  return String(applied.stderr || applied.output || "it didn't apply").trim().split("\n").filter(Boolean).join("; ");
}

/**
 * Where a proof's runs go: the session's source, and the host's runner asked for runs now (`proof`), never answered from a
 * stored pass, since only a run now, read test by test, proves a fix. Refused when there is no source or no runner.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {CheckRunner | null} runner
 */
function proofStart(session, runner) {
  const sourceRoot = sessionSourcePath(session);
  if (!sourceRoot) return { refusal: { reason: "The session has no source to run the tests in.", fix: "open the session's source again" } };
  if (!runner) {
    return { refusal: { reason: "This host runs no checks for Vibe64, so no recorded run can prove the fix.", fix: "a host that runs checks (vibe64-helper check) records them" } };
  }
  return { sourceRoot, proofRunner: { ...runner, runNamedFiles: (request) => runner.runNamedFiles({ ...request, proof: true }) } };
}

/**
 * The fix's tests: the finding's `files` and every other test file the fix commit changed (testLocation: a helper beside
 * its spec, tests/e2e/chunks.js), never a source file; only the finding's `files` when the fix changed none of them (F82,
 * 27 Dec 2026: a fix to a CLI test that a guard test, scanning the test sources, caught; the fix's test file kept as HEAD
 * has it let the guard pass with the fix reverted): with no new test code to support, the test files it changed are the
 * code its tests protect, reverted for red as source is, as Genesis's red, the parent with the named tests, has them. A
 * diff Git didn't answer throws sourceUnread.
 * @param {(file: string) => boolean} isTest
 */
async function fixTests(sourceRoot, { commit, parent }, files, isTest, git) {
  const changed = await git(sourceRoot, ["diff", "--name-only", "-z", "--no-renames", parent, commit]);
  if (!changed.ok) throw sourceUnread(`${String(commit).slice(0, 12)}'s changes`, changed.output || changed.code);
  const names = changed.stdout.split("\0").filter(Boolean);
  if (!files.some((file) => names.includes(file))) return [...files];
  const helpers = names.filter((file) => !files.includes(file) && isTest(file));
  return [...files, ...helpers.sort()];
}

/**
 * A proof's two sides, as `(trees, then) => (folder) => answer`: green in `folder`, routed by its Stack and judged by
 * its tests; then, when it passed, `then(runs, green, declared)`'s red run, judged by its tests too (runBeforeChange
 * judges its own).
 */
const sides = ({ session, files, runner, stack, browserChecksMs }) => (trees, then) => async (folder) => {
  let declared;
  try {
    declared = await stack(folder);
  } catch (error) {
    return { refusal: { reason: `The fix's Stack checks can't be read: ${error?.message || error}`, fix: "make genesis/stack.md read again (genesis check) and commit it" } };
  }
  const { runs, refusal } = await namedFileRuns(declared, files, runner, browserChecksMs);
  if (refusal) return { refusal };
  const green = await runNamed(runner, session, runs, files, folder, false);
  if (green?.refusal) return { refusal: green.refusal };
  if (green.exit !== 0) return { green, verdicts: { green: { ok: false, proven: false } } };
  const greenVerdict = judgeRun(green, "green");
  if (!greenVerdict.proven) return unproven(trees.green.where, greenVerdict);
  if (!greenVerdict.ok) return { green, verdicts: { green: greenVerdict } };
  const red = await then(runs, green, declared);
  if (red?.refusal) return { refusal: red.refusal };
  const redVerdict = red.verdict !== undefined ? red.verdict : Number.isInteger(red.exit) ? judgeRun(red, "red") : null;
  if (redVerdict && !redVerdict.proven) return unproven(trees.red.where, redVerdict);
  return { green, red, verdicts: { green: greenVerdict, red: redVerdict } };
};

/**
 * Runs a fix's proof on the trees proofTrees names: green on HEAD, then, when it passes, red; on HEAD with the fix
 * reverted, or, when the fix doesn't revert there, on its parent with HEAD's tests (`mode:
 * "fallback-parent-with-todays-tests"`, with `fallback`, what Git said). Whether the fix reverts is known before any
 * run. The tests laid or kept are every test file the fix changed (fixTests), by HEAD's Stack. A read of the source that
 * failed refuses the proof, naming the read (sourceUnread): it never answers that the fix or its parent lacks a file, or
 * that the fix doesn't revert. The caller checks the tree is clean, the commit is the run's and the tests are held
 * (passLedgerCommands.js checkFix).
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string[]} files the finding's test files, each held by `commit` and `head`
 * @param {{ commit: string, parent: string, head: string }} fix the full fix commit, its first parent, and the session's
 *   HEAD, which holds it
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, browserChecksMs?: number,
 *   git?: typeof sourceGit }} [options] `git`: the source's Git reads (afterPlanBase.js's sourceGit)
 * @returns {Promise<{ refusal: { reason: string, fix: string, code?: string } }
 *   | { green: object, red?: object, verdicts: { green: object, red?: object | null }, mode: string, head: string,
 *     commit: string, parent?: string, fallback?: string }>} a green run whose tests fail answers `{ green }` with no red
 *   run; `verdicts.red` null when red answered no exit, or every file fails on the parent without a run
 */
async function provePass(session, files, { commit, parent, head }, {
  runner = NO_CHECK_RUNNER, stack = readStackChecks, browserChecksMs = BROWSER_CHECKS_ANSWER_MS, git = sourceGit
} = {}) {
  const start = proofStart(session, runner);
  if (start.refusal) return start;
  const { sourceRoot, proofRunner } = start;
  const [current, onParent] = proofTrees({ commit, parent, head });
  const greenThen = sides({ session, files, runner: proofRunner, stack, browserChecksMs });
  const onHead = (run) => withPreChangeWorktree(sourceRoot, head, [], run, stack, [], head, git);
  // In a worktree of HEAD: the fix's tests by HEAD's Stack (one that can't be read lays only the finding's: green
  // refuses saying why), then the fix's other changes reverted there, or why they don't revert.
  const withoutFix = async (redFolder) => {
    const declared = await stack(redFolder).catch(() => null);
    const tests = await fixTests(sourceRoot, current.red.revert, files, declared ? testLocation(declared, files) : () => false, git);
    const fallback = await revertFix(redFolder, current.red.revert, [...CURRENT_STACK, ...tests], git);
    if (fallback) return { fallback, tests };
    return onHead(greenThen(current, (runs) => runNamed(proofRunner, session, runs, files, redFolder, true)));
  };
  const onTree = await onHead(withoutFix).catch(unreadRefusal);
  if (onTree.refusal) return onTree;
  if (!onTree.fallback) return { ...onTree, mode: current.mode, head, commit };
  const { base, from } = onParent.red;
  const proved = await onHead(greenThen(onParent, (runs, green, declared) => runBeforeChange({
    runner: proofRunner, session, runs, files, lay: onTree.tests, green, declared, stack, base, from, git
  }))).catch(unreadRefusal);
  return proved.refusal ? proved : { ...proved, mode: onParent.mode, head, commit, parent, fallback: onTree.fallback };
}

/** The files a patch changes, from its `diff --git a/<x> b/<y>` lines, else its `---`/`+++` lines, as Genesis reads a break. */
function patchFiles(text) {
  const files = new Set();
  for (const [, from, to] of text.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gmu)) files.add(from).add(to);
  if (files.size === 0) {
    for (const [, file] of text.matchAll(/^(?:---|\+\+\+) (?:[ab]\/)?(\S+)/gmu)) if (file !== "/dev/null") files.add(file);
  }
  return [...files].sort();
}

/**
 * Lays a coverage fix's recorded break on the worktree `folder` of HEAD as Genesis lays it on a fix: exactly, never with
 * a three-way merge, after `git apply --check`, Git reading the patch on its standard input. Answers "" when it
 * applied, or what Git said when it doesn't apply. A Git command that never reached its own verdict (refused, timed out)
 * throws sourceUnread: it never answers that the break doesn't apply.
 */
async function applyBreak(folder, text, git) {
  for (const args of [["apply", "--check"], ["apply"]]) {
    const applied = await git(folder, [...args, "--whitespace=nowarn", "-"], { input: text });
    if (applied.ok) continue;
    if (applied.code) throw sourceUnread("whether the break applies to HEAD", applied.output || applied.code);
    return String(applied.stderr || applied.output || "it didn't apply").trim().split("\n").filter(Boolean).join("; ");
  }
  return "";
}

/** A coverage proof's refusal: its code, why, and what to do. */
const coverageRefusal = (code, reason, fix) => ({ refusal: { code, reason, fix } });

/**
 * Runs a coverage fix's proof (the pass contract's addendum 1, F69, 27 Dec 2026): a test for behaviour that already
 * held, which no commit before it fails, so its red is HEAD with the finding's recorded break laid on, and its green
 * HEAD as it is. Before any run, the break is refused when it changes one of the finding's tests, or when it no longer
 * applies to HEAD (`break_touches_tests`, `break_stale`, each saying which files or what Git said). Any other file, one
 * under a Stack test location included, may be the code the tests protect (F81, 27 Dec 2026: a project's proof scripts,
 * under a folder its Stack lists as a test location, which its tests check), so a break may change it. Each run is
 * judged by its tests (judgeRun), and both give Genesis their per-test results (runResults), which a coverage fix needs:
 * a run whose tests can't be read one by one refuses the proof. Red that didn't fail goes to Genesis as it is, which
 * refuses it (PASS_FIX_NOT_RED). It records nothing.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string[]} files the finding's test files, each held by `head`
 * @param {{ head: string, broken: { text: string, sha256: string } }} fix the session's HEAD, and the finding's recorded
 *   break: its patch and its digest as Genesis recorded it
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, browserChecksMs?: number,
 *   git?: typeof sourceGit }} [options]
 * @returns {Promise<{ refusal: { reason: string, fix: string, code?: string } }
 *   | { green: object, red?: object, verdicts: object, mode: string, head: string,
 *     results?: { red: object, green: object, break: string } }>} a green run whose tests fail answers `{ green }`
 */
async function proveCoverage(session, files, { head, broken }, {
  runner = NO_CHECK_RUNNER, stack = readStackChecks, browserChecksMs = BROWSER_CHECKS_ANSWER_MS, git = sourceGit
} = {}) {
  const start = proofStart(session, runner);
  if (start.refusal) return start;
  const { sourceRoot, proofRunner } = start;
  const trees = { green: { where: "on HEAD" }, red: { where: "on HEAD with the break" } };
  const greenThen = sides({ session, files, runner: proofRunner, stack, browserChecksMs });
  const onHead = (run) => withPreChangeWorktree(sourceRoot, head, [], run, stack, [], head, git);
  const withBreak = async (redFolder) => {
    const touched = patchFiles(broken.text).filter((file) => files.includes(file));
    if (touched.length) {
      const reason = `the recorded break changes ${touched.join(", ")}, of the tests: a break changes only the source the tests protect`;
      return coverageRefusal("break_touches_tests", reason, "record a new break");
    }
    const stale = await applyBreak(redFolder, broken.text, git);
    if (stale) return coverageRefusal("break_stale", `the recorded break no longer applies to HEAD: ${stale}`, "record a new break");
    return onHead(greenThen(trees, (runs) => runNamed(proofRunner, session, runs, files, redFolder, true)));
  };
  const proved = await onHead(withBreak).catch(unreadRefusal);
  if (proved.refusal) return proved;
  if (!proved.red) return { ...proved, mode: COVERAGE_ON_HEAD, head };
  const red = runResults(proved.red);
  const green = runResults(proved.green);
  if (!red || !green) {
    return coverageRefusal(
      "results_unreadable",
      "Vibe64 can't read which of the tests ran one by one, and Genesis proves a coverage fix only by its per-test results",
      "name tests that a runner Vibe64 reads test by test runs (node --test, jskit test, vitest, playwright, jest), or declare " +
        "their part's results like under the Stack's ## Test files"
    );
  }
  return { ...proved, mode: COVERAGE_ON_HEAD, head, results: { red, green, break: broken.sha256 } };
}

// A harness fix (pass contract addendum 1, F69, 27 Dec 2026) changes how the tests run (their helpers, setup, runner),
// never what they prove: its tests pass before it and after it, every test of before still there, no more of them
// skipped. Before is the fix's parent as it stands, its own tests and helpers (the machinery the fix changed is the
// parent's own there), with HEAD's Stack, as a behaviour fix's red run has it (F80, 27 Dec 2026: a pass that declared how
// its tests run and are read after its base had every harness fix refused on a parent whose Stack routed none of them);
// after is the session's HEAD, so the run's later fixes it depends on count (F55). A test only HEAD
// runs (a later commit of the run added it) is allowed when it passes: Genesis is sent the parent's tests with their
// outcomes on HEAD, the same set its rule asks for, and Vibe64's answer names the others (`addedSinceParent`).
const FIX_HARNESS = "harness";
// How many test names a refusal or an answer lists of each change, as Genesis's PASS_FIX_TESTS_CHANGED does.
const NAMES_SHOWN = 20;

/**
 * One side of a harness proof as Genesis's `--results` takes it: its runner, its counts, the tests of the named files it
 * ran (`<file> > <name>`, sorted, skipped ones counted but not listed: they didn't run) and how long the run took.
 * @param {object} run a run's answer (runNamed's): one part's, or several in `parts`
 * @param {number} durationMs
 */
function harnessSide(run, durationMs) {
  const parts = Array.isArray(run?.parts) && run.parts.length > 0 ? run.parts : [run];
  const read = parts.flatMap((part) => {
    const files = Array.isArray(part.files) ? part.files : [];
    const results = readTestResults({ runner: part.runner, output: part.output, files, cwd: part.cwd || "", reportText: part.report });
    return results.tests.filter((test) => files.includes(test.file));
  });
  const named = (outcome) => [...new Set(read.filter((test) => test.outcome === outcome).map((test) => `${test.file} > ${test.name}`))].sort();
  const [passed, failed] = [named("passed"), named("failed")];
  return {
    runner: [...new Set(parts.map((part) => String(part.runner || "")))].join(" + "),
    passed: passed.length,
    failed: failed.length,
    skipped: read.filter((test) => test.outcome === "skipped").length,
    failing: failed.slice(0, NAMES_SHOWN),
    tests: [...new Set([...passed, ...failed])].sort(),
    durationMs
  };
}

/** A harness proof's refusal: its code, why, what to do, and what it names (`details`). */
const harnessRefusal = (code, reason, fix, details = {}) => ({ refusal: { code, reason, fix, ...details } });

/**
 * Runs the named tests in a worktree of `tree` as it stands (its own tests), with the Stack as the session's HEAD holds
 * it (`head`), routed by that Stack and timed by the run alone, and judges them green by the tests they ran (judgeRun):
 * `{ run, side }`, or `{ refusal }` naming `where` when they fail, ran none of a named file's tests, or ran with a
 * runner whose report names no tests.
 */
async function harnessRun({ sourceRoot, proofRunner, session, files, stack, browserChecksMs, git, now }, tree, head, where) {
  return withPreChangeWorktree(sourceRoot, tree, [], async (folder) => {
    let declared;
    try {
      declared = await stack(folder);
    } catch (error) {
      return { refusal: { reason: `The Stack checks ${where} can't be read: ${error?.message || error}`, fix: "make genesis/stack.md read again (genesis check) and commit it" } };
    }
    const { runs, refusal } = await namedFileRuns(declared, files, proofRunner, browserChecksMs);
    if (refusal) return { refusal };
    const started = now();
    const run = await runNamed(proofRunner, session, runs, files, folder, false);
    const durationMs = Math.max(0, Math.round(now() - started));
    if (run?.refusal) return { refusal: run.refusal };
    const verdict = Number.isInteger(run.exit) ? judgeRun(run, "green") : null;
    if (verdict && !verdict.proven) return unproven(where, verdict);
    if (!verdict?.ok || run.exit !== 0) {
      const why = verdict?.refusal?.reason || (Number.isInteger(run.exit) ? `${run.command} exited ${run.exit}` : `${run.command} answered no exit`);
      return harnessRefusal(
        "not_green",
        `${where}, the tests don't pass: ${why} (check ${run.runId})`,
        "a harness fix's tests pass before it and after it: make them pass, commit, and check again",
        { side: where }
      );
    }
    if (verdict.byExit) {
      const ran = run.ranWith || run.command;
      return harnessRefusal(
        "results_unreadable",
        `${where}, ${ran} prints no per-test report Vibe64 reads, so which tests ran can't be compared`,
        NOTHING_PROVEN_FIX
      );
    }
    return { run, side: harnessSide(run, durationMs) };
  }, stack, [], head, git);
}

/**
 * A harness fix's proof: the named tests on the fix's parent as it stands with HEAD's Stack, then on the session's HEAD, each a proof run
 * on the host's check runner, each green by the tests it ran (F44), every test the parent ran still run on HEAD and no
 * more skipped after than before. Answers both runs, Genesis's `--results` (`results.before`, and `results.after`: the
 * parent's tests with their outcomes on HEAD; each with `tests` and `durationMs`) and the tests only HEAD ran
 * (`addedSinceParent`, at most 20), or a refusal with its `code`: `tests_missing` (the parent lacks a named file),
 * `not_green`, judgeRun's nothing-proven codes, `tests_changed` (`removed`, at most 20), `more_skipped`, or none for a routing or
 * Stack refusal. A read of the source that failed refuses it, naming the read (sourceUnread). The caller checks what it
 * checks for a behaviour fix (passLedgerCommands.js checkFix): a clean tree, the run's commit, the tests held by the fix
 * and by HEAD.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string[]} files the finding's test files
 * @param {{ commit: string, parent: string, head: string }} fix
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, browserChecksMs?: number,
 *   git?: typeof sourceGit, now?: () => number }} [options] `now`: the clock the runs are timed by, in milliseconds
 * @returns {Promise<{ refusal: { reason: string, fix: string, code?: string, side?: string, missing?: string[],
 *   removed?: string[] } } | { mode: string, commit: string, parent: string, head: string, before: object, after: object,
 *   results: { before: object, after: object }, addedSinceParent: string[] }>}
 */
async function proveHarness(session, files, { commit, parent, head }, {
  runner = NO_CHECK_RUNNER, stack = readStackChecks, browserChecksMs = BROWSER_CHECKS_ANSWER_MS, git = sourceGit, now = Date.now
} = {}) {
  const start = proofStart(session, runner);
  if (start.refusal) return start;
  const asked = { ...start, session, files, stack, browserChecksMs, git, now };
  const proved = async () => {
    const missing = [];
    for (const file of files) if (!(await commitHolds(start.sourceRoot, parent, file, git))) missing.push(file);
    if (missing.length) {
      return harnessRefusal(
        "tests_missing",
        `the fix's parent ${String(parent).slice(0, 12)} doesn't hold ${missing.join(", ")}`,
        "a harness fix changes how tests that already exist run: a test the fix adds is a behaviour or coverage fix's",
        { missing }
      );
    }
    const before = await harnessRun(asked, parent, head, "on the fix's parent");
    if (before.refusal) return before;
    const after = await harnessRun(asked, head, head, "on HEAD");
    if (after.refusal) return after;
    const [was, is] = [new Set(before.side.tests), new Set(after.side.tests)];
    const removed = before.side.tests.filter((name) => !is.has(name));
    if (removed.length) {
      const listed = `${removed.slice(0, NAMES_SHOWN).join("; ")}${removed.length > NAMES_SHOWN ? "; …" : ""}`;
      return harnessRefusal(
        "tests_changed",
        `tests that ran on the fix's parent don't run on HEAD (gone: ${listed})`,
        "a harness fix keeps every test it runs: rename or drop tests in a fix of their own",
        { removed: removed.slice(0, NAMES_SHOWN) }
      );
    }
    // HEAD is green, so every test only it ran passed: Genesis gets the parent's tests, each passed on HEAD.
    const addedSinceParent = after.side.tests.filter((name) => !was.has(name));
    if (after.side.skipped > before.side.skipped) {
      return harnessRefusal(
        "more_skipped",
        `HEAD skips ${after.side.skipped} of the tests, the fix's parent ${before.side.skipped}`,
        "a harness fix skips no test the parent ran"
      );
    }
    const sent = { ...after.side, passed: after.side.passed - addedSinceParent.length, tests: before.side.tests };
    const results = { before: before.side, after: sent };
    const added = addedSinceParent.slice(0, NAMES_SHOWN);
    return { mode: FIX_HARNESS, commit, parent, head, before: before.run, after: after.run, results, addedSinceParent: added };
  };
  return proved().catch(unreadRefusal);
}

export {
  COVERAGE_ON_HEAD, FIX_COMMIT_PAIR, FIX_HARNESS, FIX_ON_CURRENT_TREE, FIX_ON_PARENT, proofTrees, proveCoverage, proveHarness, provePass
};
