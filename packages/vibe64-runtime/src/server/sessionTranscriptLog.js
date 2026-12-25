import { constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { isPlainObject, vibe64Error } from "@local/vibe64-core/server/core";
import { fileIdentity } from "./sessionFiles.js";
import { CONVERSATION_MESSAGE_ROLES, CONVERSATION_TURN_ID_PATTERN } from "./sessionRecordRules.js";
import { openSessionFile, openSessionFileToRead, writeSessionFile } from "./sessionStoreLayout.js";

/**
 * A chat's current file, `conversation-log/transcript.jsonl`: one JSON record per
 * line, each line ending in a newline. It holds the chat's newest turns; the
 * older ones are its history (sessionTranscriptHistory.js), which this file's
 * snapshot only describes.
 *
 * - The first line is a snapshot: `{"version":4,"metadata":{...},"rewound":[...],
 *   "turns":[[turnId,{messages,metadata?}],...],"summary"?:{...},"history"?:{...}}`,
 *   where `turns` are the current turns and `history`, when the chat has any, is
 *   its fixed-size header (HISTORY_FIELDS: how many turns, their ids as runs,
 *   how many message ids, the id shards' bits, the generation of its files and
 *   its revision, the largest revision stamp of any history turn).
 * - Every later line is what one committed transaction changed, and nothing else:
 *   `{"turns":[[turnId,{"keep"?:n,"messages"?:[...],"metadata"?:PATCH}],...],
 *   "metadata"?:PATCH,"summary"?:{...}|null}`. A turn it names that the chat
 *   lacks is added after the others; one it has keeps its first `keep` messages
 *   (all of them when `keep` is absent), then gains `messages`.
 * - A PATCH is a list of edits to an object: `[path, value]` sets the value at
 *   path (a list of keys), `[path]` removes it, and the empty path is the whole
 *   object. Only what changed is written, so a status, a red interruption
 *   entry or a native receipt costs its own bytes, not the chat's.
 * - A later snapshot line replaces everything before it.
 *
 * Writing a message therefore appends one line whose size does not depend on
 * the chat's length, and syncs it. A crash can leave only the line being
 * appended unfinished: reading ignores the bytes after the last newline, and a
 * last line that is not JSON (blocks that never reached the disk), and the next
 * append removes them before it writes. Any other unreadable line is damage,
 * and the chat is refused rather than read without it.
 *
 * A change no line can say (a turn removed or moved, rewind markers or the
 * history changed), and the change that takes the lines after the snapshot past
 * 1/64 of it (or past 64 KiB, for a small chat), is saved as the current file
 * whole instead: one snapshot line, published in one step over the file. The
 * current file holds at most 64 turns (sessionTranscriptHistory.js moves older
 * ones to history), so loading it parses a bounded record and at most 64 KiB
 * more, at 50 turns as at 50,000. The editor keeps the chats it parsed, up to
 * CACHE_BYTES of their files, and a kept chat whose file another writer
 * appended to is read from where the kept one ended: an append costs its own
 * bytes to read, at 1 MB as at 20 MB.
 *
 * A chat lives in its session's folder, which the session can write, so every
 * read and write here, and in its history, opens the chat's files below `root`
 * (the session's folder; the chat's own folder when not given) as themselves,
 * never through a link (sessionStoreLayout.js, SESSION_FOLDER_FILES): a link
 * the session leaves in a file's or a folder's place is refused, and nothing
 * it leads to is read, truncated or written.
 *
 * The chat's revision (JSKIT's: one more with each write that changes a turn,
 * which stamps what it changed) is the larger of the history header's and the
 * current turns' largest stamp, so it needs no history file.
 *
 * Version 3, release 12's file, is the same without the header's revision (and
 * its history index without each segment's). This release reads it, finding
 * the revision from its history turns, and saves it as version 4 at its next
 * write; 20261130-chat-history-revisions converts every chat offline. Release
 * 12 refuses version 4. The whole-chat file before it (version 2) is refused
 * until the offline state upgrade has converted it.
 */

const TRANSCRIPT_LOG_FILE = "transcript.jsonl";
/** The previous release's whole-record transcript, which only the offline state upgrade reads. */
const LEGACY_TRANSCRIPT_FILE = "transcript.json";
/**
 * What the upgrade leaves in a converted chat's transcript.json: a note naming
 * the file that replaced it, which this release never reads. The previous
 * release refuses it ("unsupported or damaged format"), so that release, put
 * back on a workspace whose upgrade stopped part way, refuses a converted chat
 * instead of opening it as an empty one and writing a second history beside it.
 */
const MOVED_TRANSCRIPT_NOTE = `${JSON.stringify({ version: 2, movedTo: "transcript.jsonl" })}\n`;
const TRANSCRIPT_LOG_VERSION = 4;
/**
 * Release 12's current file: a history header without the revision. Read, and saved as version 4 at the chat's next
 * write; the release after this one refuses it (docs/state-upgrades.md, 20261130-chat-history-revisions).
 */
const PREVIOUS_TRANSCRIPT_LOG_VERSION = 3;
const READ_VERSIONS = [PREVIOUS_TRANSCRIPT_LOG_VERSION, TRANSCRIPT_LOG_VERSION];
/** The transcript.jsonl before history, the whole chat in its snapshot, which only the offline state upgrades read and write. */
const WHOLE_TRANSCRIPT_LOG_VERSION = 2;
const NEWLINE = 0x0a;
const SNAPSHOT_FIELDS = new Set(["version", "metadata", "rewound", "turns", "summary", "history"]);
const PREVIOUS_HISTORY_FIELDS = ["turns", "runs", "ids", "bits", "generation"];
const HISTORY_FIELDS = [...PREVIOUS_HISTORY_FIELDS, "revision"];
const CHANGE_FIELDS = new Set(["turns", "metadata", "summary"]);
// The lines a chat keeps after its snapshot before it is saved whole again: the larger of these.
const CHECKPOINT_SHARE = 64;
const CHECKPOINT_FLOOR_BYTES = 64 * 1024;
const TURN_CHANGE_FIELDS = new Set(["keep", "messages", "metadata"]);
const TURN_FIELDS = new Set(["messages", "metadata"]);
// The parsed chats kept, by the bytes of the files they were read from: ten busy sessions' chats at several MB each.
// The chat read last stays even when it alone is larger.
const CACHE_BYTES = 64 * 1024 * 1024;
// The last bytes of a kept chat's readable part, which a file that grew by appends still holds where they were.
const END_CHECK_BYTES = 256;
const NO_BYTES = Buffer.alloc(0);

// Parsed chats, reused while the file's device, inode, size and modification time are unchanged, and extended from
// the appended tail when the same file grew; `bytes` is the sum of their validBytes.
// readable-check: allow no-process-state - per-process: parsed chats, kept while each file keeps its identity
const transcriptCache = { entries: new Map(), bytes: 0 };
// The read and parse under way for each file identity, which every reader that finds it unparsed meanwhile shares.
// readable-check: allow no-process-state - per-process: the chat reads in flight, which readers of the same file share
const transcriptReads = new Map();

function damagedTranscript() {
  return vibe64Error(
    "Conversation storage is not valid JSON. Restore it before continuing.",
    "vibe64_invalid_conversation_storage"
  );
}

function conversationUpgradeRequired() {
  return vibe64Error(
    "This conversation needs the offline state upgrade. Stop services and run the candidate upgrade-state command before opening it.",
    "vibe64_conversation_upgrade_required"
  );
}

function unsupportedTranscript() {
  return vibe64Error(
    "Conversation storage has an unsupported or damaged format. Restore it before continuing.",
    "vibe64_invalid_conversation_storage_format"
  );
}

function validMessage(message) {
  return isPlainObject(message) && CONVERSATION_MESSAGE_ROLES.includes(message.role) &&
    typeof message.text === "string" && typeof message.at === "string" && Number.isFinite(Date.parse(message.at)) &&
    (message.messageId === undefined || typeof message.messageId === "string");
}

function validTurn(turnId, turn) {
  return typeof turnId === "string" && CONVERSATION_TURN_ID_PATTERN.test(turnId) && isPlainObject(turn) &&
    Object.keys(turn).every((key) => TURN_FIELDS.has(key)) && Array.isArray(turn.messages) &&
    (turn.metadata === undefined || isPlainObject(turn.metadata)) && turn.messages.every(validMessage);
}

function validSummary(summary) {
  return summary === undefined ||
    (isPlainObject(summary) && typeof summary.text === "string" && typeof summary.throughTurnId === "string");
}

const safeCount = (value, least = 0) => Number.isSafeInteger(value) && value >= least;

/**
 * A history header: `turns` turns whose ids are the numbers of `runs` ([first, count] runs, ascending and apart),
 * `ids` message ids in its id shards, 2^`bits` shards, the `generation` of its newest files and, from version 4, the
 * `revision`, the largest revision stamp of its turns (0 for none).
 */
function validHistory(history) {
  if (history === undefined) return true;
  const fields = isPlainObject(history) && Object.hasOwn(history, "revision") ? HISTORY_FIELDS : PREVIOUS_HISTORY_FIELDS;
  if (!isPlainObject(history) || Object.keys(history).length !== fields.length ||
      !fields.every((key) => Object.hasOwn(history, key)) || !safeCount(history.turns, 1) ||
      (history.revision !== undefined && !safeCount(history.revision)) ||
      !safeCount(history.ids) || !safeCount(history.generation, 1) || !Number.isSafeInteger(history.bits) ||
      history.bits < 0 || history.bits > 16 || !Array.isArray(history.runs) || !history.runs.length) {
    return false;
  }
  let next = 1;
  let turns = 0;
  for (const run of history.runs) {
    if (!Array.isArray(run) || run.length !== 2 || !safeCount(run[0], next) || !safeCount(run[1], 1) ||
        run[0] + run[1] > 1_000_000) {
      return false;
    }
    next = run[0] + run[1] + 1;
    turns += run[1];
  }
  return turns === history.turns;
}

/** Whether a history header holds the turn with this id. */
function historyHasTurn(history, turnId) {
  if (!history || typeof turnId !== "string" || !CONVERSATION_TURN_ID_PATTERN.test(turnId)) return false;
  const number = Number(turnId);
  return history.runs.some(([first, count]) => number >= first && number < first + count);
}

/** The number of a history's newest turn (0 for none): every current turn's id is above it. */
function historyLastTurnNumber(history) {
  if (!history) return 0;
  const [first, count] = history.runs.at(-1);
  return first + count - 1;
}

/** A chat record: metadata, rewind markers, current turns, the optional compaction summary and history header. */
function validateTranscriptRecord(record, turnIds = record.turns.keys()) {
  if (!isPlainObject(record.metadata) || !Array.isArray(record.rewound) || !validSummary(record.summary) ||
      !validHistory(record.history) ||
      record.rewound.some((turnId) => !record.turns.has(turnId) && !historyHasTurn(record.history, turnId))) {
    throw unsupportedTranscript();
  }
  const last = historyLastTurnNumber(record.history);
  for (const turnId of turnIds) {
    if (!validTurn(turnId, record.turns.get(turnId)) || Number(turnId) <= last) throw unsupportedTranscript();
  }
  return record;
}

function emptyTranscriptRecord() {
  return { turns: new Map(), metadata: {}, rewound: [] };
}

function snapshotLine(record, version = TRANSCRIPT_LOG_VERSION) {
  // A version 4 header holds the revision, which a version 3 one lacks: a write never saves one under the other's version.
  if (record.history && Object.hasOwn(record.history, "revision") !== (version === TRANSCRIPT_LOG_VERSION)) throw unsupportedTranscript();
  return `${JSON.stringify({
    version,
    metadata: record.metadata,
    rewound: record.rewound,
    turns: [...record.turns],
    ...(record.summary ? { summary: record.summary } : {}),
    ...(record.history ? { history: record.history } : {})
  })}\n`;
}

/** A snapshot of one of `versions`: a version 4 history header holds the revision, a version 3 one does not. */
function recordFromSnapshot(value, versions) {
  if (!versions.includes(WHOLE_TRANSCRIPT_LOG_VERSION) && value?.version === WHOLE_TRANSCRIPT_LOG_VERSION) {
    throw conversationUpgradeRequired();
  }
  if (!isPlainObject(value) || !versions.includes(value.version) ||
      Object.keys(value).some((key) => !SNAPSHOT_FIELDS.has(key)) || !Array.isArray(value.turns) ||
      (value.history !== undefined && (value.version === WHOLE_TRANSCRIPT_LOG_VERSION || !isPlainObject(value.history) ||
        Object.hasOwn(value.history, "revision") !== (value.version === TRANSCRIPT_LOG_VERSION)))) {
    throw unsupportedTranscript();
  }
  const turns = new Map();
  for (const entry of value.turns) {
    if (!Array.isArray(entry) || entry.length !== 2 || turns.has(entry[0])) throw unsupportedTranscript();
    turns.set(entry[0], entry[1]);
  }
  return {
    metadata: value.metadata,
    rewound: value.rewound,
    turns,
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.history !== undefined ? { history: value.history } : {})
  };
}

const present = (object, key) => Object.hasOwn(object, key) && object[key] !== undefined;

/**
 * Patching keeps an object's remaining keys where they are and adds new ones
 * after them, so a patch can only reproduce `after` when its keys already have
 * that order; otherwise the object is written whole.
 */
function keepsKeyOrder(before, after) {
  const kept = Object.keys(before).filter((key) => present(before, key) && present(after, key));
  const keys = Object.keys(after).filter((key) => present(after, key));
  return kept.every((key, index) => keys[index] === key);
}

/** The edits that turn `before` into `after`, as their JSON reads: an undefined value is an absent key. */
function patchEdits(before, after, keys = [], edits = []) {
  if (before === after) return edits;
  if (isPlainObject(before) && isPlainObject(after) && keepsKeyOrder(before, after)) {
    for (const key of Object.keys(before)) {
      if (present(before, key) && !present(after, key)) edits.push([[...keys, key]]);
    }
    for (const key of Object.keys(after)) {
      if (!present(after, key)) continue;
      if (!present(before, key)) edits.push([[...keys, key], after[key]]);
      else patchEdits(before[key], after[key], [...keys, key], edits);
    }
    return edits;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) edits.push(after === undefined ? [keys] : [keys, after]);
  return edits;
}

/** Applies a PATCH to an object this read owns; returns the (possibly replaced) object. */
function applyPatch(target, edits) {
  if (!Array.isArray(edits)) throw unsupportedTranscript();
  let root = target;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    if (!Array.isArray(edit) || edit.length < 1 || edit.length > 2 || !Array.isArray(edit[0])) throw unsupportedTranscript();
    const keys = edit[0];
    if (!keys.length) {
      root = edit[1];
      continue;
    }
    let parent = root;
    for (let depth = 0; depth < keys.length - 1; depth += 1) {
      const key = keys[depth];
      if (typeof key !== "string" || !isPlainObject(parent) || !Object.hasOwn(parent, key)) throw unsupportedTranscript();
      parent = parent[key];
    }
    const key = keys[keys.length - 1];
    if (typeof key !== "string" || !isPlainObject(parent)) throw unsupportedTranscript();
    if (edit.length === 1) delete parent[key];
    // A key named __proto__ is a key here, as in JSON; assigning it would set the object's prototype instead.
    else if (key === "__proto__") Object.defineProperty(parent, key, { value: edit[1], enumerable: true, writable: true, configurable: true });
    else parent[key] = edit[1];
  }
  return root;
}

function applyChange(record, change) {
  if (!isPlainObject(change) || !Object.keys(change).length || Object.keys(change).some((key) => !CHANGE_FIELDS.has(key)) ||
      (change.turns !== undefined && !Array.isArray(change.turns))) {
    throw unsupportedTranscript();
  }
  const turns = change.turns || [];
  for (let index = 0; index < turns.length; index += 1) {
    const entry = turns[index];
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isPlainObject(entry[1]) ||
        Object.keys(entry[1]).some((key) => !TURN_CHANGE_FIELDS.has(key))) {
      throw unsupportedTranscript();
    }
    const turnId = entry[0];
    const { keep, messages = [], metadata } = entry[1];
    let turn = record.turns.get(turnId);
    if (!turn) {
      turn = { messages: [] };
      record.turns.set(turnId, turn);
    }
    if (!Array.isArray(turn.messages) || !Array.isArray(messages) ||
        (keep !== undefined && (!Number.isSafeInteger(keep) || keep < 0 || keep > turn.messages.length))) {
      throw unsupportedTranscript();
    }
    if (keep !== undefined) turn.messages.length = keep;
    for (const message of messages) turn.messages.push(message);
    if (metadata !== undefined) {
      const next = applyPatch(turn.metadata, metadata);
      if (next === undefined) delete turn.metadata;
      else turn.metadata = next;
    }
  }
  if (change.metadata !== undefined) record.metadata = applyPatch(record.metadata, change.metadata);
  if (change.summary === null) delete record.summary;
  else if (change.summary !== undefined) record.summary = change.summary;
}

/**
 * The records of a transcript's complete lines and where each line ends.
 * Every line is parsed at once when the chat is whole; a line that is not JSON
 * is the unfinished last append only when it is the last line after the
 * snapshot, and is left out; `afterSnapshot` says the buffer is a file's
 * appended tail, whose first line already follows one.
 */
function transcriptLines(buffer, afterSnapshot = false) {
  const end = buffer.lastIndexOf(NEWLINE) + 1;
  if (!end) throw damagedTranscript();
  const ends = [];
  for (let index = buffer.indexOf(NEWLINE); index >= 0 && index < end; index = buffer.indexOf(NEWLINE, index + 1)) ends.push(index + 1);
  try {
    const text = buffer.toString("utf8", 0, end - 1);
    const lines = ends.length === 1 ? [JSON.parse(text)] : JSON.parse(`[${text.replaceAll("\n", ",")}]`);
    if (lines.length === ends.length) return { lines, ends };
  } catch {
    // A line is not JSON: find it below.
  }
  const lines = [];
  for (let index = 0; index < ends.length; index += 1) {
    const start = index ? ends[index - 1] : 0;
    try {
      lines.push(JSON.parse(buffer.toString("utf8", start, ends[index] - 1)));
    } catch {
      if (index === ends.length - 1 && (index || afterSnapshot)) return { lines, ends: ends.slice(0, index) };
      throw damagedTranscript();
    }
  }
  return { lines, ends };
}

function parseLog(buffer, versions) {
  const { lines, ends } = transcriptLines(buffer);
  let record = recordFromSnapshot(lines[0], versions);
  let snapshot = 0;
  for (let index = 1; index < lines.length; index += 1) {
    if (isPlainObject(lines[index]) && Object.hasOwn(lines[index], "version")) {
      record = recordFromSnapshot(lines[index], versions);
      snapshot = index;
    } else {
      applyChange(record, lines[index]);
    }
  }
  const validBytes = ends.at(-1);
  const snapshotEnd = ends[snapshot];
  return {
    record: validateTranscriptRecord(record),
    version: lines[snapshot].version,
    validBytes,
    snapshotBytes: snapshotEnd - (snapshot ? ends[snapshot - 1] : 0),
    changeBytes: validBytes - snapshotEnd
  };
}

/**
 * The chat a current file's bytes hold: `{ record, version, validBytes,
 * snapshotBytes, changeBytes }`, where version is its snapshot's (3 or 4),
 * validBytes how many of the bytes it is read from (the rest are an unfinished
 * append), snapshotBytes the length of its last snapshot line and changeBytes
 * the length of the lines after that one. A whole-chat file (version 2) is
 * refused: the offline upgrade converts it.
 * @param {Buffer} buffer
 */
function parseTranscriptLog(buffer) {
  return parseLog(buffer, READ_VERSIONS);
}

/** parseTranscriptLog for the whole-chat file (version 2), which only the offline upgrades read. */
function parseWholeTranscriptLog(buffer) {
  return parseLog(buffer, [WHOLE_TRANSCRIPT_LOG_VERSION]);
}

/**
 * The change line from the saved record to the next one; null when nothing
 * changed, undefined when no change line can say it. Only changed turns are
 * visited past a reference comparison: a transaction copies each turn it
 * changes and keeps the saved objects of every other one (and of every message
 * it keeps).
 */
function changeLine(saved, next) {
  if (next.rewound !== saved.rewound && JSON.stringify(next.rewound) !== JSON.stringify(saved.rewound)) return undefined;
  if (next.history !== saved.history && JSON.stringify(next.history) !== JSON.stringify(saved.history)) return undefined;
  const turns = [];
  const savedOrder = saved.turns.keys();
  let added = false;
  for (const [turnId, turn] of next.turns) {
    const before = saved.turns.get(turnId);
    if (before === undefined) added = true;
    else if (added || savedOrder.next().value !== turnId) return undefined;
    if (turn === before) continue;
    if (!validTurn(turnId, turn)) throw unsupportedTranscript();
    const savedMessages = before?.messages || [];
    let keep = 0;
    while (keep < savedMessages.length && keep < turn.messages.length && savedMessages[keep] === turn.messages[keep]) keep += 1;
    const change = {
      ...(keep < savedMessages.length ? { keep } : {}),
      ...(keep < turn.messages.length ? { messages: turn.messages.slice(keep) } : {})
    };
    const metadata = patchEdits(before?.metadata, turn.metadata);
    if (metadata.length) change.metadata = metadata;
    if (before === undefined || Object.keys(change).length) turns.push([turnId, change]);
  }
  if (!savedOrder.next().done) return undefined;
  if (!isPlainObject(next.metadata) || !validSummary(next.summary)) throw unsupportedTranscript();
  const change = turns.length ? { turns } : {};
  const metadata = patchEdits(saved.metadata, next.metadata);
  if (metadata.length) change.metadata = metadata;
  if (next.summary !== saved.summary && JSON.stringify(next.summary) !== JSON.stringify(saved.summary)) {
    change.summary = next.summary ?? null;
  }
  return Object.keys(change).length ? `${JSON.stringify(change)}\n` : null;
}

/**
 * The line that records what changed from the saved record to the next one
 * (a snapshot line when no change line can say it), or null when nothing did.
 */
function transcriptChangeLine(saved, next) {
  const line = changeLine(saved, next);
  return line === undefined ? snapshotLine(validateTranscriptRecord(next)) : line;
}

/** Keeps an entry as the newest, letting the oldest go while the kept ones are over CACHE_BYTES. */
function remember(filePath, entry) {
  const { entries } = transcriptCache;
  const before = entries.get(filePath);
  if (before) {
    entries.delete(filePath);
    transcriptCache.bytes -= before.validBytes;
  }
  entries.set(filePath, entry);
  transcriptCache.bytes += entry.validBytes;
  for (const [oldest, kept] of entries) {
    if (transcriptCache.bytes <= CACHE_BYTES || oldest === filePath) break;
    entries.delete(oldest);
    transcriptCache.bytes -= kept.validBytes;
  }
  return entry;
}

/** The last END_CHECK_BYTES of `kept` followed by `added`, as a buffer of its own. */
function endBytesOf(kept, added) {
  const tail = added.subarray(Math.max(0, added.length - END_CHECK_BYTES));
  return Buffer.from(Buffer.concat([kept || NO_BYTES, tail]).subarray(-END_CHECK_BYTES));
}

/**
 * The saved chat at filePath: `{ identity, record, version, validBytes, snapshotBytes, changeBytes, endBytes }`
 * (parseTranscriptLog says what the sizes are; endBytes are the readable part's last bytes). Rejects with
 * ENOENT when there is none. The record is shared: never change it in place.
 * Concurrent readers of one unparsed file identity share its single read.
 * @param {string} filePath
 * @param {string} [root] the session's folder, which holds the chat (the chat's own folder when not given)
 */
async function readTranscriptLog(filePath, root = path.dirname(filePath)) {
  const handle = await openSessionFileToRead(root, filePath);
  try {
    const stats = await handle.stat({ bigint: true });
    const identity = fileIdentity(stats);
    const cached = transcriptCache.entries.get(filePath);
    if (cached?.identity === identity) return remember(filePath, cached);
    const key = `${filePath}\0${identity}`;
    let reading = transcriptReads.get(key);
    if (!reading) {
      reading = readChangedTranscript(handle, stats, identity, cached).finally(() => transcriptReads.delete(key));
      transcriptReads.set(key, reading);
    }
    return remember(filePath, await reading);
  } finally {
    await handle.close();
  }
}

/**
 * The chat a changed file holds: when it is the kept chat's file grown by appends (the same device and inode, still
 * holding the kept part's last bytes where they were), only its new bytes are read and parsed, onto a copy of the
 * kept record; otherwise the whole file.
 */
async function readChangedTranscript(handle, stats, identity, cached) {
  if (cached?.endBytes && cached.identity.startsWith(`${stats.dev}:${stats.ino}:`) && stats.size > BigInt(cached.validBytes)) {
    const from = cached.validBytes - cached.endBytes.length;
    const bytes = await readTranscriptBytes(handle, from, stats.size);
    if (bytes.subarray(0, cached.endBytes.length).equals(cached.endBytes)) {
      const appended = appendedTranscript(cached, bytes.subarray(cached.endBytes.length));
      if (appended) return { ...appended, identity };
    }
  }
  const buffer = await readTranscriptBytes(handle, 0, stats.size);
  const parsed = parseTranscriptLog(buffer);
  return { identity, ...parsed, endBytes: endBytesOf(null, buffer.subarray(0, parsed.validBytes)) };
}

/**
 * The kept chat with the lines appended after it applied, as a whole parse of the file would read it; null when a
 * snapshot line was appended (the file is then read whole). Bytes after the last newline are an unfinished append.
 */
function appendedTranscript(cached, tail) {
  if (tail.indexOf(NEWLINE) < 0) return { ...cached };
  const { lines, ends } = transcriptLines(tail, true);
  if (lines.some((line) => isPlainObject(line) && Object.hasOwn(line, "version"))) return null;
  const record = ownedCopy(cached.record, lines);
  const turnIds = new Set();
  for (const line of lines) {
    applyChange(record, line);
    for (const [turnId] of line.turns || []) turnIds.add(turnId);
  }
  validateTranscriptRecord(record, turnIds);
  const added = ends.at(-1) ?? 0;
  return {
    ...cached,
    record,
    validBytes: cached.validBytes + added,
    changeBytes: cached.changeBytes + added,
    endBytes: endBytesOf(cached.endBytes, tail.subarray(0, added))
  };
}

/**
 * A copy of a shared record that these change lines may change in place: its metadata and the turns they name are
 * copied, and every other turn (and every message) is the shared one. It holds only what a whole parse gives
 * (recordFromSnapshot's fields): a record this process saved also carries what its writer derived from it, such as
 * JSKIT's message index, which would not list the messages the change lines add (25 Dec 2026: a steer reply's
 * correction became a turn of its own when its message was missing from that index).
 */
function ownedCopy(record, changes) {
  const copy = {
    metadata: record.metadata,
    rewound: record.rewound,
    turns: new Map(record.turns),
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    ...(record.history !== undefined ? { history: record.history } : {})
  };
  for (const change of changes) {
    if (!isPlainObject(change)) continue;
    if (change.metadata !== undefined && copy.metadata === record.metadata) copy.metadata = structuredClone(record.metadata);
    for (const entry of Array.isArray(change.turns) ? change.turns : []) {
      const turnId = Array.isArray(entry) ? entry[0] : undefined;
      const turn = record.turns.get(turnId);
      if (!turn || copy.turns.get(turnId) !== turn) continue;
      copy.turns.set(turnId, {
        ...turn,
        messages: Array.isArray(turn.messages) ? [...turn.messages] : turn.messages,
        ...(turn.metadata !== undefined ? { metadata: structuredClone(turn.metadata) } : {})
      });
    }
  }
  return copy;
}

/** Exactly the bytes from `from` to the size a file's identity names, even while another process appends. */
async function readTranscriptBytes(handle, from, fileSize) {
  const size = Number(fileSize) - from;
  const buffer = Buffer.allocUnsafe(size);
  let read = 0;
  while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, from + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

function changedTranscript() {
  return vibe64Error(
    "This chat changed while a message was being saved, and nothing was saved. Try again.",
    "vibe64_conversation_storage_changed"
  );
}

/**
 * Publishes the record whole, as one snapshot line, over whatever the file held (a link there is replaced).
 * @param {string} filePath
 * @param {object} record
 * @param {string} [root] the session's folder, which holds the chat (the chat's own folder when not given)
 */
async function publishSnapshot(filePath, record, root = path.dirname(filePath)) {
  const line = snapshotLine(validateTranscriptRecord(record));
  const bytes = Buffer.byteLength(line);
  // The root is the editor's (the session's folder) or the chat's own folder, made here when the chat is new; every
  // folder below it is made or opened as itself.
  await mkdir(root, { recursive: true });
  const stats = await writeSessionFile(root, filePath, line);
  return remember(filePath, {
    identity: fileIdentity(stats),
    record,
    version: TRANSCRIPT_LOG_VERSION,
    validBytes: bytes,
    snapshotBytes: bytes,
    changeBytes: 0,
    // The characters before the last END_CHECK_BYTES are one at least each; a pair the slice splits is left out.
    endBytes: endBytesOf(null, Buffer.from(line.slice(-(END_CHECK_BYTES + 1))))
  });
}

/**
 * Saves the next record over the saved one: a new chat's first record, a
 * change no line can say, the first change to a version 3 file and the change
 * that would take the lines after the snapshot past their share are the chat
 * whole, published in one step; every
 * other one appends its change line at the end of the readable bytes and syncs
 * it. A failed append is cut off again, so the file keeps only whole records.
 * Callers hold the session's mutation lease.
 * @param {string} filePath
 * @param {{ identity: string, record: object, version: number, validBytes: number, snapshotBytes: number, changeBytes: number, endBytes?: Buffer } | null} saved
 *   what readTranscriptLog returned; null for no file
 * @param {object} next
 * @param {string} [root] the session's folder, which holds the chat (the chat's own folder when not given)
 */
async function writeTranscriptLog(filePath, saved, next, root = path.dirname(filePath)) {
  if (!saved) return publishSnapshot(filePath, next, root);
  const line = changeLine(saved.record, next);
  if (line === null) return remember(filePath, { ...saved, record: next });
  const bytes = line === undefined ? null : Buffer.from(line, "utf8");
  const whole = !bytes || saved.version !== TRANSCRIPT_LOG_VERSION ||
    saved.changeBytes + bytes.length > Math.max(CHECKPOINT_FLOOR_BYTES, saved.snapshotBytes / CHECKPOINT_SHARE);
  const handle = await openSessionFile(root, filePath, constants.O_RDWR);
  try {
    const current = await handle.stat({ bigint: true });
    if (fileIdentity(current) !== saved.identity) throw changedTranscript();
    if (whole) return await publishSnapshot(filePath, next, root);
    if (Number(current.size) > saved.validBytes) {
      // An append a crash left unfinished: it goes before this one is written.
      await handle.truncate(saved.validBytes);
      await handle.datasync();
    }
    try {
      for (let written = 0; written < bytes.length;) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, saved.validBytes + written);
        if (!bytesWritten) throw new Error("The chat file accepted no more bytes.");
        written += bytesWritten;
      }
      await handle.datasync();
    } catch (error) {
      await handle.truncate(saved.validBytes).catch(() => {});
      throw error;
    }
    const stats = await handle.stat({ bigint: true });
    return remember(filePath, {
      identity: fileIdentity(stats),
      record: next,
      version: TRANSCRIPT_LOG_VERSION,
      validBytes: saved.validBytes + bytes.length,
      snapshotBytes: saved.snapshotBytes,
      changeBytes: saved.changeBytes + bytes.length,
      endBytes: saved.endBytes ? endBytesOf(saved.endBytes, bytes) : undefined
    });
  } finally {
    await handle.close();
  }
}

/** A current file's whole contents for a record (its current turns and history header), as a whole save writes it. */
function transcriptLogContents(record) {
  return snapshotLine(validateTranscriptRecord(record));
}

/** Release 12's current file for a record whose history header has no revision (version 3), which 20261129's upgrade writes. */
function previousTranscriptLogContents(record) {
  return snapshotLine(validateTranscriptRecord(record), PREVIOUS_TRANSCRIPT_LOG_VERSION);
}

/** The whole-chat transcript.jsonl for a whole chat record (version 2), which 20261124's upgrade writes. */
function wholeTranscriptLogContents(record) {
  if (record.history) throw unsupportedTranscript();
  return snapshotLine(validateTranscriptRecord(record), WHOLE_TRANSCRIPT_LOG_VERSION);
}

/**
 * The previous release's transcript.json record (version 1), for the offline
 * state upgrades that run before this format exists.
 */
function parseLegacyTranscript(source) {
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    throw damagedTranscript();
  }
  const turnIds = Array.isArray(value?.turns) ? new Set(value.turns.map((entry) => entry?.[0])) : new Set();
  if (value?.version !== 1 || !isPlainObject(value.metadata) || !Array.isArray(value.rewound) || !Array.isArray(value.turns) ||
      value.turns.some((entry) => !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
        !CONVERSATION_TURN_ID_PATTERN.test(entry[0]) || !isPlainObject(entry[1]) || !Array.isArray(entry[1].messages) ||
        (entry[1].metadata !== undefined && !isPlainObject(entry[1].metadata)) ||
        entry[1].messages.some((message) => !isPlainObject(message) || !CONVERSATION_MESSAGE_ROLES.includes(message.role) ||
          typeof message.text !== "string" || typeof message.at !== "string" || !Number.isFinite(Date.parse(message.at)) ||
          (message.messageId !== undefined && typeof message.messageId !== "string"))) ||
      turnIds.size !== value.turns.length ||
      value.rewound.some((id) => !turnIds.has(id)) ||
      (value.summary !== undefined && (!isPlainObject(value.summary) || typeof value.summary.text !== "string" ||
        typeof value.summary.throughTurnId !== "string"))) {
    throw unsupportedTranscript();
  }
  return {
    metadata: value.metadata,
    rewound: value.rewound,
    turns: new Map(value.turns),
    ...(value.summary ? { summary: value.summary } : {})
  };
}

/** A record as the previous release's transcript.json document (version 1). */
function legacyTranscriptJson(record) {
  return {
    version: 1,
    metadata: record.metadata,
    rewound: record.rewound,
    turns: [...record.turns],
    ...(record.summary ? { summary: record.summary } : {})
  };
}

export {
  LEGACY_TRANSCRIPT_FILE,
  MOVED_TRANSCRIPT_NOTE,
  PREVIOUS_TRANSCRIPT_LOG_VERSION,
  TRANSCRIPT_LOG_FILE,
  TRANSCRIPT_LOG_VERSION,
  changedTranscript,
  conversationUpgradeRequired,
  damagedTranscript,
  emptyTranscriptRecord,
  historyHasTurn,
  historyLastTurnNumber,
  legacyTranscriptJson,
  parseLegacyTranscript,
  parseTranscriptLog,
  parseWholeTranscriptLog,
  previousTranscriptLogContents,
  publishSnapshot,
  readTranscriptLog,
  transcriptChangeLine,
  transcriptLogContents,
  unsupportedTranscript,
  validTurn,
  validateTranscriptRecord,
  wholeTranscriptLogContents,
  writeTranscriptLog
};
