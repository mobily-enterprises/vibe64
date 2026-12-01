// 20261124-chat-transcript-log's preparation: each chat's previous-release transcript.json becomes the appended
// transcript.jsonl of its release (version 2, the whole chat in its snapshot: sessionTranscriptLog.js's previous
// format), staged through the stopped session store for Core's publisher. 20261129-chat-history-segments then moves
// each chat's older turns to its history.

import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { stagedUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { CONVERSATION_TURN_ID_PATTERN } from "./sessionRecordRules.js";
import {
  LEGACY_TRANSCRIPT_FILE,
  MOVED_TRANSCRIPT_NOTE,
  TRANSCRIPT_LOG_FILE,
  legacyTranscriptJson,
  parseLegacyTranscript,
  parseWholeTranscriptLog,
  wholeTranscriptLogContents
} from "./sessionTranscriptLog.js";

/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./sessionTemporaryConversationRemoval.js").PrepareSessionStateUpgrade} PrepareSessionStateUpgrade */

/**
 * The new file for a chat's old record, in a frame of its own, so the record it parses is garbage once it returns.
 * @param {string} original
 */
function transcriptLogFromLegacy(original) {
  const record = parseLegacyTranscript(original);
  for (const [turnId, turn] of record.turns) {
    const fields = Object.keys(turn).filter((key) => !["messages", "metadata"].includes(key));
    if (fields.length) throw new Error(`turn ${turnId} has fields this upgrade does not know (${fields.join(", ")})`);
  }
  return wholeTranscriptLogContents(record);
}

/**
 * @param {{ recordFiles: SessionRecordFiles, prepareSessionStateUpgrade: PrepareSessionStateUpgrade }} dependencies
 */
function createSessionTranscriptLogUpgrade({ recordFiles, prepareSessionStateUpgrade }) {
  /**
   * 20261124: each chat's whole-record transcript.json becomes a transcript.jsonl
   * whose one line is the same record, which later messages append to. Main and
   * temporary chats of active and closing sessions, archives and prepared renewal
   * archives; nothing else changes. The new file is published before the old one
   * becomes MOVED_TRANSCRIPT_NOTE, and each conversion is read back through the
   * new reader and compared with the old record before anything is staged. A
   * chat whose transcript.json is the note is converted already; one whose new
   * file was published by an apply that stopped before its note is converted
   * again from its old file, which the previous release may have written to
   * since; publishedEarlier says whether a new file is still exactly what an
   * earlier run published. A chat still in the per-turn layout is counted by a check while 20261002-session-conversations
   * is still to run in the same apply (earlierPending), and refused otherwise, as an apply refuses it.
   * `stage: false` (a standalone check) converts and compares every chat but stages nothing and repacks no archive.
   * Each chat's new file goes to `temporaryRoot` as it is made, a live one's and an archived one's alike, and its
   * updates keep the digests of what was read, never the chat: what a preparation holds follows the one chat it
   * converts, not every chat of an archive or of the workspace. An archive's staged files are moved into its extracted
   * copy, which is repacked, one archive at a time.
   * @param {{ temporaryRoot: string, apply: boolean, stage?: boolean, publishedEarlier: (filePath: string, contents: string) => Promise<boolean>, earlierPending?: boolean }} options
   * @returns {Promise<{ updates: object[], chats: number, perTurnLayouts: number }>}
   */
  async function prepareChatTranscriptLogUpgrade({ temporaryRoot, apply, stage = true, publishedEarlier, earlierPending = false }) {
    let chats = 0;
    let perTurnLayouts = 0;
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
          const entries = await inventory(scope.conversationLogRoot);
          const legacyPath = path.join(scope.conversationLogRoot, LEGACY_TRANSCRIPT_FILE);
          const logPath = path.join(scope.conversationLogRoot, TRANSCRIPT_LOG_FILE);
          const legacy = await checkedPath(legacyPath);
          if (!legacy) {
            // Older still: the per-turn layout, which 20261002-session-conversations converts before this upgrade runs.
            if (entries.some((entry) => CONVERSATION_TURN_ID_PATTERN.test(entry.name) || ["rewound.json", "message-ids.json"].includes(entry.name))) {
              if (apply || !earlierPending) {
                throw new Error(`A chat is still in the per-turn layout: ${scope.conversationLogRoot}. Apply 20261002-session-conversations first; inspect it if that upgrade is already recorded.`);
              }
              perTurnLayouts += 1;
            }
            continue;
          }
          let original = await readRegularText(legacyPath);
          const converted = await checkedPath(logPath);
          if (original === MOVED_TRANSCRIPT_NOTE) {
            if (!converted) throw new Error(`A converted chat has lost its transcript: ${logPath}. Restore it from the upgrade backup before upgrading.`);
            continue;
          }
          // Only an apply that stopped between this chat's two files leaves a new one beside an old one, and nothing
          // writes to it before every chat is converted: the old one holds the chat, with anything the previous
          // release wrote since. Any other new file means something else happened: inspect it.
          let leftover = null;
          if (converted) {
            leftover = await readRegularText(logPath);
            if (!await publishedEarlier(logPath, leftover)) {
              throw new Error(`A chat has both an old transcript and a new one this upgrade did not publish or that has been written to since: ${scope.conversationLogRoot}. Inspect it and the upgrade backups before upgrading.`);
            }
          }
          const originalDigest = sha256Hex(original);
          let contents;
          let expected;
          try {
            contents = Buffer.from(transcriptLogFromLegacy(original), "utf8");
            // The old record parsed once more, for the comparison: what it holds that the new file has no place for
            // is refused by name first.
            expected = JSON.parse(original);
            const unknown = Object.keys(expected).filter((key) => !["version", "metadata", "rewound", "turns", "summary"].includes(key));
            if (unknown.length) throw new Error(`fields this upgrade does not know (${unknown.join(", ")})`);
          } catch (error) {
            throw new Error(`Chat transcript ${legacyPath} cannot be converted: ${error.message} Inspect it, or restore it from a backup, before upgrading.`);
          }
          // The chat's text is let go before its new file is read back, so a chat is held as its new bytes and two
          // parsed copies at most, never its text as well.
          original = null;
          if (!isDeepStrictEqual(legacyTranscriptJson(parseWholeTranscriptLog(contents).record), expected)) {
            throw new Error(`Chat transcript ${legacyPath} did not convert exactly, and nothing was changed. Inspect it before upgrading.`);
          }
          expected = null;
          chats += 1;
          changes.push(
            await stagedUpgradeFile({ temporaryRoot, stage, filePath: logPath, original: leftover, contents }),
            { filePath: legacyPath, originalDigest, contents: MOVED_TRANSCRIPT_NOTE }
          );
        }
        return changes;
      }
    });
    return { updates, chats, perTurnLayouts };
  }

  return Object.freeze({ prepareChatTranscriptLogUpgrade });
}

export { createSessionTranscriptLogUpgrade, transcriptLogFromLegacy };
