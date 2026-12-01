import { readFile } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { publishStateUpgradeFiles, stateUpgradeRunBackupRoots } from "@local/vibe64-core/server/stateUpgradeFiles";
import { projectSessionRoots } from "./projectSessionRoots.js";
import { createVibe64SessionStore } from "./sessionStore.js";

/**
 * An upgrade of every chat, in every project's active, closing and archived sessions and prepared renewal archives,
 * through Core's publisher, which backs up each original and each replacement before the first change and publishes
 * in the order the preparation gives.
 * A chat in the layout the upgrade before this one converts (converter) is left to that upgrade only by a check while
 * it is still to run in the same apply (pendingUpgrades, the runner's); otherwise a check refuses it as an apply does.
 * @param {{ systemRoot: string, apply: boolean, backupRoot: string, pendingUpgrades?: string[], report: (level: string, message: string) => void }} context
 * @param {string} converter the id of the upgrade before this one that converts chats
 * @param {(store: import("./types.js").Vibe64SessionStore, options: object) => Promise<{ updates: object[], reusable: boolean, message: string }>} prepareProject
 *   one project's preparation, given `{ temporaryRoot, apply, stage, publishedEarlier, earlierPending }`
 */
async function upgradeEveryChat(context, converter, prepareProject) {
  const earlierPending = Boolean(context.pendingUpgrades?.includes(converter));
  // Before the ledger recorded begun entries, a rollout's rollback could start the previous release on a workspace
  // whose apply stopped part way: that release refuses the chats already converted but may write to the others and
  // start new ones, which the stopped run's manifest would refuse ("differs from both upgrade copies") or leave
  // unconverted after recording the upgrade. So a run after such a stop prepares again from what the chats hold, in a
  // folder of its own; a rerun of an apply recorded begun, which no earlier release starts after, resumes in its own.
  const { current: backupRoot, earlier, resumed } = await stateUpgradeRunBackupRoots(
    context.backupRoot,
    { begunAt: context.begunAt, apply: context.apply }
  );
  if (resumed) {
    context.report("info", `This upgrade's apply stopped part way: resuming in ${path.basename(backupRoot)}, keeping the copies it made.`);
  } else if (earlier.length) {
    context.report("info", `An earlier run stopped part way: converting what the chats hold now, backed up in ${path.basename(backupRoot)}; the earlier backup is kept.`);
  }
  // Whether a file holds exactly what an earlier run of this upgrade published there.
  async function publishedEarlier(filePath, contents) {
    const relative = path.relative(context.systemRoot, filePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
    for (const root of earlier) {
      const copy = await readFile(path.join(root, "after", relative), "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (copy === contents) return true;
    }
    return false;
  }
  return publishStateUpgradeFiles({
    ...context,
    backupRoot,
    inputs: () => projectSessionRoots(context.systemRoot),
    async prepareUpdates(temporaryRoot, { stage }) {
      const updates = [];
      let reusable = true;
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
        const prepared = await prepareProject(store, { temporaryRoot, apply: context.apply, stage, publishedEarlier, earlierPending });
        context.report("info", `${path.basename(projectRuntimeRoot)}: ${prepared.message}`);
        updates.push(...prepared.updates);
        reusable &&= prepared.reusable;
      }
      return { updates, reusable };
    }
  });
}

/**
 * 20261124-chat-transcript-log: every chat's transcript.json becomes the transcript.jsonl that later messages are
 * appended to, and the old file the note the previous release refuses; the new file is published before the note.
 * @param {{ systemRoot: string, apply: boolean, backupRoot: string, pendingUpgrades?: string[], report: (level: string, message: string) => void }} context
 */
async function upgradeChatTranscriptLogs(context) {
  return upgradeEveryChat(context, "20261002-session-conversations", async (store, options) => {
    const prepared = await store.prepareChatTranscriptLogUpgrade(options);
    return {
      updates: prepared.updates,
      // A check accepts a chat in the per-turn layout, which an apply refuses: such a check's preparation is not the apply's.
      reusable: prepared.perTurnLayouts === 0,
      message: `${prepared.chats} chat(s) to convert to appended transcripts${
        prepared.perTurnLayouts ? `; ${prepared.perTurnLayouts} more in the per-turn layout, which 20261002-session-conversations converts first` : ""}.`
    };
  });
}

/**
 * 20261129-chat-history-segments: every chat's transcript.jsonl, the whole chat in one record, becomes its current
 * file and its history (sessionTranscriptHistory.js): history's files are published first, the current file last.
 * @param {{ systemRoot: string, apply: boolean, backupRoot: string, pendingUpgrades?: string[], report: (level: string, message: string) => void }} context
 */
async function upgradeChatHistorySegments(context) {
  return upgradeEveryChat(context, "20261124-chat-transcript-log", async (store, options) => {
    const prepared = await store.prepareChatHistorySegmentsUpgrade(options);
    return {
      updates: prepared.updates,
      // A check before 20261124's apply sees chats that upgrade converts first, which an apply refuses.
      reusable: prepared.earlierLayouts === 0,
      message: `${prepared.chats} chat(s) to give a history${
        prepared.earlierLayouts ? `; ${prepared.earlierLayouts} more in an earlier layout, which the upgrades before this one convert first` : ""}.`
    };
  });
}

/**
 * 20261130-chat-history-revisions: every chat's release 12 current file (version 3) becomes version 4, its history
 * header and index holding the revisions found by reading each history segment once (sessionHistoryRevisionsUpgrade.js):
 * a chat's new index is published first, its current file last.
 * @param {{ systemRoot: string, apply: boolean, backupRoot: string, pendingUpgrades?: string[], report: (level: string, message: string) => void }} context
 */
async function upgradeChatHistoryRevisions(context) {
  return upgradeEveryChat(context, "20261129-chat-history-segments", async (store, options) => {
    const prepared = await store.prepareChatHistoryRevisionsUpgrade(options);
    return {
      updates: prepared.updates,
      // A check before an earlier upgrade's apply sees chats that upgrade converts first, which an apply refuses.
      reusable: prepared.earlierLayouts === 0,
      message: `${prepared.chats} chat(s) to give their history's revisions${
        prepared.earlierLayouts ? `; ${prepared.earlierLayouts} more in an earlier layout, which the upgrades before this one convert first` : ""}.`
    };
  });
}

export { upgradeChatHistoryRevisions, upgradeChatHistorySegments, upgradeChatTranscriptLogs };
