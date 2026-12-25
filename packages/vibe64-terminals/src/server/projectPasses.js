import { readFile, rename } from "node:fs/promises";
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
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { readFullTestSuitePass } from "./fullTestSuiteRecord.js";
import { decidePassFiles as decideLedgerFiles, openPassFiles } from "./passLedgerPerson.js";
import { listSessionPasses } from "./planPasses.js";
import { passRecordState } from "./passRunPage.js";
import { sourceGit } from "./readCoverage/sourceGit.js";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";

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
// have passed since it last completed and this many files have changed since the commit that run
// started from. A pass that never completed is due once the app has this many files in all. A pass
// Genesis runs only when a person names it ("on-request", or a Genesis up to 1.10.41's
// "first-version") has none: it is never due. The full test suite, whose record keeps only a time,
// counts commits against the same numbers.
const PASS_INTERVALS = Object.freeze({
  "after-change": Object.freeze({ days: 7, changes: 20 }),
  periodic: Object.freeze({ days: 21, changes: 30 })
});
const passInterval = (pass) => PASS_INTERVALS[Object.hasOwn(PASS_INTERVALS, pass.recommend?.when) ? pass.recommend.when : "periodic"];
const COUNT_TIMEOUT_MS = 15_000;
// A commit as Genesis names one: its hash, in full or abbreviated.
const COMMIT_HASH = /^[0-9a-f]{7,64}$/u;
// The project's full test suite competes with the passes for the one suggestion under its reserved id
// (FULL_TEST_SUITE_ID), as a pass Genesis would recommend after change; its Later and Dismiss are kept as a pass's are.
// It is not a Genesis pass.
const FULL_TEST_SUITE_RECOMMEND = Object.freeze({ when: "after-change" });
const recordUpdates = new Map();
// The sessions' sources whose Genesis listing is kept, the latest used last.
const LISTINGS_KEPT = 32;

/**
 * What a session's Genesis pass listing reads at: its source's HEAD and pass record files (passRunPage.js
 * passRecordState), and each connected copy's HEAD, whose files a run is sized over too.
 * @param {string} sourceRoot
 * @param {string[]} connectedRoots
 */
async function listingState(sourceRoot, connectedRoots) {
  const heads = await Promise.all(connectedRoots.map((root) => sourceGit(root, ["rev-parse", "--verify", "HEAD^{commit}"])));
  return [await passRecordState(sourceRoot), ...connectedRoots.map((root, index) => `${root}\0${heads[index].trim()}`)].join("\0");
}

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
      throw vibe64Error(
        `The project's pass suggestion settings (settings/${PROJECT_PASSES_FILE}) are not valid JSON. Remove that file to start again.`,
        "vibe64_project_passes_invalid"
      );
    }
    throw error;
  }
  const passes = stored?.passes && typeof stored.passes === "object" ? stored.passes : {};
  return Object.fromEntries(Object.entries(passes).map(([id, record]) => [id, Object.fromEntries(
    ["snoozedUntil", "dismissedAt"].flatMap((field) => isoTime(record?.[field]) ? [[field, record[field]]] : [])
  )]));
}

/**
 * The pass records the Passes list works from: a settings file that cannot be read is no snooze or dismissal at all,
 * so the list still opens (and Later or Dismiss keeps that file aside: readProjectPassRecordsForChange).
 * @param {string} projectRuntimeRoot
 * @returns {Promise<Record<string, ProjectPassRecord>>}
 */
async function readUsableProjectPassRecords(projectRuntimeRoot) {
  try {
    return await readProjectPassRecords(projectRuntimeRoot);
  } catch (error) {
    if (error?.code === "vibe64_project_passes_invalid") return {};
    throw error;
  }
}

/**
 * The project's pass records for a change to them. A settings file that cannot be read is moved aside first, to a
 * `.damaged-<time>` copy beside it, so the change writes a fresh file and never overwrites the records it held.
 * @param {string} projectRuntimeRoot
 * @param {{ warn: Function }} logger
 * @returns {Promise<Record<string, ProjectPassRecord>>}
 */
async function readProjectPassRecordsForChange(projectRuntimeRoot, logger) {
  try {
    return await readProjectPassRecords(projectRuntimeRoot);
  } catch (error) {
    if (error?.code !== "vibe64_project_passes_invalid") throw error;
    const filePath = projectPassesPath(projectRuntimeRoot);
    const keptAt = `${filePath}.damaged-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
    await rename(filePath, keptAt);
    logger.warn({ filePath, keptAt }, "The pass suggestion settings were not valid JSON: kept them aside and started a fresh file.");
    return {};
  }
}

/**
 * Replaces one pass's record with what change returns for it, one change per project at a time.
 * @param {string} projectRuntimeRoot
 * @param {string} passId
 * @param {(record: ProjectPassRecord) => ProjectPassRecord} change
 * @param {{ warn: Function }} logger
 */
async function updateProjectPassRecord(projectRuntimeRoot, passId, change, logger) {
  const filePath = projectPassesPath(projectRuntimeRoot);
  return serializeByKey(recordUpdates, filePath, async () => {
    const passes = await readProjectPassRecordsForChange(projectRuntimeRoot, logger);
    passes[passId] = change(passes[passId] || {});
    await writeJsonFileAtomic(filePath, { passes }, { fileMode: vibe64SharedModes().file });
    return passes[passId];
  });
}

/**
 * The suggestion rule, kept simple on purpose. A pass is due once its interval's days have passed
 * since its last completed run (Genesis's lastRun) and its changes since reach its interval's;
 * a pass that never completed, once its changes in all do. A pass's changes are files, the full test
 * suite's commits (`changes`, from readPasses); with no count, nothing is due. A snoozed pass waits
 * for its snooze to end, and a dismissed one until it completes again; a pass the project's own
 * Genesis cannot run, or one Genesis runs only when a person names it, is never due. Of the passes
 * due, one that never completed comes first, then the most overdue for its interval; a tie keeps
 * Genesis's order.
 * @param {Array<GenesisPass & { changes: number | null, snoozedUntil: string, dismissed: boolean }>} passes
 * @param {number} [now]
 */
function passRecommendation(passes, now = Date.now()) {
  const overdue = (pass) => pass.lastRun ? (now - Date.parse(pass.lastRun)) / DAY_MS / passInterval(pass).days : Infinity;
  return passes.filter((pass) => !pass.unavailable && !passRunsOnlyWhenNamed(pass) && Number.isSafeInteger(pass.changes) &&
    !pass.dismissed && !(Date.parse(pass.snoozedUntil) > now) && pass.changes >= passInterval(pass).changes && overdue(pass) >= 1)
    .reduce((chosen, pass) => !chosen || overdue(pass) > overdue(chosen) ? pass : chosen, null);
}

/** Runs a read-only Git command in the session source: its output, or null when the source cannot answer. */
async function sourceGitOutput(sourceRoot, args) {
  const options = { cwd: sourceRoot, gitSafeDirectories: [sourceRoot], runtimes: ["git"], timeout: COUNT_TIMEOUT_MS };
  const result = await runSourceCommand("git", ["-C", sourceRoot, ...args], options);
  return result.ok ? result.stdout : null;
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
  const output = await sourceGitOutput(sourceRoot, ["rev-list", "--count", ...(since ? [`--since=${since}`] : []), "HEAD"]);
  const count = Number(output?.trim());
  return output !== null && Number.isSafeInteger(count) ? count : null;
}

/**
 * Files that differ between a commit and the session source's HEAD (`git diff --name-only`); with
 * no commit, every file in HEAD. Null when the source cannot answer, or for a name that is not a
 * commit hash.
 * @param {string} sourceRoot
 * @param {string} [commit] a commit hash, in full or abbreviated
 * @returns {Promise<number | null>}
 */
async function countChangedFiles(sourceRoot, commit = "") {
  if (!sourceRoot || (commit && !COMMIT_HASH.test(commit))) return null;
  const output = await sourceGitOutput(sourceRoot, commit
    ? ["diff", "--name-only", "-z", commit, "HEAD", "--"]
    : ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  return output === null ? null : output.split("\0").filter(Boolean).length;
}

/**
 * The chat's Passes list: the passes Genesis offers with when each last completed in this project, the
 * runs Genesis offers for each, the files changed since (filesSince), the order several passes run in, why the
 * Genesis serving the project runs none (when it cannot), when the project's full test suite last passed
 * (fullTestSuiteRecord.js) with the commits since, and the one suggestion the rule picks, which may be the full test
 * suite; the session's running pass with the files its AI left out that wait for the person (passLedgerPerson.js); and
 * the suggestion's Later and Dismiss, and the person's Leave out and Add of a running pass's files. Nothing here records
 * a pass: a pass's last completed run moves only when the pass itself runs, never for a plan's Review and Deslop. Each
 * answers as a route does: a refusal is a failure result, not a thrown error.
 * @param {object} dependencies
 * @param {(sessionId: string) => Promise<{ runtime: { stateRoot: string }, session: object }>} dependencies.sessionContext
 * @param {typeof countSessionCommits} [dependencies.countCommits]
 * @param {typeof countChangedFiles} [dependencies.countFiles]
 * @param {typeof listGenesisPasses} [dependencies.listPasses]
 * @param {(change: { sessionId: string, sourceRoot: string }) => unknown} dependencies.ledgerChanged told after the
 *   person's decision changed a pass's ledger, never waited on: the session's pass pages follow it (passRunPage.js)
 * @param {() => number} [dependencies.now]
 */
function createProjectPasses({
  sessionContext,
  countCommits = countSessionCommits,
  countFiles = countChangedFiles,
  listPasses = listGenesisPasses,
  ledgerChanged,
  logger = console,
  now = Date.now
}) {
  /** The session's plan context, where its passes' ledgers are. */
  const planContext = (runtime, session, sessionId) => ({ runtime, session: { ...session, sessionId } });

  // Each session source's last Genesis listing, by the state it was made at (listingState), shared by the reads that
  // overlap it: Genesis's listing walks the whole source to size each pass's runs (about 200 ms on 6,000 files, and
  // every open Passes page asked for it on each idle; 25 Dec 2026), and it changes only with a commit or a pass record.
  const listings = new Map();

  /**
   * Genesis's passes for the session, asked again only once its source's HEAD, a pass record file or a connected
   * copy's HEAD changed. A session without a source, or whose state can't be read, is asked every time; a listing that
   * fails is not kept.
   * @param {object} session
   */
  async function sessionListing(session) {
    const sourceRoot = sessionSourcePath(session);
    const state = sourceRoot ? await listingState(sourceRoot, sessionConnectedRoots(session)).catch(() => null) : null;
    if (!state) return listSessionPasses(listPasses, session);
    const kept = listings.get(sourceRoot);
    if (kept?.state === state) return kept.listing;
    const listing = listSessionPasses(listPasses, session);
    listings.delete(sourceRoot);
    listings.set(sourceRoot, { state, listing });
    if (listings.size > LISTINGS_KEPT) listings.delete(listings.keys().next().value);
    listing.catch(() => {
      if (listings.get(sourceRoot)?.listing === listing) listings.delete(sourceRoot);
    });
    return listing;
  }

  /** @param {string} sessionId */
  function readSessionPasses(sessionId) {
    return vibe64Result(() => readPasses(sessionId));
  }

  async function readPasses(sessionId) {
    const { runtime, session } = await sessionContext(sessionId);
    const sourceRoot = sessionSourcePath(session);
    const [{ unavailable, passes: genesisPasses, master }, records, suitePass, ledger] = await Promise.all([
      sessionListing(session),
      readUsableProjectPassRecords(runtime.stateRoot),
      readFullTestSuitePass(runtime.stateRoot),
      // A ledger that can't be read leaves Passes without the running pass, never unlisted.
      (async () => openPassFiles(passLedgerDirectory(planContext(runtime, session, sessionId))))().catch(() => null)
    ]);
    // A pass's files changed since the commit its last completed run started from: Genesis's since-last run carries
    // it, while it is in HEAD's history. A pass that never completed counts every file in HEAD. One whose record names
    // no such commit (a record with only a time, or a commit no longer in HEAD's history) has no count, never one
    // guessed from its time. Passes that count from the same commit share one count.
    const counts = new Map();
    const filesSince = (pass) => {
      const commit = pass.lastRun ? pass.runs?.find(({ id }) => id === "since-last")?.commit : "";
      if (typeof commit !== "string") return null;
      if (!counts.has(commit)) counts.set(commit, countFiles(sourceRoot, commit));
      return counts.get(commit);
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
    // The full test suite's record keeps only a time, so it counts the commits since.
    const [passes, fullTestSuite] = await Promise.all([
      Promise.all(genesisPasses.map(async (pass) => ({
        ...pass, filesSince: await filesSince(pass), ...suggestionState(pass.id, pass.lastRun)
      }))),
      (async () => ({
        lastPassedAt, commitsSince: await countCommits(sourceRoot, lastPassedAt || ""), ...suggestionState(FULL_TEST_SUITE_ID, lastPassedAt)
      }))()
    ]);
    const suiteEntry = { id: FULL_TEST_SUITE_ID, lastRun: lastPassedAt, recommend: FULL_TEST_SUITE_RECOMMEND, ...fullTestSuite };
    const recommended = passRecommendation([
      ...passes.map((pass) => ({ ...pass, changes: pass.filesSince })),
      { ...suiteEntry, changes: fullTestSuite.commitsSince }
    ], now());
    // Genesis's Master pass gives the order several passes run in, and its runs, which Passes' Run sends when every pass
    // is selected; it is never suggested.
    return {
      ok: true,
      sessionId,
      unavailable,
      passes,
      master: { ...master, passes: master?.passes || [] },
      fullTestSuite,
      recommendation: recommended ? recommended.id : "",
      ledger
    };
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
      || (await sessionListing(session)).passes.some(({ id }) => id === input.passId);
    if (!known) {
      throw vibe64Error("That pass is not available in this project.", "vibe64_project_pass_unknown");
    }
    const at = now();
    await updateProjectPassRecord(runtime.stateRoot, input.passId, (record) => ({
      ...record,
      ...(input.action === "snooze"
        ? { snoozedUntil: new Date(at + PASS_SNOOZE_DAYS * DAY_MS).toISOString() }
        : { dismissedAt: new Date(at).toISOString() })
    }), logger);
    return readPasses(sessionId);
  }

  /**
   * The person's Leave out or Add of files of the session's running pass, from Passes (a person's act: terminalActions.js),
   * recorded as theirs; answers the pass's files as Passes shows them.
   * @param {string} sessionId
   * @param {{ pass: string, decision: "leave-out" | "add", files: string[] }} input
   */
  function decidePassFiles(sessionId, input) {
    return vibe64Result(async () => {
      const { runtime, session } = await sessionContext(sessionId);
      const sourceRoot = sessionSourcePath(session);
      const decided = await decideLedgerFiles(planContext(runtime, session, sessionId), { ...input, sourceRoot });
      if (decided.changed.length) void ledgerChanged({ sessionId, sourceRoot });
      return { ok: true, sessionId, ...decided };
    });
  }

  return Object.freeze({
    readSessionPasses,
    changePassRecommendation,
    decidePassFiles
  });
}

export {
  PASS_INTERVALS,
  PASS_SNOOZE_DAYS,
  countChangedFiles,
  countSessionCommits,
  createProjectPasses,
  passRecommendation,
  readProjectPassRecords
};
