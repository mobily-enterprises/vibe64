// A session's plan queue: plans waiting, in order, after its current plan, kept beside it in the plans folder's
// queue/ (one <id>.json per queued plan and state.json for whether the queue is paused). Its entries are not
// content-addressed plan documents, so plan cleanup never reads or removes them. Every function here takes the plans
// folder and runs unlocked: assistantWorkPlan.js calls each under the plan's own lock, as every plan operation runs.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { PLAN_LIMIT, planBody, planError, planFileError, planFileProblem, planTitle, readPlanFile, writePlan } from "./assistantWorkPlanFiles.js";

const QUEUE_FOLDER = "queue";
const STATE_FILE = "state.json";
// At most this many plans wait in one queue.
const QUEUE_LIMIT = 100;
// An entry's record holds its plan's text as JSON, which may escape every character of it (as \u0000, six bytes).
const ENTRY_LIMIT = 6 * PLAN_LIMIT + 64 * 1024;
const STATE_LIMIT = 16 * 1024;
const REASON_CHARACTERS = 500;
const ENTRY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The queuer's fields an entry keeps besides id and name: what starting work as them needs.
const QUEUER_FIELDS = Object.freeze(["username", "role", "email", "preferredName"]);
const FROM_FIELDS = Object.freeze(["projectSlug", "sessionId", "sessionName"]);
const DIRECTIONS = Object.freeze(["up", "down"]);
// The start of an entry's record as writeEntry writes it: the fields that order the queue, before its plan's text, so
// the queue's head is found reading only this much of each record (orderOf).
const ORDER_BYTES = 512;
const ORDER_PREFIX = /^\{"schemaVersion":1,"id":"([0-9a-f-]{36})","position":(-?\d{1,16}),"queuedAt":("(?:[^"\\]|\\.){1,64}")/u;

/**
 * @typedef {{ id: string | number, name: string, username?: string, role?: string, email?: string,
 *   preferredName?: string }} Queuer
 * @typedef {{ projectSlug: string, sessionId: string, sessionName: string }} QueueOrigin
 * @typedef {{ id: string, title: string, text: string, queuedAt: string, queuedBy: Queuer, from: QueueOrigin | null,
 *   position: number }} QueueEntry
 * @typedef {{ entries: QueueEntry[], paused: boolean, reason: string, pausedAt?: string,
 *   problems: { path: string, problem: string }[] }} Queue
 */

function queueFolder(directory) {
  return path.join(directory, QUEUE_FOLDER);
}
function entryPath(directory, id) {
  if (!ENTRY_ID.test(String(id || ""))) throw planError("Invalid queued plan identity.", "vibe64_work_plan_queue_id_invalid");
  return path.join(queueFolder(directory), id + ".json");
}
const missingEntry = () => planError(
  "That plan is no longer in the queue: it has started or was removed. Read the plan again.",
  "vibe64_work_plan_queue_entry_missing"
);
const isString = (value) => typeof value === "string";

/** The queuer as an entry keeps it, or null when it names nobody: an id and a name, and the fields work as them needs. */
function storedQueuer(by) {
  const idValid = (isString(by?.id) && by.id) || Number.isSafeInteger(by?.id);
  if (!idValid || !isString(by.name) || !by.name.trim()) return null;
  const known = QUEUER_FIELDS.filter((key) => isString(by[key])).map((key) => [key, by[key]]);
  return { id: by.id, name: by.name.trim(), ...Object.fromEntries(known) };
}
/** Where a plan was queued from, as an entry keeps it: null for this session, or another session of the project. */
function originOf(from) {
  if (from === null || from === undefined) return null;
  if (!FROM_FIELDS.every((key) => isString(from[key])) || !from.projectSlug || !from.sessionId) return undefined;
  return Object.fromEntries(FROM_FIELDS.map((key) => [key, from[key]]));
}

/** A queued plan's record, checked; refused when it is not one this release writes. */
function parseEntry(source, id) {
  let record;
  try {
    record = JSON.parse(source);
  } catch {
    record = null;
  }
  const queuedBy = storedQueuer(record?.queuedBy);
  const from = originOf(record?.from);
  if (record?.schemaVersion !== 1 || record.id !== id || !isString(record.title) || !isString(record.text) || !queuedBy ||
      from === undefined || !Number.isSafeInteger(record.position) || !Number.isFinite(Date.parse(record.queuedAt))) {
    throw planError("A queued plan's record is invalid.", "vibe64_work_plan_queue_entry_invalid", { problem: "it is not a queued plan's record" });
  }
  return { id, title: record.title, text: record.text, queuedAt: record.queuedAt, queuedBy, from, position: record.position };
}
/** A queued plan, or null when there is none by that id. */
async function readEntry(directory, id) {
  const file = entryPath(directory, id);
  const source = await readPlanFile(file, { plainText: true, limit: ENTRY_LIMIT });
  return source === null ? null : parseEntry(source, id);
}
function writeEntry(directory, { id, position, queuedAt, title, queuedBy, from, text: plan }) {
  // The fields that order the queue first, its plan's text last (ORDER_PREFIX).
  const record = { schemaVersion: 1, id, position, queuedAt, title, queuedBy, from, text: plan };
  return writePlan(entryPath(directory, id), JSON.stringify(record) + "\n");
}

/**
 * What orders a queued plan, read from the start of its record alone: `{ id, position, queuedAt }`. A record whose
 * start doesn't give them (written in another order, or not a record) is read in full, as `entry`; null when the file
 * is gone. Refused as readEntry refuses a record it can't use.
 */
async function orderOf(directory, id) {
  const file = entryPath(directory, id);
  let start = "";
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if ((await handle.stat()).isFile()) {
      const buffer = Buffer.alloc(ORDER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, ORDER_BYTES, 0);
      start = buffer.subarray(0, bytesRead).toString("utf8");
    }
  } catch {
    start = "";
  } finally {
    await handle?.close();
  }
  const [, recordId, position, queuedAt] = ORDER_PREFIX.exec(start) || [];
  let at = "";
  try {
    at = recordId === id ? JSON.parse(queuedAt) : "";
  } catch {
    at = "";
  }
  if (Number.isSafeInteger(Number(position)) && Number.isFinite(Date.parse(at))) return { id, position: Number(position), queuedAt: at };
  const entry = await readEntry(directory, id);
  return entry && { ...entry, entry };
}

// How much of an entry's record a list of the queue reads, up to its plan's text, which writeEntry writes last.
const SUMMARY_BYTES = 16 * 1024;
const TEXT_FIELD = ",\"text\":\"";

/**
 * A queued plan without its text, read from the start of its record alone: a JSON string never holds a bare quote, so
 * the first `,"text":"` is the record's own text field. A record whose start doesn't give it (written in another order,
 * fields longer than SUMMARY_BYTES, or not a record) is read in full. null when the file is gone; refused as readEntry
 * refuses a record it can't use.
 * @returns {Promise<Omit<QueueEntry, "text"> | null>}
 */
async function summaryOf(directory, id) {
  const file = entryPath(directory, id);
  let start = "";
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (info.isFile() && info.size <= ENTRY_LIMIT) {
      const buffer = Buffer.alloc(Math.min(SUMMARY_BYTES, info.size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      start = buffer.subarray(0, bytesRead).toString("utf8");
    }
  } catch {
    start = "";
  } finally {
    await handle?.close();
  }
  const textAt = start.indexOf(TEXT_FIELD);
  let entry = null;
  if (textAt > 0) {
    try {
      entry = parseEntry(`${start.slice(0, textAt)},"text":""}`, id);
    } catch {
      entry = null;
    }
  }
  entry ||= await readEntry(directory, id);
  if (!entry) return null;
  const { text: _text, ...summary } = entry;
  return summary;
}

/** What is wrong with a queue state's file Vibe64 can't read, in a few words. */
function stateProblem(error) {
  return ["vibe64_work_plan_file_invalid", "vibe64_work_plan_too_large"].includes(error?.code)
    ? `it is not a regular file of at most ${STATE_LIMIT / 1024} KiB`
    : planFileProblem(error);
}
/** A queue paused because its state can't be read: it never starts a plan on a guess. */
const unreadableState = (problem) => ({ paused: true, reason: `The queue's state can't be read: ${problem}` });

/**
 * Whether the queue is paused, and why. A missing record is a queue that runs; one Vibe64 can't read or doesn't know
 * is a paused queue that says so, until Resume queue (or a pause) writes it again.
 */
async function readState(directory) {
  let source;
  try {
    source = await readPlanFile(path.join(queueFolder(directory), STATE_FILE), { plainText: true, limit: STATE_LIMIT });
  } catch (error) {
    return unreadableState(stateProblem(error));
  }
  if (source === null) return { paused: false, reason: "" };
  let record;
  try {
    record = JSON.parse(source);
  } catch {
    return unreadableState("it is not valid JSON");
  }
  if (record?.schemaVersion !== 1 || typeof record.paused !== "boolean") {
    return unreadableState("it is not a queue state this release reads");
  }
  if (!record.paused) return { paused: false, reason: "" };
  return {
    paused: true,
    reason: isString(record.reason) ? record.reason : "",
    ...(Number.isFinite(Date.parse(record.pausedAt)) ? { pausedAt: record.pausedAt } : {})
  };
}
function writeState(directory, state) {
  return writePlan(path.join(queueFolder(directory), STATE_FILE), JSON.stringify({ schemaVersion: 1, ...state }) + "\n");
}

/**
 * The ids of the queue's entry files, from its folder's names alone; null when there is no queue folder.
 * @returns {Promise<string[] | null>}
 */
async function entryIds(directory) {
  const folder = queueFolder(directory);
  let names;
  try {
    if (!(await lstat(folder)).isDirectory()) throw planError("The plan queue must not be a link.", "vibe64_work_plan_queue_link");
    names = await readdir(folder);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw planFileError(folder, error);
  }
  return names.filter((name) => name.endsWith(".json") && ENTRY_ID.test(name.slice(0, -5))).map((name) => name.slice(0, -5));
}

/** Queue order: by position, then by when each was queued. */
function queueOrder(one, other) {
  return one.position - other.position || one.queuedAt.localeCompare(other.queuedAt) || one.id.localeCompare(other.id);
}

/**
 * A queue folder Vibe64 can't read (a link, or one it may not open): an empty queue that starts nothing, with the folder
 * named among its problems, as a broken entry file is, so a read of the plan says so instead of failing.
 */
function unreadableFolder(directory, error) {
  return { paused: false, reason: "", problems: [{ path: queueFolder(directory), problem: planFileProblem(error) }] };
}

/**
 * The queue in order, whether it is paused and why, and the entry files it could not use (left out and named, as plan
 * history does). A missing queue folder is an empty queue that runs; one Vibe64 can't read is named (unreadableFolder).
 * With `text: false` no plan's text is read (summaryOf): a record broken only in its text is then listed, and named
 * once its text is read. Only adding an entry reads the queue so (addQueueEntry); the plan reads that show the queue
 * as a list (queueView, in assistantWorkPlan.js) still read it in full, every queued plan's text included.
 * @param {string} directory the plans folder
 * @param {{ text?: boolean }} [options]
 * @returns {Promise<Queue>}
 */
async function readQueue(directory, { text = true } = {}) {
  let ids;
  try {
    ids = await entryIds(directory);
  } catch (error) {
    return { entries: [], ...unreadableFolder(directory, error) };
  }
  return readEntries(directory, ids, { text });
}

/**
 * The queue of the entries `ids` names (entryIds'), in order: read in full, or with `text: false` without their text.
 * @param {string} directory the plans folder
 * @param {string[] | null} ids
 * @param {{ text?: boolean }} [options]
 * @returns {Promise<Queue>}
 */
async function readEntries(directory, ids, { text = true } = {}) {
  if (!ids) return { entries: [], paused: false, reason: "", problems: [] };
  const problems = [];
  const read = await Promise.all(ids.map((id) => (text ? readEntry : summaryOf)(directory, id).catch((error) => {
    problems.push({ path: entryPath(directory, id), problem: planFileProblem(error) });
    return null;
  })));
  return {
    entries: read.filter(Boolean).sort(queueOrder),
    ...await readState(directory),
    problems: problems.sort((one, other) => one.path.localeCompare(other.path))
  };
}

/**
 * The queue's first plan, read in full, and how many plans it holds, reading of the others only the start of their
 * records (orderOf), never their text. A head whose record turns out broken is skipped and named, as readQueue names
 * it, and the next is read; size counts the plans whose order could be read, less any head skipped.
 * @param {string} directory the plans folder
 * @returns {Promise<{ head: QueueEntry | null, size: number, paused: boolean, reason: string, pausedAt?: string,
 *   problems: { path: string, problem: string }[] }>}
 */
async function readQueueHead(directory) {
  let ids;
  try {
    ids = await entryIds(directory);
  } catch (error) {
    return { head: null, size: 0, ...unreadableFolder(directory, error) };
  }
  if (!ids) return { head: null, size: 0, paused: false, reason: "", problems: [] };
  const problems = [];
  const named = (id) => (error) => {
    problems.push({ path: entryPath(directory, id), problem: planFileProblem(error) });
    return null;
  };
  const ordered = (await Promise.all(ids.map((id) => orderOf(directory, id).catch(named(id))))).filter(Boolean).sort(queueOrder);
  let head = null;
  let skipped = 0;
  for (const order of ordered) {
    head = order.entry || await readEntry(directory, order.id).catch(named(order.id));
    if (head) break;
    skipped += 1;
  }
  return {
    head,
    size: ordered.length - skipped,
    ...await readState(directory),
    problems: problems.sort((one, other) => one.path.localeCompare(other.path))
  };
}

/** Who queued a plan, as a read shows them: their id and name, never what else starting work as them needs. */
const shownQueuer = ({ id, name }) => ({ id, name });

/**
 * The queue as a read of the plan shows it: each entry without its plan's text, in order.
 * @param {Queue} queue
 */
function queueView({ entries, paused, reason }) {
  return {
    entries: entries.map(({ id, title, queuedAt, queuedBy, from }) => ({ id, title, queuedAt, queuedBy: shownQueuer(queuedBy), from })),
    paused,
    reason
  };
}

/**
 * One queued plan with its text, for a read of it.
 * @returns {Promise<Omit<QueueEntry, "position">>}
 */
async function readQueueEntry(directory, id) {
  const entry = await readEntry(directory, id);
  if (!entry) throw missingEntry();
  const { position: _position, queuedBy, ...queued } = entry;
  return { ...queued, queuedBy: shownQueuer(queuedBy) };
}

/**
 * Adds a plan to the queue, last. Its text is read as `plan new` reads a plan: a Markdown title and checklists. A queue
 * folder Vibe64 can't read refuses it.
 * @param {string} directory the plans folder
 * @param {{ text: string, queuedBy: Queuer, from?: QueueOrigin | null }} input
 * @returns {Promise<{ entry: QueueEntry, ordinal: number, ahead: string | null, paused: boolean, reason: string }>}
 *   ordinal: its place, 1 for the first; ahead: the title of the plan just ahead of it in the queue
 */
async function addQueueEntry(directory, input) {
  const body = planBody(isString(input?.text) ? input.text : "");
  const queuedBy = storedQueuer(input.queuedBy);
  if (!queuedBy) throw planError("A queued plan names who queued it: their id and name.", "vibe64_work_plan_queue_queuer_invalid");
  const from = originOf(input.from);
  if (from === undefined) {
    throw planError("A queued plan's origin names its project and session.", "vibe64_work_plan_queue_origin_invalid");
  }
  // Only the plans' count, positions and the last one's title: none of their text.
  const queue = await readEntries(directory, await entryIds(directory), { text: false });
  if (queue.entries.length >= QUEUE_LIMIT) {
    throw planError(`The queue already holds ${QUEUE_LIMIT} plans. Remove one before queueing another.`, "vibe64_work_plan_queue_full");
  }
  const positions = queue.entries.map((entry) => entry.position);
  const position = positions.length ? Math.max(...positions) + 1 : 0;
  const entry = {
    id: randomUUID(), title: planTitle(body), text: body + "\n", queuedAt: new Date().toISOString(), queuedBy, from, position
  };
  await writeEntry(directory, entry);
  const ahead = queue.entries.at(-1)?.title ?? null;
  return { entry, ordinal: queue.entries.length + 1, ahead, paused: queue.paused, reason: queue.reason };
}

/** Removes an entry's file; once no plan is left, the queue runs again: an empty queue is never paused. */
async function removeEntryFile(directory, id) {
  await rm(entryPath(directory, id));
  if ((await entryIds(directory))?.length === 0 && (await readState(directory)).paused) await writeState(directory, { paused: false });
}

/**
 * Removes a queued plan, only while it is still queued: refused (vibe64_work_plan_queue_entry_missing) once it has
 * started or was removed.
 * @returns {Promise<QueueEntry>} the plan removed
 */
async function removeQueueEntry(directory, id) {
  const entry = await readEntry(directory, id);
  if (!entry) throw missingEntry();
  await removeEntryFile(directory, id);
  return entry;
}

/**
 * Moves a queued plan one place up or down. One already first (up) or last (down) stays where it is.
 * @param {string} directory
 * @param {string} id
 * @param {"up" | "down"} direction
 * @returns {Promise<Queue & { moved: boolean }>} the queue after the move
 */
async function moveQueueEntry(directory, id, direction) {
  if (!DIRECTIONS.includes(direction)) throw planError("A queued plan moves up or down.", "vibe64_work_plan_queue_direction_invalid");
  entryPath(directory, id);
  const queue = await readEntries(directory, await entryIds(directory));
  const index = queue.entries.findIndex((entry) => entry.id === id);
  if (index < 0) throw missingEntry();
  const target = index + (direction === "up" ? -1 : 1);
  if (target < 0 || target >= queue.entries.length) return { ...queue, moved: false };
  const entries = [...queue.entries];
  [entries[index], entries[target]] = [entries[target], entries[index]];
  // Positions become each plan's place, rewriting only the records whose position changes.
  const placed = entries.map((entry, position) => ({ ...entry, position }));
  for (const [place, entry] of placed.entries()) {
    if (entries[place].position !== entry.position) await writeEntry(directory, entry);
  }
  return { ...queue, entries: placed, moved: true };
}

/**
 * Pauses the queue with its reason, only while a plan waits in it, checked in the same step: an empty queue has nothing
 * to hold back and is never paused, so it stays as it is. Nothing queued starts until it is resumed; a later pause
 * replaces the reason.
 * @returns {Promise<{ paused: true, reason: string, pausedAt: string } | null>} null: the queue was empty
 */
async function writePaused(directory, reason) {
  const said = isString(reason) ? Array.from(reason.replace(/\s+/gu, " ").trim()) : [];
  if (!said.length) throw planError("Say why the queue pauses: the plan shows the reason.", "vibe64_work_plan_queue_reason_required");
  if (!(await entryIds(directory))?.length) return null;
  const state = {
    paused: true,
    reason: said.length > REASON_CHARACTERS ? said.slice(0, REASON_CHARACTERS - 1).join("") + "…" : said.join(""),
    pausedAt: new Date().toISOString()
  };
  await writeState(directory, state);
  return state;
}

/**
 * Lets the queue run again.
 * @returns {Promise<{ paused: false, resumed: boolean }>} resumed: whether it was paused
 */
async function writeRunning(directory) {
  const { paused } = await readState(directory);
  if (paused) await writeState(directory, { paused: false });
  return { paused: false, resumed: paused };
}

export {
  addQueueEntry,
  moveQueueEntry,
  queueView,
  readQueue,
  readQueueEntry,
  readQueueHead,
  removeQueueEntry,
  writePaused,
  writeRunning
};
