// A pass's fix proof: the runs behind `vibe64-helper pass fix check` (passLedgerCommands.js checkFix), as Genesis's own
// runs it, and the one owner of which trees they run on (proofTrees). The finding's tests pass on the session's current
// tree (F55, 27 Dec 2026), HEAD, so the run's later fixes it depends on count, and fail on HEAD with the fix commit's
// other changes reverted; or, when those changes don't revert cleanly there (a later commit of the run changed the same
// lines), on the fix's parent with HEAD's tests laid on (F67, 27 Dec 2026: a Data pass's six fixes, each changed again
// by later fixes, fell back to green at the fix commit, which failed there for want of those later fixes: F55's own
// problem again; and a fix's spec laid on its parent without the helper it changed beside it failed to list). Either way
// the tests are every test file the fix changed, its helpers under the test folders included (testLocation), as HEAD
// has them, so a file the fix adds fails on the parent without a run. Never the session's uncommitted files, which no
// commit proves (26 Dec 2026: an uncommitted test passed on the tree and counted as new on any base). Both run through
// an item check's routing and runs (planItemChecks.js: namedFileRuns, runNamed, runBeforeChange, withPreChangeWorktree),
// on the host's check runner, and neither is ever answered from a stored pass (`proof`, checkRunnerRecords.js). Each
// run's verdict is read from the tests it ran, never its exit (runVerdict.js's judgeRun, the one an item's check uses,
// asked with the red side's run as `red`): a run that ran none of the named tests, or whose results can't be read,
// refuses the proof (F44, 26 Dec 2026: such runs read as red runs that passed, case after case). It records nothing:
// the caller gives the two runs to Genesis, which judges them. Genesis's per-test `--results` (pass contract addendum 1)
// is built from the same verdicts when its pin moves.
import path from "node:path";
import { stat } from "node:fs/promises";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sourceGit } from "./afterPlanBase.js";
import {
  BROWSER_CHECKS_ANSWER_MS, CURRENT_STACK, NOTHING_PROVEN_FIX, NO_CHECK_RUNNER, namedFileRuns, readStackChecks, runBeforeChange,
  runNamed, sourceUnread, unreadRefusal, withPreChangeWorktree
} from "./planItemChecks.js";
import { judgeRun } from "./runVerdict.js";
import { testLocation } from "./testLocation.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A fix check's two ways of proving a fix, both green on the session's HEAD (F55, 27 Dec 2026: a Data pass's start-up
// fix, committed after earlier fixes, left every earlier fix's commit unable to start the test app, red and green
// alike): red on HEAD with the fix reverted, or, when the fix's changes don't revert cleanly on HEAD, on the fix's parent
// with HEAD's tests (F67, 27 Dec 2026: until then green ran at the fix commit, where F55's problem came back).
const FIX_ON_CURRENT_TREE = "current-tree";
const FIX_ON_PARENT = "fallback-parent-with-todays-tests";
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
 * The fix's tests: the finding's `files` and every other test file the fix commit changed (testLocation: a helper beside
 * its spec, tests/e2e/chunks.js), never a source file. A diff Git didn't answer throws sourceUnread.
 * @param {(file: string) => boolean} isTest
 */
async function fixTests(sourceRoot, { commit, parent }, files, isTest, git) {
  const changed = await git(sourceRoot, ["diff", "--name-only", "-z", "--no-renames", parent, commit]);
  if (!changed.ok) throw sourceUnread(`${String(commit).slice(0, 12)}'s changes`, changed.output || changed.code);
  const helpers = changed.stdout.split("\0").filter((file) => file && !files.includes(file) && isTest(file));
  return [...files, ...helpers.sort()];
}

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
  const sourceRoot = sessionSourcePath(session);
  if (!sourceRoot) return { refusal: { reason: "The session has no source to run the tests in.", fix: "open the session's source again" } };
  if (!runner) {
    return { refusal: { reason: "This host runs no checks for Vibe64, so no recorded run can prove the fix.", fix: "a host that runs checks (vibe64-helper check) records them" } };
  }
  // A proof's runs are never answered from a stored pass: only a run now, read test by test, proves a fix.
  const proofRunner = { ...runner, runNamedFiles: (request) => runner.runNamedFiles({ ...request, proof: true }) };
  const [current, onParent] = proofTrees({ commit, parent, head });
  // Green on HEAD in `folder`, routed by its Stack and judged by its tests; then, when it passed, `then(runs, green,
  // declared)`'s red run, judged by its tests too (runBeforeChange judges its own).
  const greenThen = (trees, then) => async (folder) => {
    let declared;
    try {
      declared = await stack(folder);
    } catch (error) {
      return { refusal: { reason: `The fix's Stack checks can't be read: ${error?.message || error}`, fix: "make genesis/stack.md read again (genesis check) and commit it" } };
    }
    const { runs, refusal } = await namedFileRuns(declared, files, proofRunner, browserChecksMs);
    if (refusal) return { refusal };
    const green = await runNamed(proofRunner, session, runs, files, folder, false);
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

export { FIX_COMMIT_PAIR, FIX_ON_CURRENT_TREE, FIX_ON_PARENT, proofTrees, provePass };
