// Where the next plan's changes start: one commit per session, which a plan's passes over "the
// plan's changes" name in their requests so each judges only the changes since then. Its Git reads of
// the session source are also the ones a plan's item checks make (planItemChecks.js).
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { CONNECTIONS_LOCK_FILE } from "@local/vibe64-genesis/shared/connectedPackageTypes";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const AFTER_PLAN_BASE_METADATA = "after_plan_base";
// Each connected copy's HEAD as the plan's base was recorded, by the copy's name (JSON).
const AFTER_PLAN_CONNECTED_METADATA = "after_plan_connected_bases";
// When Vibe64 sent the current plan's Review and Deslop, so a resumed or retried review goes on from where it stopped.
// Until 24 Dec 2026 it held a snapshot commit of the session's working tree, which the deep-run gate judged reads
// through; a review sent before then still reads as sent by it. Its key keeps its old name, so no record moves.
const PLAN_REVIEW_METADATA = "plan_review_commit";
// A full SHA-1 or SHA-256 commit id.
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const GIT_TIMEOUT_MS = 15_000;

/**
 * Runs a Git command in the session source; its result says whether it succeeded, and its output. `input`: what Git
 * reads on its standard input (a patch `git apply -` lays on).
 */
function sourceGit(sourceRoot, args, { input } = {}) {
  return runSourceCommand("git", ["-C", sourceRoot, ...args], {
    cwd: sourceRoot,
    gitSafeDirectories: [sourceRoot],
    ...(input === undefined ? {} : { input }),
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
 * Records that Vibe64 sent the plan's Review and Deslop (assistantRoutingRecords.js planReviewMessage): the time it was
 * sent. Writes nothing but the session's record: no snapshot of its working tree (24 Dec 2026: a snapshot of a tree
 * with ~1,300 changed files took 6 to 9 s, for the deep-run gate that is gone).
 * @param {{ writeMetadataValue: Function }} store
 * @param {{ sessionId: string }} session
 */
async function rememberPlanReviewSent(store, session) {
  await store.writeMetadataValue(session.sessionId, PLAN_REVIEW_METADATA, new Date().toISOString());
}

/**
 * Whether the current plan's Review and Deslop was sent (rememberPlanReviewSent), so a resumed or retried review goes on
 * from where it stopped (assistantRoutingRecords.js prepareFollowup); a new plan's base clears it.
 * @param {{ readMetadataValue: Function }} store
 * @param {{ sessionId: string }} session
 */
async function planReviewSent(store, session) {
  return Boolean(String(await store.readMetadataValue(session.sessionId, PLAN_REVIEW_METADATA) || ""));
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
  planReviewSent,
  planStartCommit,
  planStartCopies,
  rememberAfterPlanBase,
  rememberPlanReviewSent,
  sourceGit
};
