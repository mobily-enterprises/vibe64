import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createConversationStorage } from "@jskit-ai/assistant-core/server/conversation";
import { CONVERSATION_LOG_PAGE_ROLES } from "@jskit-ai/assistant-core/shared/conversation";
import { syncDirectory, writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isMissingPathError, isPlainObject } from "@local/vibe64-core/server/core";
import { fileIdentity } from "./sessionFiles.js";
import {
  PREVIOUS_TRANSCRIPT_LOG_VERSION,
  TRANSCRIPT_LOG_FILE,
  TRANSCRIPT_LOG_VERSION,
  changedTranscript,
  damagedTranscript,
  parseTranscriptLog,
  previousTranscriptLogContents,
  publishSnapshot,
  transcriptLogContents,
  unsupportedTranscript,
  validTurn,
  validateTranscriptRecord,
  writeTranscriptLog
} from "./sessionTranscriptLog.js";

/**
 * A chat's history: the turns older than its current file's (sessionTranscriptLog.js), in `conversation-log/history/`,
 * so that what a page, a turn count, a message, a receipt or a status reads and writes does not grow with the chat.
 *
 * - The current file keeps the newest turns: at least KEPT_TURNS (about 54 messages at the 3.35 a turn of a chat used
 *   every day, more than a page of 20 shows) and at most CURRENT_TURN_LIMIT. The write that would take it past the
 *   limit moves its oldest SEGMENT_TURNS turns, as one segment, to history.
 * - `segment-<position>-<generation>.json` holds history turns 48 × position to 48 × position + 47, in order, as
 *   `{"version":3,"turns":[[turnId,turn],...]}`, each turn with the revision stamps JSKIT's storage keeps on it.
 *   Ordinary writes never change one; a rare change to a history turn (a late receipt, a reply a background task adds
 *   to an old turn, the interrupted mark at open) saves its segment again under the next generation.
 * - `index-<generation>.json` is `{"version":4,"segments":[generation,...],"revisions":[revision,...],"facts":"..."}`:
 *   each segment's generation and revision (the largest revision stamp of its turns, turnRevision), and one character
 *   per history turn saying which roles its messages have and whether it is a completed envelope (turnFact), which is
 *   all a page needs to find its turns without opening a segment: the page facts JSKIT chooses by are read from it
 *   (turnFacts), so the character holds every role and never a rule. The revisions are what a read of the changes
 *   after a revision needs: only the segments above it are opened.
 * - `ids-<bits>-<shard>.jsonl` holds `[messageId, turnId]` lines for every message id in history, in 2^bits shards by
 *   the id's hash. A message's own dedupe needs them: an application notice's id is derived from its problem
 *   (serviceAssistantPreparation.js's noticeOnce shows it once per chat), so the same id can come back at any
 *   distance, and every new message id has to be found absent from the whole chat. The shards double, rebuilt once,
 *   whenever they average more than SHARD_IDS ids, so a lookup reads one shard of about that many whatever the
 *   chat's length. A line is only a pointer: every hit is checked against its turn, so a line a stopped write left,
 *   or two lines for one id, can never make a wrong answer.
 * - The current file's snapshot holds the history's fixed-size header (sessionTranscriptLog.js): how many turns,
 *   their ids as runs, how many shard lines, the shards' bits, the newest generation and the history's revision (the
 *   largest of its segments'), so the chat's revision and a read of the changes after a newer one open no history file.
 *
 * Every turn, current or history, is stamped on the chat's one revision scale: each segment's storage is given the
 * chat's revision, so a write to a history turn takes the same next revision as one to a current turn.
 *
 * Release 12's history (version 3: an index and header without revisions) is read too: its revisions are found by
 * opening each segment once (previousRevisions), and its next write saves it as version 4, with a new index.
 *
 * A change to history writes its new files first, under names no published file uses (the next generation, or new
 * shard lines after a torn tail is cut), then publishes the current file in one step: that rename is the commit, and
 * a stop before it leaves the chat as it was. The files neither the new state nor the one before it uses are then
 * removed, so a reader still on the state before finds its files.
 */

const HISTORY_DIRECTORY = "history";
const KEPT_TURNS = 16;
const SEGMENT_TURNS = 48;
const CURRENT_TURN_LIMIT = KEPT_TURNS + SEGMENT_TURNS;
const SHARD_IDS = 1024;
const SEGMENT_FILE_VERSION = 3;
const INDEX_VERSION = 4;
/** Release 12's index, without revisions; the release after this one refuses it. */
const PREVIOUS_INDEX_VERSION = 3;
const NEWLINE = 0x0a;
const FACT_ROLES = ["system", "user", "assistant", "commentary", "thinking"];
const FACT_ENVELOPE = 1 << FACT_ROLES.length;
const FACT_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const FACTS_PATTERN = /^[A-Za-z0-9_-]*$/u;
const HISTORY_FILE_PATTERN = /^(?:index-\d+\.json|segment-\d{6}-\d+\.json|ids-\d+-\d+\.jsonl)$/u;

const indexName = (generation) => `index-${generation}.json`;
const segmentName = (position, generation) => `segment-${String(position).padStart(6, "0")}-${generation}.json`;
const shardName = (bits, shard) => `ids-${bits}-${shard}.jsonl`;
const turnIdOf = (number) => String(number).padStart(6, "0");

/**
 * The last revision that changed a saved turn: its metadata's stamp, its messages' and the replies it dropped (0 for
 * a turn saved before revisions were kept). JSKIT's storage reads a turn's revision this way (storage.js turnRevision);
 * chatHistorySegments.unit.test.js compares every revision read here with JSKIT's own storage's.
 */
function turnRevision(turn) {
  let revision = turn.metadata?.transcriptRevision ?? 0;
  for (const message of turn.messages) {
    revision = Math.max(revision, message.transcriptRevision?.changed ?? 0);
    for (const removal of message.transcriptRemovals || []) revision = Math.max(revision, removal.removed);
  }
  return revision;
}

/** The largest of some numbers, 0 for none. */
function largest(values) {
  let result = 0;
  for (const value of values) result = Math.max(result, value);
  return result;
}

/** The largest revision of some turns, 0 for none. */
function turnsRevision(turns) {
  let result = 0;
  for (const turn of turns) result = Math.max(result, turnRevision(turn));
  return result;
}

// A version 3 chat's segment revisions, found once for the current file read (its shared record), never kept with the
// segments themselves.
const previousRevisions = new WeakMap();

/** The fact character of a stored turn: the roles its messages have, and whether it is a completed envelope. */
function turnFact(turn) {
  let code = 0;
  for (const message of turn.messages) code |= 1 << FACT_ROLES.indexOf(message.role);
  const runtime = turn.metadata?.runtime;
  if (runtime?.origin === "application" && runtime.completedEnvelope === true) code |= FACT_ENVELOPE;
  return FACT_ALPHABET[code];
}

/**
 * A turn's page facts from its fact character, as JSKIT reads them from the turn readTurn returns
 * (assistant-core's conversationTurnFacts): the page roles it holds, in their order, and whether it holds any message,
 * its commentary and thinking included.
 */
function turnFacts(turnId, fact) {
  const code = FACT_ALPHABET.indexOf(fact);
  const holds = (role) => Boolean(code & (1 << FACT_ROLES.indexOf(role)));
  return {
    turnId,
    roles: CONVERSATION_LOG_PAGE_ROLES.filter(holds),
    hasMessages: FACT_ROLES.some(holds),
    completedEnvelope: Boolean(code & FACT_ENVELOPE)
  };
}

/** The history's turn ids, oldest first. */
function historyTurnIds(history) {
  const ids = [];
  for (const [first, count] of history?.runs || []) {
    for (let number = first; number < first + count; number += 1) ids.push(turnIdOf(number));
  }
  return ids;
}

/** A history turn's position (0 for the oldest), or -1 when history does not hold it. */
function historyPosition(history, turnId) {
  if (!history || typeof turnId !== "string" || !/^\d{6}$/u.test(turnId)) return -1;
  const number = Number(turnId);
  let before = 0;
  for (const [first, count] of history.runs) {
    if (number >= first && number < first + count) return before + number - first;
    before += count;
  }
  return -1;
}

/** The shard of a message id among 2^bits. */
function shardOf(messageId, bits) {
  return bits ? createHash("sha256").update(messageId).digest().readUInt32BE(0) >>> (32 - bits) : 0;
}

/** The fewest shards' bits that keep them at SHARD_IDS ids each on average. */
function shardBits(ids) {
  let bits = 0;
  while (ids > SHARD_IDS * 2 ** bits) bits += 1;
  return bits;
}

const segmentContents = (turns) => `${JSON.stringify({ version: SEGMENT_FILE_VERSION, turns: [...turns] })}\n`;
const indexContents = ({ segments, revisions, facts }) => `${JSON.stringify({ version: INDEX_VERSION, segments, revisions, facts })}\n`;
/** Release 12's index (version 3), which 20261129's upgrade writes. */
const previousIndexContents = ({ segments, facts }) => `${JSON.stringify({ version: PREVIOUS_INDEX_VERSION, segments, facts })}\n`;
const shardLines = (entries) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");

/** A history index of its header's version: version 4's, with a header that has its revision, holds each segment's. */
function validIndex(value, history) {
  const revised = history.revision !== undefined;
  if (!isPlainObject(value) || value.version !== (revised ? INDEX_VERSION : PREVIOUS_INDEX_VERSION) ||
      Object.keys(value).length !== (revised ? 4 : 3) ||
      !Array.isArray(value.segments) || value.segments.length * SEGMENT_TURNS !== history.turns ||
      !value.segments.every((generation) => Number.isSafeInteger(generation) && generation >= 1 && generation <= history.generation) ||
      typeof value.facts !== "string" || value.facts.length !== history.turns || !FACTS_PATTERN.test(value.facts)) {
    return false;
  }
  return !revised || (Array.isArray(value.revisions) && value.revisions.length === value.segments.length &&
    value.revisions.every((revision) => Number.isSafeInteger(revision) && revision >= 0) &&
    largest(value.revisions) === history.revision);
}

/** A segment's turns, checked against the ids its position holds. */
function segmentTurns(value, ids) {
  if (!isPlainObject(value) || value.version !== SEGMENT_FILE_VERSION || Object.keys(value).length !== 2 ||
      !Array.isArray(value.turns) || value.turns.length !== ids.length) {
    throw unsupportedTranscript();
  }
  const turns = new Map();
  value.turns.forEach((entry, offset) => {
    if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== ids[offset] || !validTurn(entry[0], entry[1])) {
      throw unsupportedTranscript();
    }
    turns.set(entry[0], entry[1]);
  });
  return turns;
}

/** The `[messageId, turnId]` lines of one shard's complete lines; a missing shard has none. */
async function readShard(directory, bits, shard) {
  let buffer;
  try {
    buffer = await readFile(path.join(directory, shardName(bits, shard)));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  const end = buffer.lastIndexOf(NEWLINE) + 1;
  if (!end) return [];
  let entries;
  try {
    entries = JSON.parse(`[${buffer.toString("utf8", 0, end - 1).replaceAll("\n", ",")}]`);
  } catch {
    throw damagedTranscript();
  }
  if (entries.some((entry) => !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string")) {
    throw damagedTranscript();
  }
  return entries;
}

/** Appends lines to a shard after cutting off the unfinished line a stopped append left, and syncs them. */
async function appendShard(file, lines) {
  const handle = await open(file, "a+");
  try {
    const { size } = await handle.stat();
    if (size) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== NEWLINE) {
        const buffer = await readFile(file);
        await handle.truncate(buffer.lastIndexOf(NEWLINE) + 1);
      }
    }
    await handle.write(lines);
    await handle.datasync();
  } finally {
    await handle.close();
  }
}

/** Writes a shard of a new generation of shards whole (a name no published state uses) and syncs it. */
async function writeShard(file, lines) {
  const handle = await open(file, "w");
  try {
    await handle.write(lines);
    await handle.datasync();
  } finally {
    await handle.close();
  }
}

/**
 * What a write makes of a chat: the history it moves its oldest current turns to, past CURRENT_TURN_LIMIT, and the
 * history turns it changed (each changed segment saved again). Plain data: `record` is the current file's next
 * record, `segments` the `[position, turns]` to save under `header.generation`, `additions` the shard lines to add.
 * Each saved segment's revision is its turns' largest, and the header's is the largest of them all.
 * @param {object} next the transaction's record: its current turns and the history header it read
 * @param {{ segments: number[], revisions: number[], facts: string } | null} index the history index `next.history`
 *   names, with each segment's revision (found by reading its segments for a version 3 one)
 * @param {Map<number, Map<string, object>>} changes history segments the transaction changed, by position
 * @param {Map<number, Map<string, object>>} originals the same segments as saved
 */
function planHistory(next, index, changes = new Map(), originals = new Map()) {
  const previous = next.history;
  const generation = (previous?.generation ?? 0) + 1;
  const segments = [...(index?.segments ?? [])];
  if (index && (!Array.isArray(index.revisions) || index.revisions.length !== segments.length)) throw unsupportedTranscript();
  const revisions = [...(index?.revisions ?? [])];
  let facts = index?.facts ?? "";
  const runs = previous ? previous.runs.map((run) => [...run]) : [];
  let turns = previous?.turns ?? 0;
  const saved = [];
  const additions = [];
  for (const [position, changed] of changes) {
    for (const [turnId, turn] of changed) {
      if (!validTurn(turnId, turn)) throw unsupportedTranscript();
      const before = new Set(originals.get(position).get(turnId).messages.map((message) => message.messageId));
      for (const message of turn.messages) {
        if (message.messageId && !before.has(message.messageId)) additions.push([message.messageId, turnId]);
      }
    }
    const offset = position * SEGMENT_TURNS;
    facts = `${facts.slice(0, offset)}${[...changed.values()].map(turnFact).join("")}${facts.slice(offset + SEGMENT_TURNS)}`;
    segments[position] = generation;
    revisions[position] = turnsRevision(changed.values());
    saved.push([position, changed]);
  }
  const current = [...next.turns];
  let moved = 0;
  while (current.length - moved > CURRENT_TURN_LIMIT) {
    const segment = current.slice(moved, moved + SEGMENT_TURNS);
    moved += SEGMENT_TURNS;
    for (const [turnId, turn] of segment) {
      const number = Number(turnId);
      const last = runs.at(-1);
      if (last && number <= last[0] + last[1] - 1) throw unsupportedTranscript();
      if (last && last[0] + last[1] === number) last[1] += 1;
      else runs.push([number, 1]);
      for (const message of turn.messages) if (message.messageId) additions.push([message.messageId, turnId]);
    }
    facts += segment.map(([, turn]) => turnFact(turn)).join("");
    saved.push([segments.length, new Map(segment)]);
    segments.push(generation);
    revisions.push(turnsRevision(segment.map(([, turn]) => turn)));
    turns += SEGMENT_TURNS;
  }
  const ids = (previous?.ids ?? 0) + additions.length;
  const header = { turns, runs, ids, bits: shardBits(ids), generation, revision: largest(revisions) };
  // JSKIT's message index of the turns before is left out: the next transaction makes one of the turns this keeps.
  const { index: _index, ...rest } = next;
  const record = { ...rest, turns: new Map(current.slice(moved)), history: header };
  validateTranscriptRecord(record);
  return { record, header, index: { segments, revisions, facts }, segments: saved, additions };
}

/**
 * Every file of a chat saved whole, history first and the current file last, as `[path in conversation-log/,
 * contents]`, made one file at a time: version 4's, as a chat that grew to the record holds it, or release 12's
 * (version 3, without revisions), what 20261129-chat-history-segments publishes for a chat it converts.
 * @param {{ turns: Map<string, object>, metadata: object, rewound: string[], summary?: object }} record the whole chat
 * @param {number} [version]
 */
function* conversationFiles(record, version = TRANSCRIPT_LOG_VERSION) {
  const previous = version === PREVIOUS_TRANSCRIPT_LOG_VERSION;
  if (!previous && version !== TRANSCRIPT_LOG_VERSION) throw unsupportedTranscript();
  const contents = previous ? previousTranscriptLogContents : transcriptLogContents;
  const { history: _none, ...whole } = record;
  if (whole.turns.size <= CURRENT_TURN_LIMIT) {
    yield [TRANSCRIPT_LOG_FILE, contents(whole)];
    return;
  }
  const plan = planHistory(whole, null);
  for (const [position, turns] of plan.segments) yield [`${HISTORY_DIRECTORY}/${segmentName(position, plan.header.generation)}`, segmentContents(turns)];
  const shards = new Map();
  for (const entry of plan.additions) {
    const shard = shardOf(entry[0], plan.header.bits);
    if (!shards.has(shard)) shards.set(shard, []);
    shards.get(shard).push(entry);
  }
  for (const [shard, entries] of [...shards].sort(([left], [right]) => left - right)) {
    yield [`${HISTORY_DIRECTORY}/${shardName(plan.header.bits, shard)}`, shardLines(entries)];
  }
  yield [`${HISTORY_DIRECTORY}/${indexName(plan.header.generation)}`, (previous ? previousIndexContents : indexContents)(plan.index)];
  const { revision: _revision, ...previousHeader } = plan.header;
  yield [TRANSCRIPT_LOG_FILE, contents(previous ? { ...plan.record, history: previousHeader } : plan.record)];
}

/**
 * Reads back each file conversationFiles made for a record as this release reads it, and compares it with the record:
 * the offline upgrade's proof, file by file, that a conversion lost nothing. file() throws at the first difference;
 * finish(), once the current file is read, checks what needs its header (the index's facts, and that every history
 * message id is in its shard, with no other line).
 * @param {{ turns: Map<string, object>, metadata: object, rewound: string[], summary?: object }} record the whole chat
 */
function checkConversationFiles(record) {
  const ids = [...record.turns.keys()];
  const segments = new Set();
  const shards = [];
  let header;
  let index = null;
  const same = (turnId, turn) => isDeepStrictEqual(turn, record.turns.get(turnId));
  function file(relative, contents) {
    const name = path.basename(relative);
    const text = String(contents);
    if (relative === TRANSCRIPT_LOG_FILE) {
      const current = parseTranscriptLog(Buffer.from(text, "utf8")).record;
      header = current.history;
      const moved = header?.turns ?? 0;
      if (!isDeepStrictEqual([current.metadata, current.rewound, current.summary], [record.metadata, record.rewound, record.summary]) ||
          !isDeepStrictEqual(historyTurnIds(header), ids.slice(0, moved)) ||
          !isDeepStrictEqual([...current.turns.keys()], ids.slice(moved)) ||
          [...current.turns].some(([turnId, turn]) => !same(turnId, turn))) {
        throw new Error("its current file differs from the chat");
      }
      return;
    }
    const segment = /^segment-(\d{6})-\d+\.json$/u.exec(name);
    const shard = /^ids-(\d+)-(\d+)\.jsonl$/u.exec(name);
    if (segment) {
      const position = Number(segment[1]);
      const turns = segmentTurns(JSON.parse(text), ids.slice(position * SEGMENT_TURNS, (position + 1) * SEGMENT_TURNS));
      if ([...turns].some(([turnId, turn]) => !same(turnId, turn))) throw new Error(`${name} differs from the chat`);
      segments.add(position);
    } else if (shard) {
      shards.push([Number(shard[1]), Number(shard[2]), text.split("\n").filter(Boolean).map((line) => JSON.parse(line))]);
    } else if (/^index-\d+\.json$/u.test(name)) {
      index = JSON.parse(text);
    } else {
      throw new Error(`${relative} is no file of a chat`);
    }
  }
  function finish() {
    if (!header) {
      if (segments.size || shards.length || index) throw new Error("history files for a chat without history");
      return;
    }
    const facts = ids.slice(0, header.turns).map((turnId) => turnFact(record.turns.get(turnId))).join("");
    const revisions = Array.from({ length: header.turns / SEGMENT_TURNS }, (_segment, position) => (
      turnsRevision(ids.slice(position * SEGMENT_TURNS, (position + 1) * SEGMENT_TURNS).map((turnId) => record.turns.get(turnId)))));
    if (!validIndex(index, header) || index.facts !== facts || index.segments.some((generation) => generation !== header.generation) ||
        (header.revision !== undefined && !isDeepStrictEqual(index.revisions, revisions)) ||
        segments.size !== header.turns / SEGMENT_TURNS) {
      throw new Error("its history index differs from the chat");
    }
    const lines = new Set();
    let count = 0;
    for (const [bits, shard, entries] of shards) {
      for (const [messageId, turnId] of entries) {
        if (bits !== header.bits || shardOf(messageId, bits) !== shard) throw new Error(`message id ${messageId} is in the wrong shard`);
        lines.add(`${messageId}\n${turnId}`);
        count += 1;
      }
    }
    let expected = 0;
    for (const turnId of ids.slice(0, header.turns)) {
      for (const message of record.turns.get(turnId).messages) {
        if (!message.messageId) continue;
        expected += 1;
        if (!lines.has(`${message.messageId}\n${turnId}`)) throw new Error(`message id ${message.messageId} is in no shard`);
      }
    }
    if (count !== expected || header.ids !== expected) throw new Error("the id shards hold lines the chat has no message for");
  }
  return Object.freeze({
    file,
    finish
  });
}

/** The names a history state uses: its index, segments and shards. */
function historyNames(header, index) {
  if (!header) return [];
  return [
    indexName(header.generation),
    ...index.segments.map((generation, position) => segmentName(position, generation)),
    ...Array.from({ length: 2 ** header.bits }, (_shard, shard) => shardName(header.bits, shard))
  ];
}

/**
 * One transaction's view of a chat's history: its turns read through JSKIT's own transaction over the segment that
 * holds them, so readTurn's shape and every write's rule stay JSKIT's, and the segments it changes, kept until the
 * transaction commits. Segments are read once per transaction, never kept after it. Each segment's storage is given
 * the chat's revision (chatRevision), so its writes take the chat's next revision, as the current turns' do.
 * @param {string} logRoot the chat's conversation-log folder
 * @param {object} record the current file's record the transaction read
 * @param {string} identity the current file's identity when it was read ("" for none)
 */
function createChatHistory(logRoot, record, identity = "") {
  const history = record.history;
  const directory = path.join(logRoot, HISTORY_DIRECTORY);
  const loaded = new Map();
  const changes = new Map();
  const storages = new Map();
  let index = null;
  let turnIds = null;
  let savedChatRevision = null;

  // A file the published header names is missing: the chat changed since this transaction read it, or is damaged.
  async function historyFile(name) {
    try {
      return await readFile(path.join(directory, name), "utf8");
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const now = await open(path.join(logRoot, TRANSCRIPT_LOG_FILE), "r").then(async (handle) => {
        try {
          return fileIdentity(await handle.stat({ bigint: true }));
        } finally {
          await handle.close();
        }
      }, () => "");
      throw now !== identity ? changedTranscript() : unsupportedTranscript();
    }
  }

  function parsed(text) {
    try {
      return JSON.parse(text);
    } catch {
      throw damagedTranscript();
    }
  }

  function readIndex() {
    index ||= historyFile(indexName(history.generation)).then((text) => {
      const value = parsed(text);
      if (!validIndex(value, history)) throw unsupportedTranscript();
      return value;
    });
    return index;
  }

  function ids() {
    turnIds ||= historyTurnIds(history);
    return turnIds;
  }

  async function readSegment(position, value) {
    const held = ids().slice(position * SEGMENT_TURNS, (position + 1) * SEGMENT_TURNS);
    return segmentTurns(parsed(await historyFile(segmentName(position, value.segments[position]))), held);
  }

  function savedSegment(position) {
    if (!loaded.has(position)) loaded.set(position, readIndex().then((value) => readSegment(position, value)));
    return loaded.get(position);
  }

  /**
   * Each saved segment's revision: version 4's index holds them. A version 3 chat's are found by reading each of its
   * segments once, one at a time, and kept for as long as the process keeps the current file it read.
   */
  function savedRevisions() {
    if (!history) return Promise.resolve([]);
    if (history.revision !== undefined) return readIndex().then((value) => value.revisions);
    let found = previousRevisions.get(record);
    if (!found) {
      found = readIndex().then(async (value) => {
        const revisions = [];
        for (let position = 0; position < value.segments.length; position += 1) {
          revisions.push(turnsRevision((await readSegment(position, value)).values()));
        }
        return revisions;
      });
      previousRevisions.set(record, found);
      found.catch(() => {
        if (previousRevisions.get(record) === found) previousRevisions.delete(record);
      });
    }
    return found;
  }

  /** The saved history's revision: version 4's header holds it. */
  async function savedRevision() {
    if (!history) return 0;
    return history.revision ?? largest(await savedRevisions());
  }

  /**
   * The chat's revision as the transaction read it: the larger of its history's and its current turns' largest stamp,
   * which JSKIT's storage takes as the record's revision, and every segment's storage is given.
   */
  function chatRevision() {
    savedChatRevision ||= savedRevision().then((revision) => Math.max(revision, turnsRevision(record.turns.values())));
    return savedChatRevision;
  }

  /** Each history segment's revision now: as saved, with the segments this transaction changed. */
  async function revisions() {
    const each = [...await savedRevisions()];
    for (const [position, turns] of changes) each[position] = turnsRevision(turns.values());
    return each;
  }

  /** The largest revision stamp of history's turns, with this transaction's changes (0 without history). */
  async function revision() {
    let result = await savedRevision();
    for (const turns of changes.values()) result = Math.max(result, turnsRevision(turns.values()));
    return result;
  }

  /** The saved index, with each segment's saved revision, which a version 3 one lacks. */
  async function savedIndex() {
    return { ...await readIndex(), revisions: await savedRevisions() };
  }

  async function segment(position) {
    return changes.get(position) || savedSegment(position);
  }

  function segmentStorage(position) {
    if (!storages.has(position)) {
      storages.set(position, createConversationStorage({
        async readRecord() {
          return { turns: await segment(position), metadata: {}, revision: await chatRevision() };
        },
        async writeRecord(_scope, next) {
          if (next.turns !== await segment(position)) changes.set(position, next.turns);
        }
      }));
    }
    return storages.get(position);
  }

  const positionOf = (turnId) => historyPosition(history, turnId);
  const holds = (turnId) => positionOf(turnId) >= 0;
  const segmentOf = (turnId) => Math.floor(positionOf(turnId) / SEGMENT_TURNS);

  /** A history turn in JSKIT's shape, or null. */
  async function readTurn(turnId) {
    if (!holds(turnId)) return null;
    return segmentStorage(segmentOf(turnId)).read("segment", (transaction) => transaction.readTurn(turnId));
  }

  /**
   * Runs one of JSKIT's turn writes (updateTurnMetadata, appendMessage, replaceAssistant) on a history turn; the
   * changed segment is saved when the transaction commits. writeSummary only checks its turn here: the summary is the
   * chat's, which the transaction keeps.
   */
  async function write(turnId, operation) {
    return segmentStorage(segmentOf(turnId)).write("segment", operation);
  }

  const contains = (turn, messageId) => turn.messages.some((message) => message.messageId === messageId);

  /** The history turn holding a message id, or "": the shard's lines for it, each checked against its turn. */
  async function findMessageTurnId(messageId) {
    if (!history || !messageId) return "";
    for (const turns of changes.values()) {
      for (const [turnId, turn] of turns) if (contains(turn, messageId)) return turnId;
    }
    for (const [id, turnId] of await readShard(directory, history.bits, shardOf(messageId, history.bits))) {
      if (id !== messageId || !holds(turnId)) continue;
      if (contains((await segment(segmentOf(turnId))).get(turnId), messageId)) return turnId;
    }
    return "";
  }

  /** Each history turn's facts, oldest first, from the index (and the turns this transaction changed). */
  async function facts() {
    if (!history) return [];
    let characters = (await readIndex()).facts;
    for (const [position, turns] of changes) {
      const offset = position * SEGMENT_TURNS;
      characters = `${characters.slice(0, offset)}${[...turns.values()].map(turnFact).join("")}${characters.slice(offset + SEGMENT_TURNS)}`;
    }
    return ids().map((turnId, position) => turnFacts(turnId, characters[position]));
  }

  /** The history turns after one of them ("" for all of them), oldest first, in JSKIT's shape. */
  async function readTurnsAfter(turnId) {
    const start = turnId ? positionOf(turnId) + 1 : 0;
    return Promise.all(ids().slice(start).map(readTurn));
  }

  /**
   * History's turns a write changed after `after`, oldest first, with their revision stamps, as JSKIT's
   * readChangesAfter gives them: only the segments whose revision is above it are opened, and none when the history's
   * own revision is not (its header holds it).
   */
  async function readChangesAfter(after) {
    if (!history || after >= await revision()) return [];
    const each = await revisions();
    const turns = [];
    for (let position = 0; position < each.length; position += 1) {
      if (each[position] <= after) continue;
      turns.push(...(await segmentStorage(position).read("segment", (transaction) => transaction.readChangesAfter(after))).turns);
    }
    return turns;
  }

  /** The first user message of the chat's history, read from the oldest segment on, or null. */
  async function firstUserMessage() {
    for (let position = 0; position * SEGMENT_TURNS < (history?.turns ?? 0); position += 1) {
      for (const turn of (await segment(position)).values()) {
        const user = turn.messages.find((message) => message.role === "user");
        if (user) return user;
      }
    }
    return null;
  }

  function changed() {
    return changes.size > 0;
  }

  /** The segments this transaction changed, by position. */
  function changedSegments() {
    return changes;
  }

  return Object.freeze({
    changed,
    changes: changedSegments,
    chatRevision,
    facts,
    findMessageTurnId,
    firstUserMessage,
    holds,
    ids,
    readChangesAfter,
    readTurn,
    readTurnsAfter,
    revision,
    savedIndex,
    savedSegment,
    write
  });
}

/**
 * A read starts from one current file and opens the history files it names only when it needs them. A writer removes
 * the files that neither its new state nor the one before name, so a read that started two history changes ago can
 * find one gone, refused as changed (createChatHistory's historyFile). It starts once more from the newest current
 * file, whose files are there; a second such refusal reaches the caller, as before.
 * @template T
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
async function readOnceMoreIfHistoryMoved(read) {
  try {
    return await read();
  } catch (error) {
    if (error?.code !== changedTranscript().code) throw error;
    return read();
  }
}

/**
 * Saves a transaction's record: an append or a whole current file as sessionTranscriptLog.js saves it, unless the
 * record outgrows the current file, the transaction changed history or the history is version 3's (whose first write
 * saves a version 4 index and header, with the revisions found by reading its segments), when history's new files are
 * written first and the current file is published over them (see the top of this file). Callers hold the session's
 * mutation lease.
 * @param {string} logRoot
 * @param {object | null} saved what readTranscriptLog returned; null for no file
 * @param {object} next the record to save
 * @param {ReturnType<typeof createChatHistory> | null} view the transaction's history
 */
async function writeConversationRecord(logRoot, saved, next, view = null) {
  const file = path.join(logRoot, TRANSCRIPT_LOG_FILE);
  const record = next;
  const unrevised = record.history !== undefined && record.history.revision === undefined;
  if (!view?.changes().size && !unrevised && record.turns.size <= CURRENT_TURN_LIMIT) return writeTranscriptLog(file, saved, record);
  if (saved) {
    const handle = await open(file, "r");
    try {
      if (fileIdentity(await handle.stat({ bigint: true })) !== saved.identity) throw changedTranscript();
    } finally {
      await handle.close();
    }
  }
  const index = record.history ? await view.savedIndex() : null;
  const originals = new Map();
  for (const position of view?.changes().keys() || []) originals.set(position, await view.savedSegment(position));
  const plan = planHistory(validateTranscriptRecord(record), index, view?.changes(), originals);
  const directory = path.join(logRoot, HISTORY_DIRECTORY);
  await mkdir(directory, { recursive: true });
  for (const [position, turns] of plan.segments) {
    await writeFileAtomic(path.join(directory, segmentName(position, plan.header.generation)), segmentContents(turns));
  }
  const previous = record.history;
  const shards = new Map();
  const add = (entry) => {
    const shard = shardOf(entry[0], plan.header.bits);
    if (!shards.has(shard)) shards.set(shard, []);
    shards.get(shard).push(entry);
  };
  if (previous && previous.bits !== plan.header.bits) {
    // The shards double: every line moves to a shard of the new bits, written whole under names nothing uses yet.
    for (let shard = 0; shard < 2 ** previous.bits; shard += 1) (await readShard(directory, previous.bits, shard)).forEach(add);
    plan.additions.forEach(add);
    await Promise.all([...shards].map(([shard, entries]) => (
      writeShard(path.join(directory, shardName(plan.header.bits, shard)), shardLines(entries)))));
  } else {
    plan.additions.forEach(add);
    await Promise.all([...shards].map(([shard, entries]) => (
      appendShard(path.join(directory, shardName(plan.header.bits, shard)), shardLines(entries)))));
  }
  await syncDirectory(directory);
  await writeFileAtomic(path.join(directory, indexName(plan.header.generation)), indexContents(plan.index));
  const published = await publishSnapshot(file, plan.record);
  // What neither this state nor the one before it names goes: a reader still on the one before finds its files.
  const keep = new Set([...historyNames(plan.header, plan.index), ...historyNames(previous, index)]);
  const names = await readdir(directory);
  await Promise.all(names.filter((name) => HISTORY_FILE_PATTERN.test(name) && !keep.has(name))
    .map((name) => rm(path.join(directory, name), { force: true })));
  return published;
}

export {
  CURRENT_TURN_LIMIT,
  HISTORY_DIRECTORY,
  KEPT_TURNS,
  SEGMENT_TURNS,
  SHARD_IDS,
  checkConversationFiles,
  conversationFiles,
  createChatHistory,
  historyTurnIds,
  indexContents,
  indexName,
  readOnceMoreIfHistoryMoved,
  segmentName,
  segmentTurns,
  turnFact,
  turnFacts,
  turnsRevision,
  validIndex,
  writeConversationRecord
};
