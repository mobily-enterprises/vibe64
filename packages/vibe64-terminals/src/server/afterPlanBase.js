// Where the next plan's changes start: one commit per session, which a plan's passes over "the
// plan's changes" name in their requests so each judges only the changes since then. Its Git reads of
// the session source are also the ones a plan's item checks make (planItemChecks.js).
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { CONNECTIONS_LOCK_FILE } from "@local/vibe64-genesis/shared/connectedPackageTypes";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { writeGitWorktreeTree } from "@local/vibe64-execution/server/gitTurnCheckpoint";

const AFTER_PLAN_BASE_METADATA = "after_plan_base";
// Each connected copy's HEAD as the plan's base was recorded, by the copy's name (JSON).
const AFTER_PLAN_CONNECTED_METADATA = "after_plan_connected_bases";
// The current plan's Review and Deslop snapshot: a commit of the session source's working tree on its HEAD as Vibe64 sent
// that review (HEAD itself when nothing was uncommitted). A deep run's file read before the session's own changes up to
// it, committed or not, changed it stays read (deepRunCoverage.js); before it, the working tree stands in (planOwnChanges).
const PLAN_REVIEW_METADATA = "plan_review_commit";
// Who the snapshot's commit is by (a daemon user may have no name Git takes): it is no one's, and no ref names it.
const SNAPSHOT_IDENTITY = ["-c", "user.name=Vibe64", "-c", "user.email=vibe64@localhost"];
// A full SHA-1 or SHA-256 commit id.
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const GIT_TIMEOUT_MS = 15_000;

/** Runs a Git command in the session source; its result says whether it succeeded, and its output. */
function sourceGit(sourceRoot, args) {
  return runSourceCommand("git", ["-C", sourceRoot, ...args], {
    cwd: sourceRoot,
    gitSafeDirectories: [sourceRoot],
    runtimes: ["git"],
    timeout: GIT_TIMEOUT_MS
  });
}

/** The commit a Git command names in the session source, or "" when it names none. */
async function sourceCommit(sourceRoot, args) {
  if (!sourceRoot) return "";
  const result = await sourceGit(sourceRoot, args);
  const commit = result.ok ? result.stdout.trim() : "";
  return COMMIT_ID.test(commit) ? commit : "";
}

/** The full commit a name or abbreviation (HEAD, say) names in the session source, or "". */
const commitNamed = (sourceRoot, name) => sourceCommit(sourceRoot, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);

/**
 * The commit the session's next plan's changes start from: the one it recorded, while it is
 * still in HEAD's history; otherwise where the session's work leaves the canonical history it last
 * saw (the merge base of HEAD with that commit). A Save that reconciles, or an Update, rebases the
 * session's work, leaving a recorded commit outside that history, where a diff from it would hold
 * others' changes too. "" when neither exists.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 */
async function afterPlanBase(session) {
  const sourceRoot = sessionSourcePath(session);
  const metadata = session.metadata || {};
  const recorded = String(metadata[AFTER_PLAN_BASE_METADATA] || "");
  // The merge base of HEAD with a commit is that commit exactly when HEAD's history holds it.
  if (COMMIT_ID.test(recorded) && await sourceCommit(sourceRoot, ["merge-base", "HEAD", recorded]) === recorded) return recorded;
  const canonical = String(metadata.canonical_commit || metadata.base_commit || "");
  return COMMIT_ID.test(canonical) ? sourceCommit(sourceRoot, ["merge-base", "HEAD", canonical]) : "";
}

/**
 * The code as it was before the current plan's changes, for running its items' tests there: the commit recorded when
 * the plan began, while the source still holds it, even once a Save or Update rebased the session's work past it (7 Dec
 * 2026: the fallback, where the work leaves the canonical history, already held the plan's saved changes, so every
 * item's tests passed before the change too); otherwise afterPlanBase's. "" when there is none.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 */
async function planStartCommit(session) {
  const recorded = String(session.metadata?.[AFTER_PLAN_BASE_METADATA] || "");
  if (COMMIT_ID.test(recorded) && await commitNamed(sessionSourcePath(session), recorded) === recorded) return recorded;
  return afterPlanBase(session);
}

/**
 * Records the session source's HEAD as where the next plan's changes start: when a plan's last
 * step is done, and when a plan becomes current without one recorded (onlyWhenUnset).
 * @param {{ writeMetadataValue: Function, readMetadataValue: Function }} store
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ onlyWhenUnset?: boolean }} [options]
 */
async function rememberAfterPlanBase(store, session, { onlyWhenUnset = false } = {}) {
  if (onlyWhenUnset && await store.readMetadataValue(session.sessionId, AFTER_PLAN_BASE_METADATA)) return;
  const head = await commitNamed(sessionSourcePath(session), "HEAD");
  if (!head) return;
  await store.writeMetadataValue(session.sessionId, AFTER_PLAN_BASE_METADATA, head);
  // The next plan has no Review and Deslop yet.
  await store.writeMetadataValue(session.sessionId, PLAN_REVIEW_METADATA, "");
  // Each connected copy's HEAD with it: where the plan's changes start there (planStartCopies).
  const heads = {};
  for (const copy of readCopies(await store.readMetadataValue(session.sessionId, "connected_copies"))) {
    const commit = await commitNamed(copy.path, "HEAD");
    if (commit) heads[copy.name] = commit;
  }
  await store.writeMetadataValue(session.sessionId, AFTER_PLAN_CONNECTED_METADATA, JSON.stringify(heads));
}

/**
 * A snapshot of the session source's working tree: its files, tracked and untracked but not ignored, written through a
 * temporary index (writeGitWorktreeTree), in a commit whose one parent is HEAD, so the session's uncommitted changes are
 * that commit's own; HEAD itself when there are none, and "" in a source with no commit. It changes no ref, file or index
 * entry, and never takes the session's `index.lock` (23 Dec 2026: `git stash create` took it, so a commit beside a tick
 * was refused, and a held lock left the snapshot HEAD without a word). A failure is thrown, never a silent HEAD.
 * @param {string} sourceRoot
 * @param {string} message the snapshot commit's message
 */
async function workingTreeSnapshot(sourceRoot, message) {
  const head = await commitNamed(sourceRoot, "HEAD");
  if (!head) return "";
  const tree = await writeGitWorktreeTree({ baseCommit: head, runCommand: runVibe64Command, worktreePath: sourceRoot });
  if (tree === (await sourceGit(sourceRoot, ["rev-parse", `${head}^{tree}`])).stdout.trim()) return head;
  const snapshot = await sourceCommit(sourceRoot, [...SNAPSHOT_IDENTITY, "commit-tree", tree, "-p", head, "-m", message]);
  if (!snapshot) throw new Error(`Git could not write the snapshot of the session's working tree (tree ${tree}).`);
  return snapshot;
}

/**
 * Records the plan's Review and Deslop snapshot (workingTreeSnapshot) as Vibe64 sends that review
 * (assistantRoutingRecords.js planReviewMessage), and returns it ("" in a source with no commit).
 * @param {{ writeMetadataValue: Function }} store
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string} [message] the snapshot commit's message
 */
async function rememberPlanReviewCommit(store, session, message = "The working tree as the plan's Review and Deslop was sent") {
  const snapshot = await workingTreeSnapshot(sessionSourcePath(session), message);
  if (snapshot) await store.writeMetadataValue(session.sessionId, PLAN_REVIEW_METADATA, snapshot);
  return snapshot;
}

/**
 * Whether the current plan's Review and Deslop was sent: its snapshot is recorded, so a resumed or retried review goes
 * on from it (assistantRoutingRecords.js prepareFollowup).
 * @param {{ readMetadataValue: Function }} store
 * @param {{ sessionId: string }} session
 */
async function planReviewSent(store, session) {
  return COMMIT_ID.test(String(await store.readMetadataValue(session.sessionId, PLAN_REVIEW_METADATA) || ""));
}

/**
 * The session's own changes the current plan's Review and Deslop reviewed: through its snapshot, back to the canonical
 * history the session last saw (its last Save or Update; its start before either). Empty strings when there is no
 * review.
 * @param {{ metadata?: Record<string, string> }} session
 * @returns {{ commit: string, canonical: string }}
 */
function planReviewedCommits(session) {
  const metadata = session.metadata || {};
  const commit = String(metadata[PLAN_REVIEW_METADATA] || "");
  const canonical = String(metadata.canonical_commit || metadata.base_commit || "");
  return COMMIT_ID.test(commit) && COMMIT_ID.test(canonical) ? { commit, canonical } : { commit: "", canonical: "" };
}

/**
 * The session's own changes a deep run's check judges reads through (deepRunCoverage.js ownChangeVersions): the plan's
 * Review and Deslop's (planReviewedCommits) once it was sent; before it, the working tree as it is now over HEAD
 * (`working`), so a file read in full stays read through the pass's own fixes while it builds its plan. The check reads
 * the working tree's change for the files it asks only, as a snapshot commit's would be (ownChangeVersions'
 * uncommittedChanges), and writes no snapshot (23 Dec 2026: the snapshot of a working tree with ~1,300 changed files
 * took 6 to 9 s at every plan read and tick, `git add -A` hashing each changed file again). Empty strings when the
 * session has no canonical history to start them from, or its source no commit.
 * @param {{ metadata?: Record<string, string> }} session
 * @returns {Promise<{ commit: string, canonical: string, working?: true }>}
 */
async function planOwnChanges(session) {
  const reviewed = planReviewedCommits(session);
  if (reviewed.commit) return reviewed;
  const canonical = String(session.metadata?.canonical_commit || session.metadata?.base_commit || "");
  if (!COMMIT_ID.test(canonical)) return { commit: "", canonical: "" };
  const head = await commitNamed(sessionSourcePath(session), "HEAD");
  return head ? { commit: head, canonical, working: true } : { commit: "", canonical: "" };
}

/**
 * Where a deep run starting now has the session's own changes start: the canonical history its record names (its last
 * Save or Update; its start before either). The run keeps it, so its own Saves after it stay its own changes
 * (deepRunCoverage.js ownChangeVersions). "" when there is none.
 * @param {{ metadata?: Record<string, string> }} session
 */
function planOwnChangesStart(session) {
  const canonical = String(session.metadata?.canonical_commit || session.metadata?.base_commit || "");
  return COMMIT_ID.test(canonical) ? canonical : "";
}

/**
 * What the session's own changes are judged through, as the session's record names it, with no Git call: the plan's
 * Review and Deslop snapshot and the canonical history (planOwnChanges judges the working tree over HEAD without the
 * first, which each file's stat decides). A deep run's kept counts are keyed by it (deepRunCoverage.js sourceState).
 * @param {{ metadata?: Record<string, string> }} session
 */
function planReviewKey(session) {
  const metadata = session.metadata || {};
  return `${String(metadata[PLAN_REVIEW_METADATA] || "")}\0${String(metadata.canonical_commit || metadata.base_commit || "")}`;
}

/**
 * The session's own changes as the plan's Review and Deslop completes it: the snapshot taken again now, so the review's
 * own edits count. It records nothing: keepPlanReviewCommit makes it the review's marker once the complete is accepted.
 * Changes from outside (the canonical history moved, a merge on the line) still need a read. Empty strings when the
 * session has no canonical history.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @returns {Promise<{ commit: string, canonical: string }>}
 */
async function retakePlanReviewCommit(session) {
  const canonical = String(session.metadata?.canonical_commit || session.metadata?.base_commit || "");
  if (!COMMIT_ID.test(canonical)) return { commit: "", canonical: "" };
  const commit = await workingTreeSnapshot(sessionSourcePath(session), "The working tree as the plan's Review and Deslop completed it");
  return commit ? { commit, canonical } : { commit: "", canonical: "" };
}

/**
 * Records a snapshot retakePlanReviewCommit took as the plan's Review and Deslop's marker, once the complete it was taken
 * for is accepted (deepRunCoverage.js gateDeepRunChange): a refused complete changes nothing. Nothing without a store.
 * @param {{ writeMetadataValue: Function } | null} store
 * @param {{ sessionId: string }} session
 * @param {string} commit
 */
async function keepPlanReviewCommit(store, session, commit) {
  if (store && COMMIT_ID.test(String(commit || ""))) await store.writeMetadataValue(session.sessionId, PLAN_REVIEW_METADATA, commit);
}

/** The session's connected copies from their record; none when it can't be read (Save and Update report that). */
function readCopies(record) {
  try {
    return sessionConnectedCopies({ metadata: { connected_copies: record } });
  } catch {
    return [];
  }
}

/** JSON text's value, or `fallback` when it isn't JSON. */
function parsed(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Each connected copy as it was where the current plan's changes start, for running its items' tests there (ticket #88,
 * 14 Dec 2026: the run before the change used the copy as it is, with the change, so its tests passed before the change
 * too): the commit recorded with the plan's base while the copy holds it; otherwise the one the project's connections
 * lock pinned at that base (a composition copy of a plan begun before copies were recorded). A copy with neither is left
 * out, and its run uses the copy as it is.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string} base the source's commit where the plan's changes start
 * @returns {Promise<Array<{ name: string, path: string, commit: string }>>}
 */
async function planStartCopies(session, base) {
  const copies = readCopies(session.metadata?.connected_copies);
  if (!copies.length) return [];
  const recorded = parsed(session.metadata?.[AFTER_PLAN_CONNECTED_METADATA] || "{}", {}) || {};
  const lock = base ? await sourceGit(sessionSourcePath(session), ["show", `${base}:${CONNECTIONS_LOCK_FILE}`]) : null;
  const pins = (lock?.ok && parsed(lock.stdout, null)?.repositories) || [];
  const starts = [];
  for (const copy of copies) {
    const pinned = Array.isArray(pins) ? pins.find((pin) => String(pin?.repository || "").toLowerCase() === copy.repository) : null;
    for (const commit of [recorded[copy.name], pinned?.commit]) {
      if (COMMIT_ID.test(String(commit || "")) && await commitNamed(copy.path, commit) === commit) {
        starts.push({ name: copy.name, path: copy.path, commit });
        break;
      }
    }
  }
  return starts;
}

export {
  afterPlanBase,
  commitNamed,
  keepPlanReviewCommit,
  planOwnChanges,
  planOwnChangesStart,
  planReviewKey,
  planReviewSent,
  planStartCommit,
  planReviewedCommits,
  planStartCopies,
  rememberAfterPlanBase,
  rememberPlanReviewCommit,
  retakePlanReviewCommit,
  sourceGit
};
