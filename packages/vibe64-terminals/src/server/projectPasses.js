import { readFile } from "node:fs/promises";
import path from "node:path";

import { listGenesisPasses } from "@local/vibe64-genesis/server";
import { serializeByKey, writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isMissingPathError, vibe64Error } from "@local/vibe64-core/server/core";
import { resolveProjectRuntimeRoot } from "@local/vibe64-core/server/projectState";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { FULL_TEST_SUITE_ID, passRunsOnlyWhenNamed } from "@local/vibe64-runtime/shared/assistantFinishing";
import { vibe64Result } from "./terminalShared.js";
import { readFullTestSuitePass } from "./fullTestSuiteRecord.js";
import { listSessionPasses } from "./planPasses.js";
import { planReviewCoverage, recordCoveredPasses } from "./planReviewCoverage.js";
import { sessionAssistantWorking } from "./serviceSessionRecords.js";

/** @typedef {Awaited<ReturnType<typeof listGenesisPasses>>["passes"][number]} GenesisPass */
/**
 * What the project remembers about one pass's suggestion; every field is an ISO time. When a pass
 * last completed is Genesis's record, never this one.
 * @typedef {{ snoozedUntil?: string, dismissedAt?: string }} ProjectPassRecord
 */

const PROJECT_PASSES_FILE = "pass-suggestions.json";
const DAY_MS = 24 * 60 * 60 * 1000;
// "Later" on a suggestion hides it for this long.
const PASS_SNOOZE_DAYS = 7;
// Vibe64's interval for each of Genesis's recommendation hints: a pass is due once this many days
// have passed since it last completed and the app has had this many commits since. A pass that
// never completed is due once the app has this many commits in all. A pass Genesis runs only when a
// person names it ("on-request", or a Genesis up to 1.10.41's "first-version") has none: it is never due.
const PASS_INTERVALS = Object.freeze({
  "after-change": Object.freeze({ days: 7, commits: 20 }),
  periodic: Object.freeze({ days: 21, commits: 30 })
});
const passInterval = (pass) => PASS_INTERVALS[Object.hasOwn(PASS_INTERVALS, pass.recommend?.when) ? pass.recommend.when : "periodic"];
const COMMIT_COUNT_TIMEOUT_MS = 15_000;
// The project's full test suite competes with the passes for the one suggestion under its reserved id
// (FULL_TEST_SUITE_ID), as a pass Genesis would recommend after change; its Later and Dismiss are kept as a pass's are.
// It is not a Genesis pass.
const FULL_TEST_SUITE_RECOMMEND = Object.freeze({ when: "after-change" });
const recordUpdates = new Map();

function projectPassesPath(projectRuntimeRoot) {
  return path.join(resolveProjectRuntimeRoot({ projectRuntimeRoot }), "settings", PROJECT_PASSES_FILE);
}

const isoTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : "";

/**
 * The project's pass records, by pass id: any snooze or dismissal of its suggestion. A project
 * whose suggestions were never snoozed or dismissed has none.
 * @param {string} projectRuntimeRoot
 * @returns {Promise<Record<string, ProjectPassRecord>>}
 */
async function readProjectPassRecords(projectRuntimeRoot) {
  let stored;
  try {
    stored = JSON.parse(await readFile(projectPassesPath(projectRuntimeRoot), "utf8"));
  } catch (error) {
    if (isMissingPathError(error)) return {};
    if (error instanceof SyntaxError) {
      throw vibe64Error("The project's pass suggestion settings are not valid JSON.", "vibe64_project_passes_invalid");
    }
    throw error;
  }
  const passes = stored?.passes && typeof stored.passes === "object" ? stored.passes : {};
  return Object.fromEntries(Object.entries(passes).map(([id, record]) => [id, Object.fromEntries(
    ["snoozedUntil", "dismissedAt"].flatMap((field) => isoTime(record?.[field]) ? [[field, record[field]]] : [])
  )]));
}

/**
 * Replaces one pass's record with what change returns for it, one change per project at a time.
 * @param {string} projectRuntimeRoot
 * @param {string} passId
 * @param {(record: ProjectPassRecord) => ProjectPassRecord} change
 */
async function updateProjectPassRecord(projectRuntimeRoot, passId, change) {
  const filePath = projectPassesPath(projectRuntimeRoot);
  return serializeByKey(recordUpdates, filePath, async () => {
    const passes = await readProjectPassRecords(projectRuntimeRoot);
    passes[passId] = change(passes[passId] || {});
    await writeJsonFileAtomic(filePath, { passes }, { fileMode: vibe64SharedModes().file });
    return passes[passId];
  });
}

/**
 * The suggestion rule, kept simple on purpose. A pass is due once its interval's days have passed
 * since its last completed run (Genesis's lastRun) and the app has had its interval's commits
 * since; a pass that never completed, once the app has that many commits in all. A snoozed pass waits
 * for its snooze to end, and a dismissed one until it completes again; a pass the project's own
 * Genesis cannot run, or one Genesis runs only when a person names it, is never due. Of the passes
 * due, one that never completed comes first, then the most overdue for its interval; a tie keeps
 * Genesis's order.
 * @param {Array<GenesisPass & { commitsSince: number | null, snoozedUntil: string, dismissed: boolean }>} passes
 * @param {number} [now]
 */
function passRecommendation(passes, now = Date.now()) {
  const overdue = (pass) => pass.lastRun ? (now - Date.parse(pass.lastRun)) / DAY_MS / passInterval(pass).days : Infinity;
  return passes.filter((pass) => !pass.unavailable && !passRunsOnlyWhenNamed(pass) && pass.commitsSince !== null && !pass.dismissed &&
    !(Date.parse(pass.snoozedUntil) > now) && pass.commitsSince >= passInterval(pass).commits && overdue(pass) >= 1)
    .reduce((chosen, pass) => !chosen || overdue(pass) > overdue(chosen) ? pass : chosen, null);
}

/**
 * Commits in the session source's history (HEAD), only those since a time when one is given;
 * null when the source cannot answer.
 * @param {string} sourceRoot
 * @param {string} [since] an ISO time
 * @returns {Promise<number | null>}
 */
async function countSessionCommits(sourceRoot, since = "") {
  if (!sourceRoot) return null;
  const result = await runSourceCommand("git", [
    "-C", sourceRoot, "rev-list", "--count", ...(since ? [`--since=${since}`] : []), "HEAD"
  ], { cwd: sourceRoot, gitSafeDirectories: [sourceRoot], runtimes: ["git"], timeout: COMMIT_COUNT_TIMEOUT_MS });
  const count = Number(result.stdout.trim());
  return result.ok && Number.isSafeInteger(count) ? count : null;
}

/**
 * The chat's Passes list: the passes Genesis offers with when each last completed in this project, the
 * runs Genesis offers for each, the commits since, the order several passes run in, which of Review and
 * Deslop a finished plan covered (Mark done), why the Genesis serving the project runs none (when it
 * cannot), when the project's full test suite last passed (fullTestSuiteRecord.js) with the commits since, and the one
 * suggestion the rule picks, which may be the full test suite; and the suggestion's Later and Dismiss, and Mark done.
 * Each answers as a route does: a refusal is a failure result, not a thrown error.
 * @param {object} dependencies
 * @param {(sessionId: string) => Promise<{ runtime: { stateRoot: string }, session: object }>} dependencies.sessionContext
 * @param {(sessionId: string, operation: (context: { runtime: object, session: object }) => Promise<unknown>) => Promise<unknown>}
 *   dependencies.runSessionWrite Runs Mark done inside the session's agent-write lock, with the session read under it,
 *   refusing (a 409) while a Save, an Update or another source write holds it.
 * @param {typeof countSessionCommits} [dependencies.countCommits]
 * @param {typeof listGenesisPasses} [dependencies.listPasses]
 * @param {() => number} [dependencies.now]
 */
function createProjectPasses({
  sessionContext,
  runSessionWrite,
  countCommits = countSessionCommits,
  listPasses = listGenesisPasses,
  now = Date.now
}) {
  /** @param {string} sessionId */
  function readSessionPasses(sessionId) {
    return vibe64Result(() => readPasses(sessionId));
  }

  async function readPasses(sessionId) {
    const { runtime, session } = await sessionContext(sessionId);
    const sourceRoot = sessionSourcePath(session);
    const [{ unavailable, passes: genesisPasses, master }, records, suitePass] = await Promise.all([
      listSessionPasses(listPasses, session),
      readProjectPassRecords(runtime.stateRoot),
      readFullTestSuitePass(runtime.stateRoot)
    ]);
    // Passes that last completed at the same time share one count.
    const counts = new Map();
    const commitsSince = (lastRun) => {
      if (!counts.has(lastRun)) counts.set(lastRun, countCommits(sourceRoot, lastRun));
      return counts.get(lastRun);
    };
    // A suggestion's snooze, and its dismissal, which lasts until the pass completes (or the suite passes) again.
    const suggestionState = (id, lastRun) => {
      const record = records[id] || {};
      return {
        snoozedUntil: record.snoozedUntil || "",
        dismissed: Boolean(record.dismissedAt) && !(Date.parse(lastRun) > Date.parse(record.dismissedAt))
      };
    };
    const lastPassedAt = suitePass?.lastPassedAt || null;
    const [passes, fullTestSuite] = await Promise.all([
      Promise.all(genesisPasses.map(async (pass) => ({
        ...pass, commitsSince: await commitsSince(pass.lastRun || ""), ...suggestionState(pass.id, pass.lastRun)
      }))),
      (async () => ({
        lastPassedAt, commitsSince: await commitsSince(lastPassedAt || ""), ...suggestionState(FULL_TEST_SUITE_ID, lastPassedAt)
      }))()
    ]);
    const recommended = passRecommendation([...passes, {
      id: FULL_TEST_SUITE_ID, lastRun: lastPassedAt, recommend: FULL_TEST_SUITE_RECOMMEND, ...fullTestSuite
    }], now());
    // Review and Deslop a finished plan's Review and Deslop covered exactly: Mark done records them.
    const coverage = await planReviewCoverage(session, { passes: genesisPasses }).catch(() => ({}));
    // Genesis's Master pass gives the order several passes run in; it is never suggested.
    return {
      ok: true,
      sessionId,
      unavailable,
      passes,
      master: { passes: master?.passes || [] },
      markDone: Object.fromEntries(Object.entries(coverage).map(([id, { covered }]) => [id, covered])),
      fullTestSuite,
      recommendation: recommended ? recommended.id : ""
    };
  }

  /**
   * Mark done: records Review and Deslop as completed through Genesis when a finished plan's Review and Deslop covered
   * exactly the changes since their last recorded run (planReviewCoverage.js), refused with the reason before any write
   * otherwise. The record files change in the session's source, and Save commits them. The proof and the record are
   * one step under the session's agent-write lock, so no Save or Update moves the source between them, and never while
   * the AI is at work, which could change the source the proof was just read from.
   * @param {string} sessionId
   * @param {{ passIds: string[] }} input
   */
  function markPassesDone(sessionId, input) {
    return vibe64Result(async () => {
      await runSessionWrite(sessionId, async ({ runtime, session }) => {
        if (sessionAssistantWorking(session)) {
          const message = "Wait for the assistant to finish before marking passes done.";
          throw vibe64Error(message, "vibe64_plan_review_assistant_working", { status: 409 });
        }
        await recordCoveredPasses(runtime.store, session, await listSessionPasses(listPasses, session), input.passIds);
      });
      return readPasses(sessionId);
    });
  }

  /**
   * Later snoozes a pass's suggestion for a week; Dismiss hides it until the pass completes again. The full test suite's
   * reminder (FULL_TEST_SUITE_ID) takes both too, its Dismiss lasting until the suite passes again.
   * @param {string} sessionId
   * @param {{ passId: string, action: "snooze" | "dismiss" }} input
   */
  function changePassRecommendation(sessionId, input) {
    return vibe64Result(() => changeRecommendation(sessionId, input));
  }

  async function changeRecommendation(sessionId, input) {
    const { runtime, session } = await sessionContext(sessionId);
    const known = input.passId === FULL_TEST_SUITE_ID
      || (await listSessionPasses(listPasses, session)).passes.some(({ id }) => id === input.passId);
    if (!known) {
      throw vibe64Error("That pass is not available in this project.", "vibe64_project_pass_unknown");
    }
    const at = now();
    await updateProjectPassRecord(runtime.stateRoot, input.passId, (record) => ({
      ...record,
      ...(input.action === "snooze"
        ? { snoozedUntil: new Date(at + PASS_SNOOZE_DAYS * DAY_MS).toISOString() }
        : { dismissedAt: new Date(at).toISOString() })
    }));
    return readPasses(sessionId);
  }

  return Object.freeze({
    readSessionPasses,
    changePassRecommendation,
    markPassesDone
  });
}

export {
  PASS_INTERVALS,
  PASS_SNOOZE_DAYS,
  countSessionCommits,
  createProjectPasses,
  passRecommendation,
  readProjectPassRecords
};
