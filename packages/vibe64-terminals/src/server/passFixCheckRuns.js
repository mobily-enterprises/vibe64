// A pass's fix check's runs (`vibe64-helper pass fix check`, passLedgerCommands.js checkFix): a finding's tests run
// on the session's current tree, green on HEAD and red on HEAD with the fix commit's other changes reverted, or, when
// those don't revert cleanly, as the fix's commit pair. They go through an item check's own routing, check copies and
// red run (planItemChecks.js), on the host's check runner, and record nothing: Genesis judges them.
import path from "node:path";
import { stat } from "node:fs/promises";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sourceGit } from "./afterPlanBase.js";
import {
  BROWSER_CHECKS_ANSWER_MS, CURRENT_STACK, NO_CHECK_RUNNER, namedFileRuns, readStackChecks, runBeforeChange, runNamed, sourceUnread,
  unreadRefusal, withPreChangeWorktree
} from "./planItemChecks.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A pass's fix check's two ways of proving a fix (F55, 27 Dec 2026): on the session's current tree, so the run's later
// fixes it depends on count on both sides (a Data pass's start-up fix, committed after earlier fixes, left every earlier
// fix's commit unable to start the test app, red and green alike), or, when the fix's changes don't revert cleanly on
// that tree, as the commit pair it was.
const FIX_ON_CURRENT_TREE = "current-tree";
const FIX_COMMIT_PAIR = "fallback-commit-pair";

/**
 * Reverts, in the worktree `folder` of the session's HEAD, the fix commit's changes to every file but `keep` (the
 * finding's tests and the Stack, which stay as HEAD holds them): the fix's diff from its parent applied in reverse with a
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
 * A pass's fix check (`vibe64-helper pass fix check`), as Genesis's own runs it, on the session's current tree, so the
 * run's later fixes (a start-up fix every test needs) count on both sides: the finding's test files run green on a
 * worktree of `head`, the session's HEAD, then, when they pass there, red on a worktree of `head` with the fix commit's
 * changes to every other file reverted (revertFix), the tests and Stack staying as HEAD holds them, so both route alike.
 * When those changes don't revert cleanly there (later commits changed the same lines), it falls back to the commit pair
 * (`mode: "fallback-commit-pair"`, with `fallback`, what Git said): green on a worktree of the fix commit, red on one of
 * its parent with the files and Stack as the fix holds them, so a file the fix adds fails there without a run. Never the
 * session's uncommitted files, which no commit proves (26 Dec 2026: an uncommitted test passed on the tree and counted as
 * new on any base). All run through the same routing and runs as an item's check (namedFileRuns, runNamed,
 * runBeforeChange), on the host's check runner. It records nothing: the caller gives the two runs to Genesis, which
 * judges them. A run that ran nothing answers `{ refusal }`; a green run that fails answers `{ green }` with no red run.
 * Every answer but a refusal names its `mode`, `head` and `commit`, and the fallback's `parent`. The caller checks the
 * tree is clean, the commit is the run's and the tests are held (passLedgerCommands.js checkFix).
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string[]} files the finding's test files, each held by `commit` and `head`
 * @param {{ commit: string, parent: string, head: string }} fix the full fix commit, its first parent, and the session's
 *   HEAD, which holds it
 * A read of the source that failed refuses the check, naming the read (sourceUnread): it never answers that the fix or
 * its parent lacks a file, or that the fix doesn't revert.
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, browserChecksMs?: number,
 *   git?: typeof sourceGit }} [options] `git`: the source's Git reads (afterPlanBase.js's sourceGit)
 * @returns {Promise<{ refusal: { reason: string, fix: string } } | { green: object, red?: object, mode: string,
 *   head: string, commit: string, parent?: string, fallback?: string }>}
 */
async function runFixTests(session, files, { commit, parent, head }, {
  runner = NO_CHECK_RUNNER, stack = readStackChecks, browserChecksMs = BROWSER_CHECKS_ANSWER_MS, git = sourceGit
} = {}) {
  const sourceRoot = sessionSourcePath(session);
  if (!sourceRoot) return { refusal: { reason: "The session has no source to run the tests in.", fix: "open the session's source again" } };
  if (!runner) {
    return { refusal: { reason: "This host runs no checks for Vibe64, so no recorded run can prove the fix.", fix: "a host that runs checks (vibe64-helper check) records them" } };
  }
  // Green in `folder`, routed by its Stack; then, when it passed, `then(runs, green, declared)`'s red run.
  const greenIn = async (folder, then) => {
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
    if (green.exit !== 0) return { green };
    const red = await then(runs, green, declared);
    return red?.refusal ? { refusal: red.refusal } : { green, red };
  };
  // The red tree is made first, so a fix that doesn't revert falls back before any run.
  const withoutFix = async (redFolder) => {
    const fallback = await revertFix(redFolder, { commit, parent }, [...CURRENT_STACK, ...files], git);
    if (fallback) return { fallback };
    const onHead = (folder) => greenIn(folder, (runs) => runNamed(runner, session, runs, files, redFolder, true));
    return withPreChangeWorktree(sourceRoot, head, [], onHead, stack, [], head, git);
  };
  const current = await withPreChangeWorktree(sourceRoot, head, [], withoutFix, stack, [], head, git).catch(unreadRefusal);
  if (current.refusal) return current;
  if (!current.fallback) return { ...current, mode: FIX_ON_CURRENT_TREE, head, commit };
  const atFix = (folder) => greenIn(folder, (runs, green, declared) =>
    runBeforeChange({ runner, session, runs, files, green, declared, stack, base: parent, from: commit, git }));
  const pair = await withPreChangeWorktree(sourceRoot, commit, [], atFix, stack, [], commit, git).catch(unreadRefusal);
  return pair.refusal ? pair : { ...pair, mode: FIX_COMMIT_PAIR, head, commit, parent, fallback: current.fallback };
}

export { FIX_COMMIT_PAIR, FIX_ON_CURRENT_TREE, runFixTests };
