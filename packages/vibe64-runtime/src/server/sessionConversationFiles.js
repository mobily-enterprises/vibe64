// A whole chat's files, made from its record one file at a time, and their check against it: what the offline
// upgrades publish for a chat they convert (20261129-chat-history-segments), and how tests seed a long chat. The
// format is sessionTranscriptLog.js's and sessionTranscriptHistory.js's.

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CURRENT_TURN_LIMIT,
  HISTORY_DIRECTORY,
  SEGMENT_TURNS,
  historyTurnIds,
  indexContents,
  indexName,
  planHistory,
  previousIndexContents,
  segmentContents,
  segmentName,
  segmentTurns,
  shardLines,
  shardName,
  shardOf,
  turnFact,
  turnsRevision,
  validIndex
} from "./sessionTranscriptHistory.js";
import {
  PREVIOUS_TRANSCRIPT_LOG_VERSION,
  TRANSCRIPT_LOG_FILE,
  TRANSCRIPT_LOG_VERSION,
  parseTranscriptLog,
  previousTranscriptLogContents,
  transcriptLogContents,
  unsupportedTranscript
} from "./sessionTranscriptLog.js";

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
  // The generation each history file's name gives, by segment position, and the index's: the reader opens a file only
  // under the generation the current file's header and the index name (sessionTranscriptHistory.js's segmentName and
  // indexName), so a file named under any other is one it never finds.
  const segments = new Map();
  const shards = [];
  let header;
  let index = null;
  let indexGeneration = 0;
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
    const segment = /^segment-(\d{6})-(\d+)\.json$/u.exec(name);
    const shard = /^ids-(\d+)-(\d+)\.jsonl$/u.exec(name);
    const indexFile = /^index-(\d+)\.json$/u.exec(name);
    if (segment) {
      const position = Number(segment[1]);
      const turns = segmentTurns(JSON.parse(text), ids.slice(position * SEGMENT_TURNS, (position + 1) * SEGMENT_TURNS));
      if ([...turns].some(([turnId, turn]) => !same(turnId, turn))) throw new Error(`${name} differs from the chat`);
      if (segments.has(position)) throw new Error(`${name} repeats a segment of the chat`);
      segments.set(position, Number(segment[2]));
    } else if (shard) {
      shards.push([Number(shard[1]), Number(shard[2]), text.split("\n").filter(Boolean).map((line) => JSON.parse(line))]);
    } else if (indexFile) {
      index = JSON.parse(text);
      indexGeneration = Number(indexFile[1]);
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
    if (indexGeneration !== header.generation || [...segments.values()].some((generation) => generation !== header.generation)) {
      throw new Error("a history file is named under another generation than the chat's");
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

export { checkConversationFiles, conversationFiles };
