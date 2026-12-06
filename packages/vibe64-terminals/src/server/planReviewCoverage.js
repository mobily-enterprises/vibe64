// Whether a finished plan's Review and Deslop covered exactly what Genesis's own Review and Deslop since their last
// recorded run would have, so Vibe64 may record them as completed: automatically once a plan whose Verification passed
// finishes, or by the person's Mark done in Passes. The proof is Git's, never a guess: the plan's changes started where
// each pass was last recorded, and the session's source is still exactly what the plan's Review and Deslop left. Only
// Genesis's own pass record files may differ in either comparison, as recording itself changes them.
import { PLAN_REVIEW_PASSES } from "@local/vibe64-runtime/shared/assistantFinishing";
import { recordGenesisPassDone } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { writeGitWorktreeTree } from "@local/vibe64-execution/server/gitTurnCheckpoint";
import { failure } from "./assistantRoutingRequests.js";
import { AFTER_PLAN_BASE_METADATA, COMMIT_ID, commitNamed, sourceGit } from "./afterPlanBase.js";

// Where the plan's Review and Deslop left the session: { base, head, content, recorded }, the commit its changes
// started from, the clean commit it left or, left unsaved, the tree of the files it left, and the passes already
// recorded from it, kept until every pass it covers is recorded or a new one replaces it.
const COVERAGE_METADATA = "plan_review_coverage";
// Genesis's committed pass record: the only files recording a pass changes.
const RECORD_FILES = Object.freeze(["genesis/passes.json", "genesis/passes-added.json"]);

/** Whether nothing but Genesis's pass record differs between two trees or commits. */
async function onlyRecordsDiffer(root, from, to) {
  const diff = await sourceGit(root, ["diff", "--name-only", "-z", "--no-renames", from, to, "--"]);
  return diff.ok && diff.stdout.split("\0").filter(Boolean).every((file) => RECORD_FILES.includes(file));
}

/**
 * Whether `from` is in `to`'s history (either's, with `eitherWay`) and nothing but Genesis's pass record changed
 * between them.
 */
async function onlyRecordsBetween(root, from, to, { eitherWay = false } = {}) {
  if (!from || !to) return false;
  if (from === to) return true;
  const ancestor = await sourceGit(root, ["merge-base", "--is-ancestor", from, to]);
  if (!ancestor.ok && !(eitherWay && (await sourceGit(root, ["merge-base", "--is-ancestor", to, from])).ok)) return false;
  return onlyRecordsDiffer(root, from, to);
}

/**
 * The tree of every file in the source, untracked ones included, written through an index of its own so the
 * session's index is never touched; "" when Git can't write it.
 */
async function contentTree(root) {
  try {
    return await writeGitWorktreeTree({ runCommand: runVibe64Command, worktreePath: root });
  } catch {
    return "";
  }
}

/** Whether the working tree holds no change but Genesis's pass record, untracked files included. */
async function cleanButRecords(root) {
  const status = await sourceGit(root, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]);
  return status.ok && status.stdout.split("\0").filter(Boolean).every((entry) => RECORD_FILES.includes(entry.slice(3)));
}

/** The saved coverage, its `recorded` passes in PLAN_REVIEW_PASSES order, or null when there is none or it is unreadable. */
function readCoverage(text) {
  try {
    const value = JSON.parse(text || "null");
    if (!value || !COMMIT_ID.test(value.base || "")) return null;
    return { ...value, recorded: PLAN_REVIEW_PASSES.filter((id) => Array.isArray(value.recorded) && value.recorded.includes(id)) };
  } catch {
    return null;
  }
}

/**
 * At the plan's Review and Deslop's end, before the plan's base moves on: where its changes started (`base`, the
 * after-plan base its requests named), and the commit it left once the source is clean (`head`), now or after the
 * automatic save (rememberCleanHead). Left unsaved, the files it left (`content`), so the person's own Save of exactly
 * them proves it too. A plan reviewed from no base covers nothing Genesis records, and keeps nothing.
 * @param {{ writeMetadataValue: Function }} store
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {string} base
 */
async function rememberCoverage(store, session, base) {
  const root = sessionSourcePath(session);
  let value = null;
  if (COMMIT_ID.test(base || "") && root) {
    const head = await cleanButRecords(root) ? await commitNamed(root, "HEAD") : "";
    value = { base, head, ...(head ? {} : { content: await contentTree(root) }), at: new Date().toISOString() };
  }
  await store.writeMetadataValue(session.sessionId, COVERAGE_METADATA, value ? JSON.stringify(value) : "");
}

/**
 * Once the finished work is saved: the commit it left, when the source is clean and nothing else changed since the
 * plan's Review and Deslop ended (only the save itself ran in between, under the same lock). The next plan's changes
 * start there too, after the work this plan's Review and Deslop already covered, not where the plan ended unsaved.
 */
async function rememberCleanHead(store, session) {
  const coverage = readCoverage(await store.readMetadataValue(session.sessionId, COVERAGE_METADATA));
  const root = sessionSourcePath(session);
  if (!coverage || coverage.head || !root || !await cleanButRecords(root)) return;
  const head = await commitNamed(root, "HEAD");
  if (!head) return;
  await store.writeMetadataValue(session.sessionId, COVERAGE_METADATA, JSON.stringify({ ...coverage, head }));
  await store.writeMetadataValue(session.sessionId, AFTER_PLAN_BASE_METADATA, head);
}

/**
 * Which of Review and Deslop the plan's Review and Deslop covered exactly, by pass id, with the reason for each that it
 * didn't: Genesis has a run since the pass's last recorded run (a pass never recorded has none, so a plan never covers
 * it), only Genesis's pass record changed between that run's commit and the plan's base, the source holds no change
 * but the pass record, and only the pass record changed since the plan's Review and Deslop left it (since its saved
 * commit or, left unsaved, from the files it left to the commit the person saved). A pass already recorded from this
 * plan's Review and Deslop is covered no more.
 * @param {{ metadata?: Record<string, string> }} session
 * @param {{ passes: object[] }} listing Genesis's passes for the session
 * @returns {Promise<Record<string, { covered: boolean, reason: string }>>}
 */
async function planReviewCoverage(session, listing) {
  const root = sessionSourcePath(session);
  const coverage = readCoverage(session.metadata?.[COVERAGE_METADATA]);
  const answer = (reason) => Object.fromEntries(PLAN_REVIEW_PASSES.map((id) => [id, { covered: false, reason }]));
  if (!root || !coverage) return answer("No finished plan's Review and Deslop is waiting to be recorded.");
  const unsaved = "The plan's work was not saved cleanly after its Review and Deslop: save it as the review left it.";
  if (!coverage.head && !COMMIT_ID.test(coverage.content || "")) return answer(unsaved);
  if (!await cleanButRecords(root)) {
    return answer(coverage.head ? "The session has changes the plan's Review and Deslop didn't review." : unsaved);
  }
  const head = await commitNamed(root, "HEAD");
  const unchanged = coverage.head ? await onlyRecordsBetween(root, coverage.head, head)
    : Boolean(head) && await onlyRecordsDiffer(root, coverage.content, head);
  if (!unchanged) return answer("The session changed since the plan's Review and Deslop.");
  const result = {};
  for (const id of PLAN_REVIEW_PASSES) {
    const pass = listing.passes.find((entry) => entry.id === id);
    if (coverage.recorded.includes(id)) {
      result[id] = { covered: false, reason: `${pass?.title || id} is already recorded as completed for this plan.` };
      continue;
    }
    const since = pass?.runs?.find((run) => run.id === "since-last");
    if (!since?.commit) {
      result[id] = { covered: false, reason: `${pass?.title || id} has no recorded run to continue from: run it over the whole app first.` };
      continue;
    }
    // Genesis's record of its last run may come before the plan's base or, saved on its own after it, just after.
    const covered = await onlyRecordsBetween(root, await commitNamed(root, since.commit), coverage.base, { eitherWay: true });
    result[id] = covered ? { covered: true, reason: "" }
      : { covered: false, reason: `The plan's changes didn't start at ${pass.title}'s last recorded run: other work came between.` };
  }
  return result;
}

/**
 * Records the covered passes among `ids` as completed through Genesis, refusing with the reason, before any write, a
 * pass the plan's Review and Deslop didn't cover exactly. The record files change in the working tree; the project's
 * Save commits them. The coverage remembers the passes recorded, and is used up once both are. Work the person saved
 * by hand moves the next plan's base to that saved commit, as the automatic save does.
 * @param {{ writeMetadataValue: Function }} store
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ passes: object[] }} listing
 * @param {string[]} ids
 * @param {{ recordPass?: typeof recordGenesisPassDone }} [options] recordPass: Genesis's `passes done`
 * @returns {Promise<string[]>} the ids recorded
 */
async function recordCoveredPasses(store, session, listing, ids, { recordPass = recordGenesisPassDone } = {}) {
  const coverage = await planReviewCoverage(session, listing);
  const asked = PLAN_REVIEW_PASSES.filter((id) => ids.includes(id));
  if (!asked.length || ids.some((id) => !PLAN_REVIEW_PASSES.includes(id))) {
    throw failure("Only Review and Deslop can be marked done, after a plan's Review and Deslop.", "vibe64_plan_review_pass_unknown");
  }
  const refused = asked.find((id) => !coverage[id].covered);
  if (refused) throw failure(coverage[refused].reason, "vibe64_plan_review_not_covered");
  const root = sessionSourcePath(session);
  for (const pass of asked) await recordPass({ projectRoot: root, pass });
  const kept = readCoverage(session.metadata?.[COVERAGE_METADATA]);
  // Saved by hand rather than by the automatic save (rememberCleanHead): the proof just established that HEAD is the
  // work the review left, so the next plan's changes start there.
  if (!kept.head) {
    const head = await commitNamed(root, "HEAD");
    if (head) await store.writeMetadataValue(session.sessionId, AFTER_PLAN_BASE_METADATA, head);
  }
  const recorded = PLAN_REVIEW_PASSES.filter((id) => kept.recorded.includes(id) || asked.includes(id));
  const value = recorded.length === PLAN_REVIEW_PASSES.length ? "" : JSON.stringify({ ...kept, recorded });
  await store.writeMetadataValue(session.sessionId, COVERAGE_METADATA, value);
  return asked;
}

export {
  COVERAGE_METADATA,
  planReviewCoverage,
  recordCoveredPasses,
  rememberCleanHead,
  rememberCoverage
};
