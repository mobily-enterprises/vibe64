// 20261129-chat-history-segments' preparation: each chat's whole-chat transcript.jsonl (version 2, the whole chat in
// its snapshot) becomes release 12's current file and history (version 3, sessionTranscriptHistory.js), staged through
// the stopped session store for Core's publisher; 20261130-chat-history-revisions then makes them version 4.

import { stat } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { stagedUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { CONVERSATION_TURN_ID_PATTERN } from "./sessionRecordRules.js";
import { checkConversationFiles, conversationFiles } from "./sessionConversationFiles.js";
import { HISTORY_DIRECTORY } from "./sessionTranscriptHistory.js";
import {
  LEGACY_TRANSCRIPT_FILE,
  MOVED_TRANSCRIPT_NOTE,
  PREVIOUS_TRANSCRIPT_LOG_VERSION,
  TRANSCRIPT_LOG_FILE,
  parseWholeTranscriptLog
} from "./sessionTranscriptLog.js";

/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./sessionTemporaryConversationRemoval.js").PrepareSessionStateUpgrade} PrepareSessionStateUpgrade */

// What the current file this upgrade writes (version 3) starts with: its writer puts the version first. A later
// release's (20261130-chat-history-revisions' version 4) comes only after it.
const CURRENT_FILE_START = '{"version":3,';

/** Whether a chat's old transcript.json is the note 20261124 left, read only when it is the note's size. */
async function movedNote(filePath, readRegularText) {
  return (await stat(filePath)).size === Buffer.byteLength(MOVED_TRANSCRIPT_NOTE) &&
    await readRegularText(filePath) === MOVED_TRANSCRIPT_NOTE;
}

/**
 * @param {{ recordFiles: SessionRecordFiles, prepareSessionStateUpgrade: PrepareSessionStateUpgrade }} dependencies
 */
function createSessionHistorySegmentsUpgrade({ recordFiles, prepareSessionStateUpgrade }) {
  /**
   * 20261129: each chat's whole-record transcript.jsonl becomes a current file of its newest turns and the history
   * files of the others. Main and temporary chats of active and closing sessions, archives and prepared renewal
   * archives; nothing else changes. Each chat's files are made one at a time, each read back as this release reads it
   * and compared with the chat's record before it is staged, and every message id is checked to be in its shard.
   * History's files are published before the current file, so a chat whose apply stopped between them still reads
   * as it was: its leftover history files are ones an earlier run published (publishedEarlier), which the next apply
   * replaces or removes. A chat whose current file is this release's is converted already.
   * `stage: false` (a standalone check) converts and compares every chat but stages nothing and repacks no archive.
   * What a preparation holds follows the one chat it converts: its record, one file at a time and the digests of
   * what was read. A chat in an earlier layout is counted by a check while 20261124-chat-transcript-log is still to run
   * in the same apply (earlierPending), and refused otherwise, as an apply refuses it.
   * @param {{ temporaryRoot: string, apply: boolean, stage?: boolean, publishedEarlier: (filePath: string, contents: string) => Promise<boolean>, earlierPending?: boolean }} options
   * @returns {Promise<{ updates: object[], chats: number, earlierLayouts: number }>}
   */
  async function prepareChatHistorySegmentsUpgrade({ temporaryRoot, apply, stage = true, publishedEarlier, earlierPending = false }) {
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
          const legacyPath = path.join(logRoot, LEGACY_TRANSCRIPT_FILE);
          const logPath = path.join(logRoot, TRANSCRIPT_LOG_FILE);
          // Older still: what 20261124-chat-transcript-log converts (a transcript.json that is not its note), and
          // before it 20261002-session-conversations (per-turn folders and no transcript at all), before this runs.
          // A converted chat keeps per-turn folders for its turns' attachments and decisions.
          const legacy = await checkedPath(legacyPath);
          const converted = await checkedPath(logPath);
          if ((legacy && !await movedNote(legacyPath, readRegularText)) || (!legacy && !converted && entries.some((entry) =>
            CONVERSATION_TURN_ID_PATTERN.test(entry.name) || ["rewound.json", "message-ids.json"].includes(entry.name)))) {
            if (apply || !earlierPending) {
              throw new Error(`A chat is still in an earlier layout: ${logRoot}. Apply the upgrades before 20261129-chat-history-segments first; inspect it if they are already recorded.`);
            }
            earlierLayouts += 1;
            continue;
          }
          const historyRoot = path.join(logRoot, HISTORY_DIRECTORY);
          const leftovers = await checkedPath(historyRoot, true) ? (await inventory(historyRoot)).map((entry) => entry.name) : [];
          if (!converted) {
            if (leftovers.length) throw new Error(`A chat has history files but no transcript: ${logRoot}. Restore it from a backup before upgrading.`);
            continue;
          }
          let original = await readRegularText(logPath);
          if (original.startsWith(CURRENT_FILE_START)) continue;
          // Only an apply that stopped before this chat's current file leaves history files beside its old one, and
          // nothing writes to them before every chat is converted. Any other file there means something else happened.
          for (const name of leftovers) {
            if (!await publishedEarlier(path.join(historyRoot, name), await readRegularText(path.join(historyRoot, name)))) {
              throw new Error(`A chat has history files this upgrade did not publish, or that have been written to since: ${logRoot}. Inspect it and the upgrade backups before upgrading.`);
            }
          }
          const originalDigest = sha256Hex(original);
          let record;
          try {
            record = parseWholeTranscriptLog(Buffer.from(original, "utf8")).record;
          } catch (error) {
            throw new Error(`Chat transcript ${logPath} cannot be converted: ${error.message} Inspect it, or restore it from a backup, before upgrading.`);
          }
          // The chat's text is let go once parsed: a chat is held as its record and one of its new files at a time.
          original = null;
          const check = checkConversationFiles(record);
          const verify = (step) => {
            try {
              step();
            } catch (error) {
              throw new Error(`Chat transcript ${logPath} did not convert exactly (${error.message}), and nothing was changed. Inspect it before upgrading.`);
            }
          };
          const remaining = new Set(leftovers);
          const staged = [];
          for (const [relative, contents] of conversationFiles(record, PREVIOUS_TRANSCRIPT_LOG_VERSION)) {
            verify(() => check.file(relative, contents));
            const filePath = path.join(logRoot, relative);
            const name = path.basename(relative);
            if (relative === TRANSCRIPT_LOG_FILE) {
              verify(() => check.finish());
              // What an earlier run left that this conversion does not make goes before the current file is published.
              for (const leftover of remaining) {
                const leftoverPath = path.join(historyRoot, leftover);
                staged.push({ filePath: leftoverPath, originalDigest: sha256Hex(await readRegularText(leftoverPath)), contents: null });
              }
            }
            const read = relative === TRANSCRIPT_LOG_FILE ? { originalDigest }
              : { original: remaining.has(name) ? await readRegularText(filePath) : null };
            remaining.delete(name);
            staged.push(await stagedUpgradeFile({ temporaryRoot, stage, filePath, ...read, contents }));
          }
          chats += 1;
          changes.push(...staged);
        }
        return changes;
      }
    });
    return { updates, chats, earlierLayouts };
  }

  return Object.freeze({ prepareChatHistorySegmentsUpgrade });
}

export { createSessionHistorySegmentsUpgrade, movedNote };
