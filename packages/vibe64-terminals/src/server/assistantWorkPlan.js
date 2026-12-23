import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  MANUAL_PROOF_FORM, PLAN_PROOF_HOW, markdownLines, parseWorkPlanLines, workPlanItemList, workPlanItems, workPlanScope, workPlanStep
} from "../shared/assistantWorkPlan.js";
import { PLAN_STATES } from "../shared/planState.js";
import { PLAN_ITEM_COVERAGE } from "@local/vibe64-runtime/shared/assistantFinishing";
import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { readThroughOf, refuseUnprovenAgentWrite, refuseUnreadLinesDropped } from "./assistantWorkPlanAgentWrites.js";
import { DEEP_RUN_GATED, gatedPlanChange } from "./deepRunPlanGate.js";
import { acceptDeepRunParts, deepRunStatus, readRecord, removeRecord, titleList, writeRecord } from "./deepRunCoverage.js";
import { parseDeepRunPlan } from "./deepRunParts.js";
import { NO_STAGES } from "./planCommandStages.js";
import {
  PAGE_LIMIT, PLAN_LIMIT, planBody, planError, planFileError, planFileProblem, readPlanFile, withPlanFileProblems, writePlan
} from "./assistantWorkPlanFiles.js";
import {
  addQueueEntry, moveQueueEntry, queueView, readQueue, readQueueEntry, readQueueHead, removeQueueEntry, writePaused, writeRunning
} from "./workPlanQueue.js";

// Process-wide: whole pair reads, publication/cleanup of a plan file and changes to its plan queue run
// one at a time per plan path, whichever service asks.
const workPlanLock = createKeyedQueue();
// The deep run views being worked out, by plan folder and plan revision: views of the same plan share one.
// readable-check: allow no-process-state - per-process: this process's computations in flight, dropped as each settles
const deepRunViews = new Map();
// An archived plan does not change: its record names content-addressed plan
// and progress documents. Plan history keeps each archived plan's summary
// while the identities (device, inode, size, times) of its record and
// documents stay the same, so listing history reads in full only the plans
// archived or changed since, not every archived plan on every read.
const HISTORY_SUMMARY_LIMIT = 4096;
/** @type {Map<string, { identities: string, documents: string[], summary: Record<string, unknown> }>} */
// readable-check: allow no-process-state - per-process: archived plans' summaries, kept while their files keep their identity
const historySummaries = new Map();

// A refusal names at most this many unproven items, each cut to this many characters.
const UNPROVEN_NAMED = 8;
const UNPROVEN_ITEM_CHARACTERS = 120;
/** An item's title as a refusal names it: cut to UNPROVEN_ITEM_CHARACTERS. */
function cutTitle(title) {
  const characters = Array.from(String(title || "").trim());
  return characters.length > UNPROVEN_ITEM_CHARACTERS
    ? characters.slice(0, UNPROVEN_ITEM_CHARACTERS - 1).join("") + "…"
    : characters.join("");
}

/**
 * Refuses an agent's write that adds or changes a Checked line other than a proof by hand (MANUAL_PROOF_FORM): an item
 * passes its tests only by a run Vibe64 records (vibe64-helper plan check --item N), never by the agent's word. A
 * Checked line already there (from a plan made before Vibe64 ran item checks) may stay or go.
 */
function refuseClaimedChecks(before, after) {
  const earlier = workPlanItems(before).items;
  const claimed = workPlanItems(after).items.find((entry) =>
    entry.checkedBy && !entry.byHand && entry.checkedBy !== earlier[entry.item - 1]?.checkedBy);
  if (!claimed) return;
  throw planError(
    `Item ${claimed.item} gains a Checked line, a pass no run Vibe64 recorded. Run vibe64-helper plan check ` +
      `--item ${claimed.item}: Vibe64 runs the item's named tests and only its record makes the item Built, tests pass. ` +
      `The one Checked line you write is for an item no automated check can cover: "${MANUAL_PROOF_FORM}".`,
    "vibe64_work_plan_check_unrecorded"
  );
}

/**
 * Refuses an agent's write that ticks an item proven (- [x]) without proof (the owner, 9 Dec 2026: only proven, or not
 * provable / otherwise proved, things go to Review and Deslop): an item is proven once Vibe64 recorded its check passing
 * (`passed`, the source the plan's step and view read), or once its Checked line says how it was proven by hand
 * (MANUAL_PROOF_FORM). A deep run's part is proven by its reads (`proven`, gateDeepRunChange). An item already proven
 * before the write (by its title) keeps its tick. Vibe64's own writes skip it.
 * @param {string} before the plan's text before the write ("" for a new plan)
 * @param {string} after the plan's text the write leaves
 * @param {Iterable<number>} passed the items whose recorded check passed, numbered in `after`
 * @param {Iterable<number>} [proven] the items proven another way (a deep run's parts)
 */
function refuseUnprovenTicks(before, after, passed, proven = []) {
  const earlier = new Set(workPlanItems(before).items.filter((entry) => entry.checked).map((entry) => entry.title));
  const ticked = new Set([...passed, ...proven]);
  const unproven = workPlanItems(after).items
    .filter((entry) => entry.checked && !entry.byHand && !ticked.has(entry.item) && !earlier.has(entry.title));
  if (!unproven.length) return;
  const named = workPlanItemList(unproven.slice(0, UNPROVEN_NAMED).map((entry) => ({ item: entry.item, title: cutTitle(entry.title) })));
  const more = unproven.length > UNPROVEN_NAMED ? `, and ${unproven.length - UNPROVEN_NAMED} more` : "";
  throw planError(
    `Not proven, so not ticked - [x]: ${named}${more}. Vibe64 recorded no passing check for ${unproven.length === 1 ? "it" : "them"}, ` +
      `and no Checked line says how ${unproven.length === 1 ? "it was" : "they were"} proven by hand. For each, ${PLAN_PROOF_HOW} ` +
      "Nothing changed.",
    "vibe64_work_plan_tick_unproven",
    { items: unproven.map((entry) => entry.item) }
  );
}

/** Completion's refusal while checklist items are not yet proven: it names each one and its mark. */
function unprovenItemsError(items) {
  const named = items.slice(0, UNPROVEN_NAMED).map((item) => `“${cutTitle(item.text)}” (${item.built ? "built, not yet proven" : "not done yet"})`);
  const more = items.length > named.length ? `, and ${items.length - named.length} more` : "";
  return planError(
    `The plan's Review and Deslop can complete the plan only when every checklist item is proven (- [x]). Not yet proven: ${named.join(", ")}${more}. ` +
      "Full-tick each item once the review proves it, or leave the plan active and record the gaps in Progress.",
    "vibe64_work_plan_items_unproven",
    { count: items.length }
  );
}

// The Review and Deslop's record, in Progress, of what checks each item (PLAN_ITEM_COVERAGE): its ## Item coverage section,
// one `- N:` line per checklist item, N numbered as the Depends on lines number them.
const ITEM_COVERAGE_HEADING = /^##\s+Item coverage\s*$/iu;
const ITEM_COVERAGE_LINE = /^\s*-\s+(\d+):\s*\S/u;

/**
 * Completion's refusal while Progress records nothing that checks an item, naming those items. A deep run's plan has
 * none to give: its parts are proven by the reads Vibe64 records (deepRunCoverage.js).
 * @param {{ text: string, progressText?: string | null }} plan
 */
function refuseUncoveredItems(plan) {
  if (parseDeepRunPlan(plan.text).request) return;
  const covered = new Set();
  let section = false;
  for (const { line, fenced } of markdownLines(plan.progressText || "")) {
    if (fenced) continue;
    if (/^#{1,2}\s/u.test(line)) section = ITEM_COVERAGE_HEADING.test(line);
    const entry = section && ITEM_COVERAGE_LINE.exec(line);
    if (entry) covered.add(Number(entry[1]));
  }
  const items = workPlanItems(plan.text).items.map((entry) => entry.item).filter((item) => !covered.has(item));
  if (!items.length) return;
  throw planError(
    `Progress records no item coverage for ${items.length === 1 ? "item" : "items"} ${items.join(", ")}. Under ## Item coverage ` +
      `in Progress, write one line for every item: ${PLAN_ITEM_COVERAGE}. Fix any part no test or proof checks, then complete the plan again.`,
    "vibe64_work_plan_coverage_missing",
    { items }
  );
}

function workPlanPath(context) {
  const paths = context.runtime.store.paths(context.session.sessionId);
  const id = context.routingConversationId;
  if (id && !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) throw planError("Invalid plan conversation.", "vibe64_work_plan_conversation_invalid");
  return path.join(id ? path.join(paths.conversationsRoot, id) : paths.sessionRoot, "plans", "current.md");
}

function planDirectory(context) {
  return path.dirname(workPlanPath(context));
}
function pairPath(context, id = "") {
  if (id && !/^[a-f0-9]{64}$/u.test(id)) throw planError("Invalid archived plan identity.", "vibe64_work_plan_archive_id_invalid");
  return id ? path.join(planDirectory(context), "archive", id + ".json") : path.join(planDirectory(context), "current.json");
}
// When the AI last brought the current plan up to date: it wrote the ticks or Progress (or the plan). A mark an
// earlier release's `plan checked` wrote ("checked": nothing needed a change) stays readable. It keeps the session's
// source as it was then, so the plan view can say how many files changed since. A plan replaced or archived drops it.
const MARK_LIMIT = 1024 * 1024;
const MARK_HOWS = Object.freeze(["updated", "checked"]);
function markPath(context) {
  return path.join(planDirectory(context), "updated.json");
}
// The item checks Vibe64 ran for the current plan (planItemChecks.js): one record per item, its latest. A plan replaced
// or archived drops them; an item whose title or Tests line changed since its record has none.
const ITEM_CHECKS_LIMIT = 1024 * 1024;
function itemChecksPath(context) {
  return path.join(planDirectory(context), "item-checks.json");
}
/** The current plan's item check records, latest first per item; [] for none or an unreadable record. */
async function readItemChecks(context) {
  const source = await readPlanFile(itemChecksPath(context), { plainText: true, limit: ITEM_CHECKS_LIMIT }).catch(() => null);
  if (source === null) return [];
  try {
    const parsed = JSON.parse(source);
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.records)) return [];
    return parsed.records.filter((record) => Number.isSafeInteger(record?.item));
  } catch {
    return [];
  }
}
// Each records file's writes, one after another: items' checks run together and each rewrites the whole file.
// readable-check: allow no-process-state - per-process: orders this process's rewrites of each plan's item checks file, one after another
const itemCheckWrites = new Map();
/** Records an item's check, replacing the item's earlier one. */
function writeItemCheck(context, record) {
  const file = itemChecksPath(context);
  const write = (itemCheckWrites.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    const records = [record, ...(await readItemChecks(context)).filter((earlier) => earlier.item !== record.item)];
    await writePlan(file, JSON.stringify({ schemaVersion: 1, records }) + "\n");
  });
  itemCheckWrites.set(file, write);
  return write.finally(() => {
    if (itemCheckWrites.get(file) === write) itemCheckWrites.delete(file);
  });
}
// How much of each current document the agent's plan command printed on a first page that printed less than the
// pair's first PAGE_LIMIT characters (printedPageEnd in agentPlanCommand.js: a page cut to print within 28,000
// characters, or a smaller limit): `{ plan: { revision, seen }, progress: { revision, seen } }`, seen in characters of
// that document at that revision, the smallest such page's for each. A write without readThrough counts as seen only
// those (refuseUnreadLinesDropped; a Review's reread, 23 Dec 2026: a big plan's printed first page,
// item checks and all, ended thousands of characters before PAGE_LIMIT, and a Progress written from it dropped the
// lines in between unrefused). A plan replaced or archived drops it.
function firstPagePath(context) {
  return path.join(planDirectory(context), "first-page.json");
}
/** The record of printed first pages, or null for none (or one in another shape). */
async function readPrintedFirstPage(context) {
  const record = await readPlanRecord(firstPagePath(context));
  return record?.schemaVersion === 1 ? record : null;
}
/**
 * Records where the plan command's printed first page of the current pair ended, when that is before PAGE_LIMIT and
 * before the pair's end, for the revisions the page was read at, if they are still the current ones.
 * @param {object} context
 * @param {{ revision: string, progressRevision: string, totalCharacters: number }} page the first page's answer
 * @param {number} end where its printed page ends, a pair offset
 */
async function recordPrintedFirstPage(context, page, end) {
  if (!(end < PAGE_LIMIT && end < page.totalCharacters)) return;
  await withWorkPlan(context, async () => {
    const current = await readWorkPlanUnlocked(context);
    if (!current || current.revision !== page.revision || (current.progressRevision || "") !== page.progressRevision) return;
    const planCharacters = Array.from(current.text).length;
    const earlier = await readPrintedFirstPage(context);
    const smallest = (kind, revision, seen) => ({ revision,
      seen: earlier?.[kind]?.revision === revision ? Math.min(earlier[kind].seen, seen) : seen });
    await writePlan(firstPagePath(context), JSON.stringify({ schemaVersion: 1,
      plan: smallest("plan", current.revision, Math.min(end, planCharacters)),
      progress: smallest("progress", current.progressRevision || "", Math.max(0, end - planCharacters)) }) + "\n");
  });
}
// The plan's record (shared/planState.js), schemaVersion 2 since 15 Dec 2026: the person's on/off flag, where the plan
// is (Building or Checking), and, when it can't go on by itself, why it waits for the person; none while the plan is
// not running. A plan replaced or archived drops it. Earlier records (schemaVersion 1, with a Stopped state, and an
// older editor's verification.json) are converted by their state upgrade (20261215-plan-on-flag) before this release
// reads plans; a record in any other shape reads as no running plan here.
function planStatePath(context) {
  return path.join(planDirectory(context), "state.json");
}
/** A small JSON record beside the plan, or null when it is missing or can't be read. */
async function readPlanRecord(file) {
  const source = await readPlanFile(file, { plainText: true, limit: ITEM_CHECKS_LIMIT }).catch(() => null);
  try {
    return source === null ? null : JSON.parse(source);
  } catch {
    return null;
  }
}
/**
 * The current plan's record, `{ on, phase, at, part?, waiting?, automaticFix? }`, or null when it is not running (or
 * its record isn't a valid schemaVersion 2 record).
 */
async function readPlanState(context) {
  const record = await readPlanRecord(planStatePath(context));
  if (!validPlanRecord(record)) return null;
  const { schemaVersion: _version, ...planState } = record;
  return planState;
}
/** Whether a record read from state.json is a plan record this release reads: schemaVersion 2, with its flag and phase. */
function validPlanRecord(record) {
  return record?.schemaVersion === 2 && typeof record.on === "boolean" && PLAN_STATES.includes(record.phase) &&
    (record.waiting === undefined || typeof record.waiting?.kind === "string") &&
    (record.automaticFix === undefined || record.automaticFix === "used");
}
/**
 * Whether the session's Main chat plan's final check is running: in its final check and not waiting for the person,
 * read from the plan's one record; every place that shows a session's state, or keeps its project open for it, reads it
 * here. A plan paused during its check still runs it (Pause lets it finish and record its result), so the flag doesn't
 * count here: the check's end removes the record or makes it wait. Context: `{ runtime: { store }, session: { sessionId } }`.
 */
async function planChecking(context) {
  const record = await readPlanState(context);
  return record?.phase === "checking" && !record.waiting;
}
/**
 * The session change a plan's state change publishes (vibe64-core's sessionRealtimeEvents.js): its project pages read
 * the session list again, which shows whether the plan is Checking.
 */
const PLAN_STATE_CHANGED = "plan-state-changed";
/** Whether a plan operation drops the plan's state record: an archive, or a replacement of the current plan. */
function dropsPlanState({ operation, archiveId } = {}) {
  return operation === "archive" || operation === "new" || (operation === "reopen" && Boolean(archiveId));
}
/** Records the current plan's record, schemaVersion 2 (null: not running). */
async function writePlanState(context, planState) {
  if (planState) await writePlan(planStatePath(context), JSON.stringify({ schemaVersion: 2, ...planState }) + "\n");
  else await rm(planStatePath(context), { force: true });
}
// Where the current plan was queued from, when another session of the project queued it (assistantRoutingPlanQueue.js):
// `{ schemaVersion: 1, id, title, from }`, written as the queued plan becomes current, so that session is told when the
// plan pauses or completes. A plan replaced or archived drops it; its archive answers with it (archivedPlan.queuedOrigin).
function queuedOriginPath(context) {
  return path.join(planDirectory(context), "queued-origin.json");
}
/** A queued plan's origin record (queuedOriginPath), or null for none or one this release doesn't read. */
function queuedOriginOf(record) {
  const from = record?.from;
  if (record?.schemaVersion !== 1 || typeof record.id !== "string" || typeof record.title !== "string" ||
      typeof from?.projectSlug !== "string" || typeof from.sessionId !== "string" || !from.sessionId) return null;
  const sessionName = typeof from.sessionName === "string" ? from.sessionName : "";
  return { id: record.id, title: record.title, from: { projectSlug: from.projectSlug, sessionId: from.sessionId, sessionName } };
}
/**
 * Where the current plan was queued from, when another session queued it: `{ id, title, from }`, or null.
 * @returns {Promise<{ id: string, title: string, from: import("./workPlanQueue.js").QueueOrigin } | null>}
 */
function readQueuedOrigin(context) {
  return withWorkPlan(context, async () => queuedOriginOf(await readPlanRecord(queuedOriginPath(context))));
}
/** The records that still describe the plan's items: the same item, title and named test files. */
function currentItemChecks(text, records) {
  const { items } = workPlanItems(text);
  return records.filter((record) => {
    const entry = items[record.item - 1];
    return entry && entry.title === record.title && JSON.stringify(entry.tests?.files || []) === JSON.stringify(record.files || []);
  });
}
const passedItems = (text, records) => currentItemChecks(text, records)
  .filter((record) => record.passed === true).map((record) => record.item);
function pairIdentity(record) {
  return sha256Hex("vibe64-plan-progress-v1\0" + JSON.stringify([record.planRevision, record.progressRevision]));
}
function pairRecord(plan, progressRevision) {
  return { schemaVersion: 1, planRevision: plan.revision, progressRevision };
}
function documentPath(context, kind, revision) {
  if (!["plan", "progress"].includes(kind) || !/^[a-f0-9]{64}$/u.test(revision)) throw planError("Invalid plan document identity.", "vibe64_work_plan_document_id_invalid");
  return path.join(planDirectory(context), kind, revision + ".md");
}
function parsePairRecord(source, id = "") {
  let record;
  try {
    record = JSON.parse(source);
  } catch {
    throw planError("The plan and progress record is invalid. Inspect its saved snapshot.", "vibe64_work_plan_invalid");
  }
  if (!record || record.schemaVersion !== 1 || !/^[a-f0-9]{64}$/u.test(record.planRevision) ||
      !(record.progressRevision === null || /^[a-f0-9]{64}$/u.test(record.progressRevision)) ||
      Object.keys(record)
        .some(key => !["schemaVersion", "planRevision", "progressRevision", "archivedAt", "legacyArchive"].includes(key)) ||
      (record.archivedAt !== undefined && !Number.isFinite(Date.parse(record.archivedAt))) ||
      (record.legacyArchive !== undefined && record.legacyArchive !== true)) throw planError("The plan and progress binding is invalid.", "vibe64_work_plan_binding_invalid");
  if (id && !record.archivedAt) throw planError("The archived pair has no recorded archive time.", "vibe64_work_plan_archive_time_missing");
  if (id && (record.legacyArchive ? record.progressRevision !== null || id !== record.planRevision : id !== pairIdentity(record))) {
    throw planError("The archived plan and progress no longer match their snapshot.", "vibe64_work_plan_archive_snapshot_mismatch");
  }
  return record;
}
/**
 * The current plan's mark, or null when none is kept (a plan the AI has not updated or checked since it became current).
 * @returns {Promise<{ at: string, how: "updated" | "checked", source: object | null } | null>}
 */
/** A mark's carried files (carryWorkPlanMark): a list of paths. */
const validCarried = (carried) => Array.isArray(carried?.files) && carried.files.every((file) => typeof file === "string");
async function readMark(context) {
  const invalid = () => planError("The plan's update record is invalid. Inspect it before continuing.", "vibe64_work_plan_mark_invalid");
  const source = await readPlanFile(markPath(context), { plainText: true, limit: MARK_LIMIT }).catch((error) => {
    // A link, a folder or an oversized file in its place is an invalid record, as unreadable JSON is.
    throw ["vibe64_work_plan_file_invalid", "vibe64_work_plan_too_large"].includes(error?.code) ? invalid() : error;
  });
  if (source === null) return null;
  let mark;
  try {
    mark = JSON.parse(source);
  } catch {
    mark = null;
  }
  if (!mark || mark.schemaVersion !== 1 || !Number.isFinite(Date.parse(mark.at)) || !MARK_HOWS.includes(mark.how) ||
      (mark.source !== null && (typeof mark.source !== "object" || !Array.isArray(mark.source.repositories))) ||
      (mark.carried !== undefined && !validCarried(mark.carried))) {
    throw invalid();
  }
  return { at: mark.at, how: mark.how, source: mark.source, ...(mark.carried ? { carried: mark.carried } : {}) };
}
/**
 * The mark's own `at` and `how`, with `carried` (the files the session changed before an Update moved its source on,
 * carryPlanMarkOverUpdate) and the source the count goes on from.
 */
async function writeMark(context, how, source, { at = "", carried = null } = {}) {
  const mark = {
    schemaVersion: 1, at: at || source?.at || new Date().toISOString(), how, source: source || null, ...(carried ? { carried } : {})
  };
  let text = JSON.stringify(mark) + "\n";
  // A source too large to record keeps only when: the plan view then counts no files since.
  if (Buffer.byteLength(text) > MARK_LIMIT) text = JSON.stringify({ ...mark, source: null }) + "\n";
  await writePlan(markPath(context), text);
}
async function readPair(context, id = "") {
  const source = await readPlanFile(pairPath(context, id), { plainText: true });
  if (source === null) return null;
  const record = parsePairRecord(source, id);
  const plan = await readPlanFile(documentPath(context, "plan", record.planRevision));
  const progressText = record.progressRevision === null
    ? null
    : await readPlanFile(documentPath(context, "progress", record.progressRevision), { plainText: true });
  // The refusal names the document that is missing or changed.
  const broken = !plan || plan.revision !== record.planRevision
    ? documentPath(context, "plan", record.planRevision)
    : record.progressRevision !== null && (progressText === null || sha256Hex(progressText) !== record.progressRevision)
      ? documentPath(context, "progress", record.progressRevision)
      : "";
  if (broken) {
    throw planError(
      `The plan document ${broken} is missing or changed. Restore the saved pair before continuing.`,
      "vibe64_work_plan_pair_missing",
      { path: broken, problem: "it is missing or no longer matches its saved plan" }
    );
  }
  return {
    ...plan,
    progressText,
    progressRevision: record.progressRevision,
    artifactRevision: pairIdentity(record),
    ...(record.archivedAt ? { archivedAt: record.archivedAt } : {})
  };
}
/** When a current plan file was last written, or "" when it is gone. */
async function savedAt(file) {
  const info = await lstat(file).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  return info ? info.mtime.toISOString() : "";
}
async function readWorkPlanUnlocked(context) {
  const pair = await readPair(context);
  const legacy = await readPlanFile(workPlanPath(context));
  if (pair && legacy) throw planError("Both legacy and paired current plans exist. Finish the stopped-service state upgrade.", "vibe64_work_plan_current_formats_conflict");
  return pair || (legacy ? { ...legacy, progressText: null, progressRevision: null, legacy: true } : null);
}
function archivePath(context, id) {
  if (!/^[a-f0-9]{64}$/u.test(id)) throw planError("Invalid archived plan identity.", "vibe64_work_plan_archive_id_invalid");
  return path.join(planDirectory(context), "archive", id + ".md");
}
async function readArchived(context, id) {
  const pair = await readPair(context, id);
  const legacy = await readPlanFile(archivePath(context, id));
  if (pair && legacy) throw planError("Both legacy and paired archive records exist. Finish the stopped-service state upgrade.", "vibe64_work_plan_archive_formats_conflict");
  if (legacy && legacy.revision !== id) throw planError("An archived plan has changed. Restore its saved snapshot before continuing.", "vibe64_work_plan_archive_changed");
  return pair || (legacy ? {
    ...legacy,
    progressText: null,
    progressRevision: null,
    legacy: true,
    archivedAt: (await lstat(archivePath(context, id))).mtime.toISOString()
  } : null);
}
async function planFileIdentity(file) {
  try {
    const info = await lstat(file, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    throw error;
  }
}
function rememberHistorySummary(key, entry) {
  historySummaries.delete(key);
  historySummaries.set(key, entry);
  while (historySummaries.size > HISTORY_SUMMARY_LIMIT) historySummaries.delete(historySummaries.keys().next().value);
}
/** One archived plan's history entry: its summary, never its text. */
async function readArchivedSummary(context, id) {
  const records = [pairPath(context, id), archivePath(context, id)];
  const cached = historySummaries.get(records[0]);
  if (cached) {
    const identities = await Promise.all([...records, ...cached.documents].map(planFileIdentity));
    if (identities.join("\n") === cached.identities) return { ...cached.summary };
  }
  // Identities are taken before the reads: a file replaced in between is read
  // again next time instead of being kept under its new identity.
  const recordIdentities = await Promise.all(records.map(planFileIdentity));
  const source = await readPlanFile(records[0], { plainText: true });
  const record = source === null ? null : parsePairRecord(source, id);
  const documents = record ? [
    documentPath(context, "plan", record.planRevision),
    ...(record.progressRevision === null ? [] : [documentPath(context, "progress", record.progressRevision)])
  ] : [];
  const documentIdentities = await Promise.all(documents.map(planFileIdentity));
  const plan = await readArchived(context, id);
  if (!plan) throw planError("Plan history changed while it was being read. Read it again.", "vibe64_work_plan_history_changed");
  const { text: _text, progressText: _progress, legacy: _legacy, ...summary } = plan;
  const entry = { ...summary, progressRevision: plan.progressRevision || "", progressAvailable: plan.progressText !== null, id };
  rememberHistorySummary(records[0], { identities: [...recordIdentities, ...documentIdentities].join("\n"), documents, summary: entry });
  return { ...entry };
}
/**
 * Plan history: each archived plan's summary, newest first, and the plan files it could not use. An archived plan
 * whose record or documents Vibe64 cannot read or trust is left out and named instead (`problems`), so one bad file
 * never stops the plan.
 * @returns {Promise<{ history: object[], problems: { path: string, problem: string }[] }>}
 */
async function readWorkPlanHistoryUnlocked(context) {
  try {
    if (!(await lstat(planDirectory(context))).isDirectory()) throw planError("The plan directory must not be a link.", "vibe64_work_plan_directory_link");
  } catch (error) {
    if (error.code === "ENOENT") return { history: [], problems: [] };
    throw error;
  }
  const directory = path.join(planDirectory(context), "archive");
  let entries;
  try {
    if (!(await lstat(directory)).isDirectory()) throw planError("Plan history must not be a link.", "vibe64_work_plan_history_link");
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return { history: [], problems: [] };
    throw planFileError(directory, error);
  }
  const ids = new Set(entries.filter(name => /^[a-f0-9]{64}\.(md|json)$/u.test(name)).map(name => name.slice(0, 64)));
  const problems = [];
  const read = await Promise.all([...ids].map(id => readArchivedSummary(context, id).catch((error) => {
    problems.push({ path: error.params?.path || pairPath(context, id), problem: planFileProblem(error) });
    return null;
  })));
  const history = read.filter(Boolean).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
  return { history, problems: problems.sort((a, b) => a.path.localeCompare(b.path)) };
}
/**
 * The current plan's step (workPlanStep) with the item checks Vibe64 recorded for it, so its "tested" count holds each
 * built item whose passed check still describes it. Every reader of that count takes the step here: one without the
 * checks counts none (21 Dec 2026: a plan whose items 1-13 had passed their checks read "13 of 15 built, 0 tested").
 */
async function currentPlanStep(context, plan, checks = null) {
  return workPlanStep(plan, { passed: passedItems(plan.text, checks || await readItemChecks(context)) });
}
/** The plan's step with its record (planState: the schemaVersion 2 record, absent when not running). */
async function stepWithState(context, current, checks) {
  const step = await currentPlanStep(context, current, checks);
  const planState = step && await readPlanState(context);
  return planState ? { ...step, planState } : step;
}
/**
 * The current plan's summary carries its step, read from the plan each time, for the chat's status line, and when it
 * was last brought up to date: when the AI last updated its ticks or Progress, or checked it (updatedHow "updated" or
 * "checked"), otherwise when the plan was last saved ("saved").
 */
async function currentPlanSummary(context, current) {
  if (!current) return null;
  // An unreadable record, an invalid one or one Vibe64 is not allowed to read, leaves when unknown, never the plan
  // unreadable: the AI's next change writes a new one.
  const mark = await readMark(context).catch((error) => (
    ["vibe64_work_plan_mark_invalid", "vibe64_work_plan_file_unreadable"].includes(error?.code) ? false : Promise.reject(error)
  ));
  const saved = mark === null ? await savedAt(current.legacy ? workPlanPath(context) : pairPath(context)) : "";
  const checks = await readItemChecks(context);
  return {
    title: current.title,
    status: current.status,
    revision: current.revision,
    progressRevision: current.progressRevision || "",
    step: await stepWithState(context, current, checks),
    updatedAt: mark ? mark.at : saved,
    updatedHow: mark ? mark.how : mark === null ? "saved" : ""
  };
}
async function readWorkPlanPageUnlocked(context, options = {}) {
  const {
    offset = 0,
    limit: givenLimit = PAGE_LIMIT,
    all = false,
    expectedRevision = "",
    expectedProgressRevision = "",
    archiveId = "",
    queueId = "",
    summary: summaryOnly = false
  } = options;
  // One queued plan, with its text: the queue's list leaves each plan's text out.
  if (queueId) {
    if (archiveId || summaryOnly || offset || expectedRevision || expectedProgressRevision || options.limit !== undefined || all) {
      throw planError("Read a queued plan by its queueId alone.", "vibe64_work_plan_queue_read_invalid");
    }
    return { queued: await readQueueEntry(planDirectory(context), queueId) };
  }
  if (summaryOnly) {
    const current = await readWorkPlanUnlocked(context);
    const { history, problems } = await readWorkPlanHistoryUnlocked(context);
    const queue = await readQueue(planDirectory(context));
    return withPlanFileProblems({
      available: Boolean(current), current: await currentPlanSummary(context, current), history, queue: queueView(queue)
    }, [...problems, ...queue.problems]);
  }
  if (all !== false && (all !== true || offset || options.limit !== undefined)) {
    throw planError("plan read takes all: true alone, without offset or limit: it reads the whole Plan and Progress.", "vibe64_work_plan_page_bounds_invalid");
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(givenLimit) || givenLimit < 1 || givenLimit > PLAN_LIMIT) {
    const bounds = `A plan page's limit is 1 to ${PLAN_LIMIT} characters and its offset 0 or more, whole numbers; ` +
      "to read the whole Plan and Progress at once, read with all: true (vibe64-helper plan read --all).";
    throw planError(bounds, "vibe64_work_plan_page_bounds_invalid");
  }
  if (offset > 0 && !expectedRevision) {
    throw planError("Further plan pages require the revision from the first page.", "vibe64_work_plan_revision_required");
  }
  const current = await readWorkPlanUnlocked(context);
  const plan = archiveId ? await readArchived(context, archiveId) : current;
  const { history, problems: historyProblems } = offset === 0 ? await readWorkPlanHistoryUnlocked(context) : { problems: [] };
  // The plans queued after the current one, in order, without their text; a first page reads them, as it reads history.
  const queued = offset === 0 ? await readQueue(planDirectory(context)) : null;
  const queue = queued ? { queue: queueView(queued) } : {};
  const problems = [...historyProblems, ...(queued?.problems || [])];
  const summary = await currentPlanSummary(context, current);
  if (!plan) return withPlanFileProblems({ available: false, current: summary, ...(history ? { history } : {}), ...queue }, problems);
  if (expectedRevision && expectedRevision !== plan.revision || (offset > 0 || expectedProgressRevision) &&
      expectedProgressRevision !== (plan.progressRevision || "")) {
    throw planError("The plan or progress changed. Read both again from the beginning.", "vibe64_work_plan_read_changed");
  }
  const characters = Array.from(plan.text);
  const progress = Array.from(plan.progressText || "");
  const totalCharacters = characters.length + progress.length;
  // A whole read is one page as long as Plan and Progress together.
  const limit = all ? Math.max(1, totalCharacters) : givenLimit;
  if (offset > totalCharacters) throw planError("The plan page begins after the end of the document.", "vibe64_work_plan_offset_invalid");
  const nextOffset = Math.min(offset + limit, totalCharacters);
  // The item checks Vibe64 recorded for the current plan, for its view: each item's latest run, or why none could run.
  const itemChecks = !archiveId && offset === 0 ? currentItemChecks(plan.text, await readItemChecks(context))
    .sort((one, other) => one.item - other.item).map((record) => ({
      item: record.item,
      passed: record.passed === true,
      reason: record.reason || "",
      fix: record.fix || "",
      command: record.command || "",
      counts: record.counts || null,
      exit: record.exit ?? null,
      runId: record.runId || "",
      // The run before the plan's changes may note that it reused the session's dependencies though the base's differ.
      red: record.red ? {
        exit: record.red.exit,
        command: record.red.command,
        ...(record.red.dependencies ? { dependencies: record.red.dependencies } : {})
      } : null,
      at: record.at || ""
    })) : undefined;
  // The page's text comes after everything else, so an engine that shows only an answer's start still has its revisions
  // and where the next page begins.
  const { text: _plan, progressText: _progress, ...identity } = plan;
  return withPlanFileProblems({
    ...identity,
    available: true,
    archiveId,
    current: summary,
    ...(history ? { history } : {}),
    ...queue,
    progressRevision: plan.progressRevision || "",
    progressAvailable: plan.progressText !== null,
    offset,
    nextOffset,
    totalCharacters,
    hasMore: nextOffset < totalCharacters,
    ...(itemChecks ? { itemChecks } : {}),
    ...(nextOffset >= totalCharacters && !archiveId && plan.artifactRevision ? { readThrough: readThroughOf(plan) } : {}),
    text: characters.slice(offset, Math.min(nextOffset, characters.length)).join(""),
    progressText: progress.slice(Math.max(0, offset - characters.length), Math.max(0, nextOffset - characters.length)).join("")
  }, problems);
}

async function saveDocument(context, kind, text) {
  const revision = sha256Hex(text);
  const file = documentPath(context, kind, revision);
  const previous = await readPlanFile(file, { plainText: true });
  if (previous !== null && previous !== text) throw planError("The immutable plan document conflicts with its content identity.", "vibe64_work_plan_document_conflict");
  if (previous === null) await writePlan(file, text);
  return revision;
}
async function publishPair(context, text, progressText) {
  const planRevision = await saveDocument(context, "plan", text);
  const progressRevision = progressText === null ? null : await saveDocument(context, "progress", progressText);
  await writePlan(pairPath(context), JSON.stringify({ schemaVersion: 1, planRevision, progressRevision }) + "\n");
}
/** Archives the current plan's pair, once for its content; returns its archive identity. */
async function archiveCurrent(context, current) {
  const record = pairRecord(current, current.progressRevision);
  const id = pairIdentity(record);
  const previous = await readPair(context, id);
  if (previous && (previous.text !== current.text || previous.progressText !== current.progressText)) {
    throw planError("The archived pair conflicts with the current documents.", "vibe64_work_plan_archive_conflict");
  }
  if (!previous) await writePlan(pairPath(context, id), JSON.stringify({ ...record, archivedAt: new Date().toISOString() }) + "\n");
  return id;
}

// What became of an archived completed plan's pass (serviceSessionWork.js's finishArchivedPlan), kept beside the
// archived plan: the passes Genesis recorded as finished from its request (none for a plan that ran no pass), the
// record's commit, or why Genesis could not record it. A plan archived with it is never asked about again.
function planFinishPath(context, id) {
  if (!/^[a-f0-9]{64}$/u.test(id)) throw planError("Invalid archived plan identity.", "vibe64_work_plan_archive_id_invalid");
  return path.join(planDirectory(context), "archive", id + ".finish.json");
}
/**
 * An archived plan's finish (planFinishPath), or null before Vibe64 handled it.
 * @returns {Promise<{ at: string, recorded: string[], commit: string | null, error?: string } | null>}
 */
function readPlanFinish(context, id) {
  return withWorkPlan(context, async () => {
    const record = await readPlanRecord(planFinishPath(context, id));
    if (record?.schemaVersion !== 1) return null;
    const { schemaVersion: _version, ...finish } = record;
    return finish;
  });
}
/**
 * Keeps what became of an archived completed plan's pass, which marks the plan handled.
 * @param {{ recorded: string[], commit: string | null, error?: string }} finish
 */
function recordPlanFinish(context, id, finish) {
  const text = JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), ...finish }) + "\n";
  return withWorkPlan(context, () => writePlan(planFinishPath(context, id), text));
}

/**
 * Retain only current/archived document references, not a second progress journal. It reads only the plan and
 * progress document folders: the plan queue (workPlanQueue.js) is never cleaned up here. A file cleanup cannot read or
 * does not recognise is kept and named, and while an archived plan cannot be read nothing is retired at all, since
 * its documents may be among them; the plan's change goes on either way.
 * @returns {Promise<{ path: string, problem: string }[]>} the plan files cleanup skipped
 */
async function retireUnreferencedDocuments(context) {
  const current = await readWorkPlanUnlocked(context);
  const { history, problems } = await readWorkPlanHistoryUnlocked(context);
  if (problems.length) return problems;
  const records = [current, ...history].filter(Boolean);
  const retained = {
    plan: new Set(records.map(record => record.revision)),
    progress: new Set(records.map(record => record.progressRevision).filter(Boolean))
  };
  const retired = [];
  const skipped = [];
  for (const kind of ["plan", "progress"]) {
    const directory = path.join(planDirectory(context), kind);
    let names;
    try {
      if (!(await lstat(directory)).isDirectory()) throw planError("Plan documents must not be stored through a link.", "vibe64_work_plan_documents_link");
      names = await readdir(directory);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw planFileError(directory, error);
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.md$/u.test(name)) {
        skipped.push({ path: path.join(directory, name), problem: "it is not a plan document, so cleanup leaves it" });
        continue;
      }
      const revision = name.slice(0, 64);
      const file = documentPath(context, kind, revision);
      let text;
      try {
        text = await readPlanFile(file, { plainText: true });
      } catch (error) {
        skipped.push({ path: file, problem: planFileProblem(error) });
        continue;
      }
      if (text === null) continue;
      if (sha256Hex(text) !== revision) {
        skipped.push({ path: file, problem: "it no longer matches its saved content, so cleanup leaves it" });
        continue;
      }
      if (!retained[kind].has(revision)) retired.push(file);
    }
  }
  for (const file of retired) {
    try {
      await rm(file);
    } catch (error) {
      skipped.push({ path: file, problem: `cleanup could not remove it (${error.code || error.message})` });
    }
  }
  return skipped.sort((a, b) => a.path.localeCompare(b.path));
}

/** Runs `operation` under the plan's lock: `stages` times the wait for it (`lock`) apart from the work under it (`plan`). */
async function withWorkPlan(context, operation, stages = NO_STAGES) {
  return stages.time("lock", () => workPlanLock.run(workPlanPath(context), () => stages.time("plan", operation)));
}

function readWorkPlan(context, stages = NO_STAGES) {
  return withWorkPlan(context, () => readWorkPlanUnlocked(context), stages);
}
function readWorkPlanPage(context, options) {
  return withWorkPlan(context, () => readWorkPlanPageUnlocked(context, options));
}

// The AI's changes that bring the plan up to date, which record the source as it is then (the plan's mark).
const MARKING_OPERATIONS = Object.freeze(["new", "write", "progress-write", "reopen"]);

// The fields each operation reads besides the operation itself, the command's argument. Any other is refused, never
// ignored (refuseUnreadFields): a text sent under a name the operation does not read would otherwise keep nothing.
const PAIRED = ["expectedRevision", "expectedProgressRevision"];
const OPERATION_FIELDS = Object.freeze({
  read: ["offset", "limit", "all", ...PAIRED, "archiveId", "queueId"],
  history: [],
  new: ["text", ...PAIRED, "archiveCurrent"],
  write: ["text", ...PAIRED, "readThrough"],
  "progress-write": ["progressText", ...PAIRED, "readThrough"],
  complete: PAIRED,
  archive: PAIRED,
  reopen: [...PAIRED, "archiveId", "archiveCurrent"]
});
// The operations that take a whole new document, under the one name it has both ways: a read returns the Plan as
// text and the Progress as progressText, and new, write and progress-write take each under that same name.
const TEXT_OPERATIONS = Object.freeze({
  new: { document: "Plan", field: "text" },
  write: { document: "Plan", field: "text" },
  "progress-write": { document: "Progress", field: "progressText" }
});

/** Refuses a field the operation does not read, and a whole document missing or empty, naming what it takes. */
function refuseUnreadInput(input) {
  const { operation, ...fields } = input;
  if (!OPERATION_FIELDS[operation]) return;
  refuseUnreadFields(fields, { operation: `plan ${operation}`, fields: OPERATION_FIELDS[operation] });
  const whole = TEXT_OPERATIONS[operation];
  if (whole && (typeof input[whole.field] !== "string" || !input[whole.field].trim())) {
    const message = `plan ${operation} takes the whole new ${whole.document} as ${whole.field}, a string that is not empty: nothing changed.`;
    throw planError(message, "vibe64_work_plan_text_required");
  }
}

// The roles that make, change, reopen and archive a plan: a Main chat turn at either level, the plan's Review and Deslop,
// and Vibe64's start of a queued plan.
const PLAN_WRITERS = Object.freeze(["senior", "junior", "review", "queue"]);
const READ_ONLY_PLAN = "This turn can update checklist ticks, State and Checked lines and Progress, but can't make, reopen or " +
  "archive a plan or change its scope.";

/**
 * The helper derives role from the admitted turn, never from command payloads. A Main chat turn, Senior's, Junior's or
 * Custom's alike (the owner, 22 Dec 2026: a level is only a choice of model), makes, changes, reopens and archives the
 * plan; only the plan's Review and Deslop ("review") completes it. Any other turn (Deslop or the UI pass, a repair chat,
 * one with no
 * running request) changes only ticks, State and Checked lines and Progress. With `sourceState`, the AI's change
 * records the session's source as it is now as the plan's mark (MARKING_OPERATIONS); a plan replaced or archived drops
 * it. With `agent` (the agent's plan command), a change must prove what refuseUnprovenAgentWrite and
 * refuseUnreadLinesDropped check. With `deepRun` (the session's source and transcripts), a deep run's plan passes its
 * gate (gateDeepRunChange): its parts cover its inventory, and a part is ticked only once read in full.
 * Vibe64's start of the next queued plan ("queue", assistantRoutingPlanQueue.js) only makes that plan current with new,
 * while no plan is active, its Progress starting with `queuedProgress` (who queued it, when, and from where), and, for
 * a plan another session queued, `queuedOrigin` kept beside it (queuedOriginPath).
 * @param {object} context
 * @param {object} input
 * @param {string} role a writer (PLAN_WRITERS), user (the person's archive and reopen), or another turn's (ticks and Progress)
 * @param {{ sourceState?: () => Promise<object | null>, agent?: boolean,
 *   deepRun?: () => Promise<import("./deepRunCoverage.js").DeepRunSources>, queuedProgress?: string,
 *   queuedOrigin?: { id: string, title: string, from: import("./workPlanQueue.js").QueueOrigin } | null,
 *   stages?: typeof NO_STAGES }} [options] stages: the plan command's, which time its lock's wait, its work and its gate
 */
async function manageWorkPlan(context, input, role, options = {}) {
  const { sourceState, deepRun = null, stages = NO_STAGES } = options;
  // Read before taking the plan's lock: Git's status of the source takes longer than the plan's own reads.
  const marking = Boolean(sourceState) && MARKING_OPERATIONS.includes(input.operation);
  const source = marking ? await stages.time("sourceState", sourceState).catch(() => null) : null;
  const prepare = () => prepareWorkPlanChange(context, input, role, options);
  const publish = (prepared, deepRunRecord) =>
    publishWorkPlanChange(context, input, role, options, { ...prepared, deepRunRecord, marking, source });
  // A deep run's part is ticked only once Vibe64 proves its files were read in full, gated outside the plan's lock.
  if (deepRun && DEEP_RUN_GATED.includes(input.operation)) {
    const lock = (operation) => withWorkPlan(context, operation, stages);
    return gatedPlanChange({ operation: input.operation, directory: planDirectory(context), sources: deepRun, lock, prepare, publish, stages });
  }
  return withWorkPlan(context, async () => {
    const prepared = await prepare();
    return prepared.answer || publish(prepared, null);
  }, stages);
}

/**
 * Every check of a plan change, under the plan's lock, before anything is gated or written: a read's or history's
 * answer, or the current plan, the plan as changed and its Progress.
 * @returns {Promise<{ answer: object } | { current: object | null, next: string, progressText: string | null }>}
 */
async function prepareWorkPlanChange(context, input, role, { agent = false, queuedProgress = "" } = {}) {
  const { operation, expectedRevision = "", expectedProgressRevision = "", archiveId = "" } = input;
  // Vibe64's start of a queued plan only makes it current: it reads and changes nothing else.
  if (role === "queue" && operation !== "new") {
    throw planError("Starting a queued plan only makes it the current plan.", "vibe64_work_plan_queue_new_only");
  }
  if (["read", "history"].includes(operation)) refuseUnreadInput(input);
  if (operation === "read") return { answer: await readWorkPlanPageUnlocked(context, input) };
  if (operation === "history") {
    const { history, problems } = await readWorkPlanHistoryUnlocked(context);
    return { answer: withPlanFileProblems({ history }, problems) };
  }
  if (operation === "checked") {
    throw planError("plan checked was removed: Vibe64 no longer checks the plan at a turn's end, so nothing needs it.", "vibe64_work_plan_checked_removed");
  }
  if (!["new", "write", "progress-write", "complete", "archive", "reopen"].includes(operation)) {
    throw planError("Unknown plan operation.", "vibe64_work_plan_operation_unknown");
  }
  // Every turn of the AI updates ticks, State lines and Progress (the owner, 25 Nov 2026: no turn is ever refused a
  // tick); only a writer (PLAN_WRITERS) changes the scope below, or makes, reopens or archives a plan.
  const canEdit = PLAN_WRITERS.includes(role) || (agent && ["write", "progress-write"].includes(operation)) ||
    (role === "user" && (operation === "archive" || (operation === "reopen" && Boolean(archiveId))));
  if (!canEdit) throw planError(READ_ONLY_PLAN, "vibe64_work_plan_read_only");
  refuseUnreadInput(input);
  if (operation === "complete" && role !== "review") {
    throw planError(
      "Only the plan's Review and Deslop completes a plan. Once every item is proven (- [x]), report handoff with the plan's revisions: Vibe64 then runs it.",
      "vibe64_work_plan_review_completes"
    );
  }
  const current = await readWorkPlanUnlocked(context);
  if (current?.legacy) throw planError("This plan needs the stopped-service plan-progress upgrade before it can be changed.", "vibe64_work_plan_progress_upgrade_required");
  if (role === "queue" && current?.status === "active") {
    throw planError("A queued plan starts only once no plan is active.", "vibe64_work_plan_queue_current_active");
  }
  if (role === "user" && operation === "reopen" && current) {
    throw planError("There is already a current plan. Archive it before making another plan current.", "vibe64_work_plan_current_exists");
  }
  if (current && expectedRevision !== current.revision) {
    throw planError("The plan changed. Read the current plan before editing it.", "vibe64_work_plan_changed");
  }
  if (current && expectedProgressRevision !== (current.progressRevision || "")) {
    throw planError("Progress changed. Read both documents before editing them.", "vibe64_work_plan_progress_changed");
  }
  if (agent) refuseUnprovenAgentWrite(operation, input, current);
  if (!current && expectedRevision) throw planError("There is no current plan at that revision.", "vibe64_work_plan_revision_missing");
  if (["write", "progress-write", "complete", "archive"].includes(operation) && !current) throw planError("There is no current plan.", "vibe64_work_plan_missing");
  if (["write", "progress-write"].includes(operation) && current.status !== "active") {
    throw planError("The plan is completed: explicitly reopen it before changes.", "vibe64_work_plan_completed");
  }
  let next;
  let progressText = operation === "new" ? (role === "queue" && queuedProgress) || "# Progress\n\n" : current?.progressText ?? null;
  switch (operation) {
    case "new":
    case "write": {
      next = "Status: active\n" + planBody(input.text) + "\n";
      if (agent && current) refuseClaimedChecks(current.text, next);
      if (agent) {
        // A new plan has no recorded checks yet: its earlier plan's records go with it.
        const passed = operation === "write" ? passedItems(next, await readItemChecks(context)) : [];
        const parts = parseDeepRunPlan(next);
        const deepRunParts = parts.request ? parts.parts.map((part) => part.item + 1) : [];
        refuseUnprovenTicks(operation === "write" ? current.text : "", next, passed, deepRunParts);
      }
      if (!PLAN_WRITERS.includes(role) && workPlanScope(current.text) !== workPlanScope(next)) {
        throw planError(READ_ONLY_PLAN, "vibe64_work_plan_read_only");
      }
      break;
    }
    case "progress-write":
      next = current.text;
      progressText = input.progressText;
      if (Buffer.byteLength(progressText) > PLAN_LIMIT) throw planError("Progress is too large.", "vibe64_work_plan_progress_too_large");
      break;
    case "complete": {
      if (!current.total) throw planError("A plan needs acceptance requirements before it can be completed.", "vibe64_work_plan_requirements_missing");
      const unproven = parseWorkPlanLines(current.text).filter((item) => item.checked === false);
      if (unproven.length) throw unprovenItemsError(unproven);
      refuseUncoveredItems(current);
      next = current.text.replace(/^Status: active\r?$/mu, "Status: completed");
      break;
    }
    case "reopen": {
      const saved = archiveId ? await readArchived(context, archiveId) : current;
      if (saved?.legacy) throw planError("This archive needs the stopped-service plan-progress upgrade before it can be reopened.", "vibe64_work_plan_archive_upgrade_required");
      if (!saved) throw planError("The requested plan snapshot is unavailable.", "vibe64_work_plan_snapshot_unavailable");
      progressText = saved.progressText;
      next = saved.text.replace(/^Status: completed\r?$/mu, "Status: active");
      break;
    }
  }
  if (agent) {
    refuseUnreadLinesDropped(operation, input, current, operation === "write" ? next : progressText, await readPrintedFirstPage(context));
  }
  return { current, next, progressText };
}

/** The change published, under the plan's lock, once every check and the deep run's gate let it through. */
async function publishWorkPlanChange(context, input, role, { queuedOrigin = null } = {}, {
  current, next, progressText, deepRunRecord, marking, source
}) {
  const { operation, archiveId = "", archiveCurrent: acknowledgeArchive = false } = input;
  // An archive or a replacement (a new plan, or an archived one reopened) ends the current plan.
  const ending = dropsPlanState(input);
  const replacing = ending && operation !== "archive";
  if (replacing && current && !acknowledgeArchive) {
    throw planError(
      `Ask the user whether to update “${current.title}” or archive it and replace it. Explain that the archive remains accessible. Once the user has authorized replacement, repeat with archiveCurrent: true. If that plan is building, checking or waiting and the person asked for another plan, write it with vibe64-helper plan queue instead; never archive or replace that plan for it.`,
      "vibe64_work_plan_replacement_unconfirmed",
      { title: current.title }
    );
  }
  // Save the exact record before replacement. Content identity makes retry safe.
  const archivedId = current && ending ? await archiveCurrent(context, current) : "";
  // The mark and the plan's state belong to the plan they were made for. Its callers publish the state's change.
  const endedOrigin = ending ? queuedOriginOf(await readPlanRecord(queuedOriginPath(context))) : null;
  if (ending) {
    await rm(markPath(context), { force: true });
    await rm(itemChecksPath(context), { force: true });
    await rm(planStatePath(context), { force: true });
    await rm(queuedOriginPath(context), { force: true });
    await rm(firstPagePath(context), { force: true });
    await removeRecord(planDirectory(context));
  }
  if (operation === "archive") await rm(pairPath(context));
  else await publishPair(context, next, progressText);
  const origin = role === "queue" ? queuedOriginOf({ schemaVersion: 1, ...queuedOrigin }) : null;
  if (origin) await writePlan(queuedOriginPath(context), JSON.stringify({ schemaVersion: 1, ...origin }) + "\n");
  if (deepRunRecord) await writeRecord(planDirectory(context), deepRunRecord);
  if (marking) await writeMark(context, "updated", source);
  // Keep the original safe until the reopened current document is written.
  if (operation === "reopen" && archiveId) await rm(pairPath(context, archiveId));
  const skipped = await retireUnreferencedDocuments(context);
  const page = await readWorkPlanPageUnlocked(context);
  const known = new Set((page.planFileProblems || []).map(problem => problem.path));
  const result = withPlanFileProblems(page, [...(page.planFileProblems || []), ...skipped.filter(problem => !known.has(problem.path))]);
  if (["write", "progress-write"].includes(operation)) result.readThrough = readThroughOf(result);
  if (current && ending) {
    result.notice = "Archived “" + current.title + "”. It remains available in Plan history.";
  }
  // An archived plan's own request, as its `Deep run:` line gives it, for its caller to have the pass it ran, if any,
  // declared finished: only a completed plan's (serviceSessionWork.js's finishArchivedPlan).
  if (operation === "archive" && current) {
    const completed = current.status === "completed";
    const request = completed ? parseDeepRunPlan(current.text).request || "" : "";
    result.archivedPlan = { id: archivedId, completed, request, ...(endedOrigin ? { queuedOrigin: endedOrigin } : {}) };
  }
  return result;
}

/**
 * Pure stopped-writer conversion; the original Runtime inventory/publisher owns paths and backups.
 */
function planProgressUpgradeChanges(files) {
  const saved = new Map(files.map(file => [file.name, file]));
  const changes = new Map();
  const find = name => changes.has(name) ? changes.get(name) : saved.get(name)?.text ?? null;
  const put = (name, text) => {
    const old = find(name);
    if (old !== null && old !== text) throw planError("A prepared plan-progress document conflicts with saved state.", "vibe64_work_plan_upgrade_document_conflict");
    if (old === null) changes.set(name, text);
  };
  const validatePlan = text => {
    if (Buffer.byteLength(text) > PLAN_LIMIT || !/^Status: (active|completed)\r?$/mu.test(text)) {
      throw planError("A legacy plan is malformed. Inspect it before upgrading.", "vibe64_work_plan_legacy_malformed");
    }
  };
  const validateRecord = (source, id = "") => {
    const record = parsePairRecord(source, id);
    const text = find("plan/" + record.planRevision + ".md");
    if (text === null || sha256Hex(text) !== record.planRevision) throw planError("The paired plan document is missing or changed.", "vibe64_work_plan_upgrade_plan_missing");
    validatePlan(text);
    if (record.progressRevision !== null) {
      const progress = find("progress/" + record.progressRevision + ".md");
      if (progress === null || Buffer.byteLength(progress) > PLAN_LIMIT || sha256Hex(progress) !== record.progressRevision) {
        throw planError("The paired progress document is missing or changed.", "vibe64_work_plan_upgrade_progress_missing");
      }
    }
    return record;
  };
  if (saved.has("current.json")) {
    validateRecord(saved.get("current.json").text);
    if (saved.has("current.md")) throw planError("Both current formats exist. Finish the original publication retry before upgrading.", "vibe64_work_plan_upgrade_current_conflict");
  } else if (saved.has("current.md")) {
    const text = saved.get("current.md").text;
    validatePlan(text);
    const planRevision = sha256Hex(text);
    put("plan/" + planRevision + ".md", text);
    put("current.json", JSON.stringify({ schemaVersion: 1, planRevision, progressRevision: null }) + "\n");
    changes.set("current.md", null);
  }
  for (const file of files.filter(entry => /^archive\/[a-f0-9]{64}\.md$/u.test(entry.name))) {
    validatePlan(file.text);
    const id = file.name.slice(8, 72);
    if (sha256Hex(file.text) !== id) throw planError("A legacy archive differs from its saved identity.", "vibe64_work_plan_legacy_archive_changed");
    const next = "archive/" + id + ".json";
    if (saved.has(next)) throw planError("Both archived formats exist. Finish the original publication retry before upgrading.", "vibe64_work_plan_upgrade_archive_conflict");
    put("plan/" + id + ".md", file.text);
    put(next, JSON.stringify({
      schemaVersion: 1,
      planRevision: id,
      progressRevision: null,
      legacyArchive: true,
      archivedAt: file.archivedAt
    }) + "\n");
    changes.set(file.name, null);
  }
  for (const file of files.filter(entry =>
    /^archive\/[a-f0-9]{64}\.json$/u.test(entry.name))) validateRecord(file.text, file.name.slice(8, 72));
  return Array.from(changes, ([name, text]) => ({ name, text }));
}

/**
 * The current deep run's counts (deepRunStatus): null without a current deep run. The plan is read under the plan's lock,
 * and its counts are worked out outside it, so no plan read, write or outcome of the session waits on them (23 Dec 2026:
 * plan commands of a Master pass queued for minutes behind one view's coverage query, snapshot and Git log). Views of the
 * same plan revision share one count. The record goes back under the lock, only while the plan and the record are still
 * the ones it was worked out from: a write meanwhile keeps its own. A count past 2 s answers with the counts the record
 * last kept, marked `refreshing`, and goes on (deepRunStatus's `early`): each view of that revision, the ones that joined
 * it before then too, gets them until it ends, and the next counts only what moved (23 Dec 2026: views that joined a
 * restarted editor's 94 s count waited 40 to 55 s for it, and under a Master pass's load 25 to 70 s).
 * @param {object} context
 * @param {() => Promise<import("./deepRunCoverage.js").DeepRunSources>} sources read only for a deep run
 * @param {{ stages?: typeof NO_STAGES, refreshAfterMs?: number }} [options] the plan command's stages: a view another
 *   command is counting is waited on as `deepRun`; refreshAfterMs: deepRunStatus's
 */
async function readDeepRunStatus(context, sources, { stages = NO_STAGES, refreshAfterMs } = {}) {
  const current = await readWorkPlan(context, stages);
  if (current?.status !== "active") return null;
  const directory = planDirectory(context);
  const view = `${directory}\0${current.revision}`;
  return stages.time("deepRun", () => {
    if (!deepRunViews.has(view)) {
      // A count that answered early goes on after the command that started it: it times nothing of that command's.
      let timing = stages;
      const save = (write, read) => withWorkPlan(context, async () => {
        const now = await readWorkPlanUnlocked(context);
        if (now?.status !== "active" || now.revision !== current.revision) return;
        const record = await readRecord(directory).catch(() => undefined);
        if (record === undefined || (record && JSON.stringify(record)) !== read) return;
        await write();
      }, timing);
      let answer;
      const answered = new Promise((resolve) => {
        answer = resolve;
      });
      const early = (status) => {
        timing = NO_STAGES;
        answer(status);
      };
      const counting = deepRunStatus(current, directory, sources, { save, stages, early, refreshAfterMs })
        .finally(() => deepRunViews.delete(view));
      // Once it answered early, no view waits on the count: a failure is left for the next view to count again.
      counting.catch(() => {});
      deepRunViews.set(view, Promise.race([counting, answered]));
    }
    return deepRunViews.get(view);
  });
}

/**
 * The person accepts deep run parts as they are, from their own answer: the record keeps each, so its tick goes
 * through, and Progress says so with each reason, in one section, on the plan and in its history, with one publish.
 * Only the person does this, never an agent. A part already read in full is refused by name (acceptDeepRunParts).
 * @param {object} context
 * @param {{ parts?: { item: number, reason: string }[], item?: number, reason?: string, expectedRevision: string,
 *   expectedProgressRevision: string }} input the parts, or one part's item and reason
 * @param {string} by who accepted them, as the plan shows
 * @param {() => Promise<import("./deepRunCoverage.js").DeepRunSources>} sources
 */
function acceptDeepRunPartAsIs(context, input, by, sources) {
  return withWorkPlan(context, async () => {
    const asked = (input.parts || [{ item: input.item, reason: input.reason }]).map(({ item, reason }) => {
      const said = String(reason || "").replace(/\s+/gu, " ").trim();
      if (!said) throw planError("Say why this part is accepted as it is: the plan shows the reason.", "vibe64_deep_run_reason_required");
      if (said.length > 500) throw planError("Keep the reason under 500 characters.", "vibe64_deep_run_reason_too_long");
      return { item, reason: said };
    });
    const current = await readWorkPlanUnlocked(context);
    if (!current || current.status !== "active") throw planError("There is no active plan.", "vibe64_work_plan_missing");
    if (input.expectedRevision !== current.revision || input.expectedProgressRevision !== (current.progressRevision || "")) {
      throw planError("The plan changed. Look at it again before accepting the part.", "vibe64_work_plan_changed");
    }
    const { accepted, refused } = await acceptDeepRunParts(current, planDirectory(context), { parts: asked, by }, sources);
    const heading = "## Accepted as is";
    const lines = accepted.map((part) => `- “${part.title}”: accepted as is by ${by} on ${part.accepted.at.slice(0, 10)}, ` +
      `${part.readInFull} of ${part.files} files read in full. Reason: ${part.accepted.reason}`).join("\n");
    const progress = (current.progressText || "# Progress\n\n").replace(/\s*$/u, "");
    const progressText = progress.includes(`\n${heading}\n`) ? `${progress}\n${lines}\n` : `${progress}\n\n${heading}\n\n${lines}\n`;
    await publishPair(context, current.text, progressText);
    const titles = titleList(accepted.map((part) => part.title));
    const notice = `Accepted ${titles} as ${accepted.length > 1 ? "they are" : "it is"}.${refused ? ` ${refused}` : ""}`;
    return { ...await readWorkPlanPageUnlocked(context), notice };
  });
}

const __testables = Object.freeze({ workPlanPath });

/**
 * The plan queue (workPlanQueue.js): each of its operations runs under the plan's own lock, as every plan operation
 * runs, so a queue change never interleaves with a plan read or change of the same session's (or temporary chat's)
 * plan. This one: the queue in order, with each plan's text, whether it is paused and why, and entry files it could
 * not use.
 * @returns {Promise<import("./workPlanQueue.js").Queue>}
 */
function queueList(context) {
  return withWorkPlan(context, () => readQueue(planDirectory(context)));
}
/**
 * The queue's first plan, with its text, and how many plans it holds, without reading the others' text (see
 * workPlanQueue.js readQueueHead): what a check for an empty queue or its next plan needs.
 * @returns {Promise<{ head: import("./workPlanQueue.js").QueueEntry | null, size: number, paused: boolean,
 *   reason: string, pausedAt?: string, problems: { path: string, problem: string }[] }>}
 */
function queueHead(context) {
  return withWorkPlan(context, () => readQueueHead(planDirectory(context)));
}
/**
 * Adds a plan to the queue (see workPlanQueue.js addQueueEntry).
 * @param {object} context
 * @param {{ text: string, queuedBy: import("./workPlanQueue.js").Queuer,
 *   from?: import("./workPlanQueue.js").QueueOrigin | null }} entry
 */
function queueAdd(context, entry) {
  return withWorkPlan(context, () => addQueueEntry(planDirectory(context), entry));
}
/**
 * Removes a queued plan and returns it, only while it is still queued: refused (vibe64_work_plan_queue_entry_missing)
 * once it has started or was removed. Removing the last one lets the queue run again.
 */
function queueRemove(context, id) {
  return withWorkPlan(context, () => removeQueueEntry(planDirectory(context), id));
}
/**
 * Moves a queued plan one place.
 * @param {object} context
 * @param {string} id
 * @param {"up" | "down"} direction
 */
function queueMove(context, id, direction) {
  return withWorkPlan(context, () => moveQueueEntry(planDirectory(context), id, direction));
}
/** Pauses the queue with its reason while a plan waits in it (see workPlanQueue.js writePaused); null: it was empty. */
function queuePause(context, reason) {
  return withWorkPlan(context, () => writePaused(planDirectory(context), reason));
}
/** Lets the queue run again. */
function queueResume(context) {
  return withWorkPlan(context, () => writeRunning(planDirectory(context)));
}

/** The current plan's mark (see readMark), read under the plan's lock. */
function readWorkPlanMark(context) {
  return withWorkPlan(context, () => readMark(context));
}

/**
 * Moves the mark Update found on to the source after it (planSourceChanges.js carryPlanMarkOverUpdate), under the
 * plan's lock: a mark the AI wrote meanwhile (another `at`) is the newer, and stays.
 * @param {object} context
 * @param {{ at: string, how: string }} found the mark as Update found it
 * @param {object} source the session's source after Update
 * @param {{ files: string[], more?: boolean }} carried the session's own changes since the mark, before Update
 */
function carryWorkPlanMark(context, found, source, carried) {
  return withWorkPlan(context, async () => {
    if ((await readMark(context).catch(() => null))?.at !== found.at) return;
    await writeMark(context, found.how, source, { at: found.at, carried });
  });
}

export {
  acceptDeepRunPartAsIs,
  readPlanFinish,
  recordPlanFinish,
  currentItemChecks,
  currentPlanStep,
  readItemChecks,
  readPlanState,
  planChecking,
  dropsPlanState,
  PLAN_STATE_CHANGED,
  writeItemCheck,
  writePlanState,
  readDeepRunStatus,
  readWorkPlan,
  readWorkPlanMark,
  carryWorkPlanMark,
  readWorkPlanPage,
  recordPrintedFirstPage,
  manageWorkPlan,
  planProgressUpgradeChanges,
  queueAdd,
  queueHead,
  queueList,
  queueMove,
  queuePause,
  queueRemove,
  queueResume,
  readQueuedOrigin,
  __testables
};
