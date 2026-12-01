// 20261130-chat-history-revisions' preparation: each chat's release 12 current file (version 3) becomes this release's
// (version 4), whose history header holds the history's revision, with a history index (version 4) that holds each
// segment's, found by reading each segment once (sessionTranscriptHistory.js). Staged through the stopped session store
// for Core's publisher.

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { stagedUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { conversationFiles, checkConversationFiles } from "./sessionConversationFiles.js";
import { movedNote } from "./sessionHistorySegmentsUpgrade.js";
import { transcriptLogFromLegacy } from "./sessionTranscriptLogUpgrade.js";
import { CONVERSATION_TURN_ID_PATTERN } from "./sessionRecordRules.js";
import {
  HISTORY_DIRECTORY,
  historyTurnIds,
  indexContents,
  indexName,
  segmentName,
  segmentTurns,
  turnsRevision,
  validIndex,
  SEGMENT_TURNS
} from "./sessionTranscriptHistory.js";
import {
  LEGACY_TRANSCRIPT_FILE,
  PREVIOUS_TRANSCRIPT_LOG_VERSION,
  TRANSCRIPT_LOG_FILE,
  TRANSCRIPT_LOG_VERSION,
  parseTranscriptLog,
  parseWholeTranscriptLog,
  transcriptLogContents
} from "./sessionTranscriptLog.js";

/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./sessionTemporaryConversationRemoval.js").PrepareSessionStateUpgrade} PrepareSessionStateUpgrade */

// Where a current file says its version: its writer puts the version first.
const VERSION_START = /^\{"version":(\d+),/u;
const HISTORY_GENERATION = /^(?:index|segment-\d{6})-(\d+)\.json$/u;

/**
 * One version 3 chat's conversion to version 4, its new files read back and compared with what it held before they are
 * staged (stagedUpgradeFile). checkedPath, inventory and readRegularText read its current file and its history: the
 * chat's own files, or, in a check before the chat upgrades that convert it first, the files they will make
 * (earlierChatFiles).
 * @returns {Promise<object[]>} its staged files, the index before the current file
 */
async function convertChat({ temporaryRoot, stage, logRoot, checkedPath, inventory, readRegularText }) {
  const logPath = path.join(logRoot, TRANSCRIPT_LOG_FILE);
  let original = await readRegularText(logPath);
  const fail = (reason) => new Error(`Chat transcript ${logPath} cannot be converted: ${reason} Inspect it, or restore it from a backup, before upgrading.`);
  const originalDigest = sha256Hex(original);
  let parsed;
  try {
    parsed = parseTranscriptLog(Buffer.from(original, "utf8"));
  } catch (error) {
    throw fail(error.message);
  }
  if (parsed.version !== PREVIOUS_TRANSCRIPT_LOG_VERSION) throw fail(`its version is ${parsed.version}, not ${PREVIOUS_TRANSCRIPT_LOG_VERSION}.`);
  // The chat's text is let go once parsed: a chat is held as its current record and one segment at a time.
  original = null;
  const { record } = parsed;
  const verify = (step) => {
    try {
      step();
    } catch (error) {
      throw new Error(`Chat transcript ${logPath} did not convert exactly (${error.message}), and nothing was changed. Inspect it before upgrading.`);
    }
  };
  const staged = [];
  let history;
  if (record.history) {
    const historyRoot = path.join(logRoot, HISTORY_DIRECTORY);
    const readJson = async (name) => {
      const filePath = path.join(historyRoot, name);
      if (!await checkedPath(filePath)) throw fail(`its history file ${name} is missing.`);
      try {
        return JSON.parse(await readRegularText(filePath));
      } catch {
        throw fail(`its history file ${name} is not JSON.`);
      }
    };
    const index = await readJson(indexName(record.history.generation));
    if (!validIndex(index, record.history)) throw fail("its history index is not release 12's.");
    const ids = historyTurnIds(record.history);
    const revisions = [];
    for (let position = 0; position < index.segments.length; position += 1) {
      const value = await readJson(segmentName(position, index.segments[position]));
      let turns;
      try {
        turns = segmentTurns(value, ids.slice(position * SEGMENT_TURNS, (position + 1) * SEGMENT_TURNS));
      } catch {
        throw fail(`its history segment ${position} does not hold the turns its header names.`);
      }
      revisions.push(turnsRevision(turns.values()));
    }
    // A generation none of its history's files has: the current one, and any a stopped write or a stopped
    // apply left.
    const generations = (await inventory(historyRoot)).map((entry) => Number(HISTORY_GENERATION.exec(entry.name)?.[1] ?? 0));
    const generation = Math.max(record.history.generation, ...generations) + 1;
    history = { ...record.history, generation, revision: Math.max(0, ...revisions) };
    const nextIndex = { segments: index.segments, revisions, facts: index.facts };
    const contents = indexContents(nextIndex);
    verify(() => {
      const reread = JSON.parse(contents);
      if (!validIndex(reread, history) || !isDeepStrictEqual(reread.segments, index.segments) ||
          reread.facts !== index.facts || !isDeepStrictEqual(reread.revisions, revisions)) {
        throw new Error("its history index differs from the chat's");
      }
    });
    const filePath = path.join(historyRoot, indexName(generation));
    staged.push(await stagedUpgradeFile({ temporaryRoot, stage, filePath, original: null, contents }));
  }
  const { history: _previous, ...rest } = record;
  const next = history ? { ...rest, history } : rest;
  const contents = transcriptLogContents(next);
  verify(() => {
    const reread = parseTranscriptLog(Buffer.from(contents, "utf8"));
    if (reread.version !== TRANSCRIPT_LOG_VERSION || !isDeepStrictEqual(reread.record, next)) throw new Error("its current file differs from the chat");
  });
  staged.push(await stagedUpgradeFile({ temporaryRoot, stage, filePath: logPath, originalDigest, contents }));
  return staged;
}

/**
 * In a check before 20261129-chat-history-segments' apply (and 20261124-chat-transcript-log's, for a chat still in its
 * transcript.json), the version 3 files of a chat in their layout, as they will convert it and compare each file: held
 * together, one chat at a time, and read through the same calls as a chat's own files, so convertChat runs on them as
 * this apply will. What they refuse throws here too.
 * @param {string} logRoot
 * @param {string} text the chat's transcript.json, or its whole-chat transcript.jsonl
 * @param {boolean} legacy whether `text` is its transcript.json
 */
function earlierChatFiles(logRoot, text, legacy) {
  let record;
  try {
    record = parseWholeTranscriptLog(Buffer.from(legacy ? transcriptLogFromLegacy(text) : text, "utf8")).record;
  } catch (error) {
    throw new Error(`Chat transcript in ${logRoot} cannot be converted by the upgrades before 20261130-chat-history-revisions: ${error.message} Inspect it, or restore it from a backup, before upgrading.`);
  }
  const files = new Map();
  const check = checkConversationFiles(record);
  try {
    for (const [relative, contents] of conversationFiles(record, PREVIOUS_TRANSCRIPT_LOG_VERSION)) {
      check.file(relative, contents);
      if (relative === TRANSCRIPT_LOG_FILE) check.finish();
      files.set(relative, contents);
    }
  } catch (error) {
    throw new Error(`Chat transcript in ${logRoot} did not convert exactly in 20261129-chat-history-segments (${error.message}), and nothing was changed. Inspect it before upgrading.`);
  }
  const relative = (filePath) => path.relative(logRoot, filePath);
  return {
    checkedPath: async (filePath) => files.has(relative(filePath)),
    readRegularText: async (filePath) => files.get(relative(filePath)),
    inventory: async (folder) => [...files.keys()].filter((name) => path.dirname(name) === relative(folder))
      .map((name) => ({ name: path.basename(name) }))
  };
}

/**
 * @param {{ recordFiles: SessionRecordFiles, prepareSessionStateUpgrade: PrepareSessionStateUpgrade }} dependencies
 */
function createSessionHistoryRevisionsUpgrade({ recordFiles, prepareSessionStateUpgrade }) {
  /**
   * 20261130: each chat's version 3 current file becomes version 4: the same record, its history header gaining the
   * history's revision. A chat with history also gains a version 4 index, under a generation no file of its history
   * uses yet, holding each segment's revision (its turns' largest revision stamp), and its current file names that
   * generation. Its segments and id shards stay as they are. Main and temporary chats of active and closing sessions,
   * archives and prepared renewal archives; nothing else changes.
   *
   * Each chat's new files are read back as this release reads them and compared with what it held (its record, its
   * index's segments and facts, and the revisions read from each segment) before they are staged. The index is
   * published before the current file, so a chat whose apply stopped between them is still the version 3 chat it was,
   * with an index beside it that nothing names, which its next history write removes; the next apply converts it
   * again under a newer generation. A chat whose current file is version 4 is converted already.
   *
   * `stage: false` (a standalone check) reads and compares every chat but stages nothing and repacks no archive.
   * What a preparation holds follows the one chat it converts: its current turns and one segment at a time.
   * A chat in an earlier layout is counted by a check while 20261129-chat-history-segments is still to run in the same
   * apply (earlierPending), and refused otherwise, as an apply refuses it. Before it is counted, one in a transcript.json
   * or a whole-chat transcript.jsonl is converted as those upgrades will convert it and then as this one will
   * (earlierChatFiles, convertChat), staging nothing, so what this apply would refuse once they have run is refused by
   * the check; one still in per-turn folders (20261002-session-conversations, the session store's own conversion) is
   * only counted.
   * @param {{ temporaryRoot: string, apply: boolean, stage?: boolean, earlierPending?: boolean }} options
   * @returns {Promise<{ updates: object[], chats: number, earlierLayouts: number }>}
   */
  async function prepareChatHistoryRevisionsUpgrade({ temporaryRoot, apply, stage = true, earlierPending = false }) {
    let chats = 0;
    let earlierLayouts = 0;
    const updates = await prepareSessionStateUpgrade({
      temporaryRoot,
      stage,
      async inspectSession(sessionPaths, { checkedPath, inventory, readRegularText }) {
        await checkedPath(sessionPaths.sessionRoot, true);
        const scopes = [sessionPaths];
        for (const entry of await inventory(sessionPaths.conversationsRoot)) {
          if (entry.isDirectory()) scopes.push(recordFiles.conversationPaths(sessionPaths, entry.name));
        }
        const changes = [];
        for (const scope of scopes) {
          const logRoot = scope.conversationLogRoot;
          const entries = await inventory(logRoot);
          const logPath = path.join(logRoot, TRANSCRIPT_LOG_FILE);
          const legacyPath = path.join(logRoot, LEGACY_TRANSCRIPT_FILE);
          const converted = await checkedPath(logPath);
          const legacy = await checkedPath(legacyPath) && !await movedNote(legacyPath, readRegularText);
          let original = converted ? await readRegularText(logPath) : "";
          // A file that names no version is damage, which parsing below reports.
          const version = Number(VERSION_START.exec(original)?.[1] ?? Number.NaN);
          // Older still: what the upgrades before this one convert (a whole-chat transcript.jsonl, a transcript.json
          // that is not 20261124's note, per-turn folders with no transcript at all). A converted chat keeps per-turn
          // folders for its turns' attachments and decisions.
          if (legacy || (converted && version < 3) || (!converted && entries.some((entry) =>
            CONVERSATION_TURN_ID_PATTERN.test(entry.name) || ["rewound.json", "message-ids.json"].includes(entry.name)))) {
            if (apply || !earlierPending) {
              throw new Error(`A chat is still in an earlier layout: ${logRoot}. Apply the upgrades before 20261130-chat-history-revisions first; inspect it if they are already recorded.`);
            }
            // Converted as the upgrades before this one will, then as this one will, staging nothing: what this apply
            // would refuse once they have run is refused now. A chat still in per-turn folders is only counted.
            if (legacy || converted) {
              const earlier = earlierChatFiles(logRoot, legacy ? await readRegularText(legacyPath) : original, legacy);
              await convertChat({ temporaryRoot, stage: false, logRoot, ...earlier });
            }
            earlierLayouts += 1;
            continue;
          }
          if (!converted || version === TRANSCRIPT_LOG_VERSION) continue;
          // Read again by the conversion, which lets it go once parsed.
          original = null;
          const staged = await convertChat({ temporaryRoot, stage, logRoot, checkedPath, inventory, readRegularText });
          chats += 1;
          changes.push(...staged);
        }
        return changes;
      }
    });
    return { updates, chats, earlierLayouts };
  }

  return Object.freeze({ prepareChatHistoryRevisionsUpgrade });
}

export { createSessionHistoryRevisionsUpgrade };
