// Where the next plan's changes start: one commit per session, which a plan's passes over "the
// plan's changes" name in their requests so each judges only the changes since then. Its Git reads of
// the session source are also the ones the plan's review coverage makes (planReviewCoverage.js).
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const AFTER_PLAN_BASE_METADATA = "after_plan_base";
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
  if (head) await store.writeMetadataValue(session.sessionId, AFTER_PLAN_BASE_METADATA, head);
}

export {
  AFTER_PLAN_BASE_METADATA,
  COMMIT_ID,
  afterPlanBase,
  commitNamed,
  planStartCommit,
  rememberAfterPlanBase,
  sourceGit
};
