import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { archivedChatsFolder } from "@local/vibe64-core/server/learnThreads";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";
import { publishStateUpgradeFiles, stagedUpgradeFile, verifyUpgradeParents } from "@local/vibe64-core/server/stateUpgradeFiles";
import {
  archivedChatIndex,
  archivedChatMessageIds,
  keepsArchivedChatsWhole,
  validateColleagueConversationRecord,
  validateColleagueRecord
} from "./conversationRecord.js";

const NAME = /^[\w-]+$/u;

/** The entries of folder, or [] when it is missing; a link is never followed (readdir's types are lstat's). */
async function entries(folder) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** A plain file's text, null when it is missing, or "not-plain" for a link or another kind of file. */
async function readPlain(file) {
  try {
    if (!(await lstat(file)).isFile()) return "not-plain";
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return readFile(file, "utf8");
}

/**
 * Each Colleague record in the editor's private state, with the owner key its runtime IDs carry: a person's
 * <owner>/conversation.json, and each Learn thread's <learner>/learn/<thread>.json (<learner>:learn for the lobby,
 * <learner>:learn:<attemptId> for a lesson's).
 */
async function colleagueRecords(root) {
  const records = [];
  for (const owner of (await entries(root)).filter(entry => entry.isDirectory() && NAME.test(entry.name)).map(entry => entry.name).sort()) {
    records.push({ file: path.join(root, owner, "conversation.json"), ownerKey: owner });
    const learn = path.join(root, owner, "learn");
    if (!(await lstat(learn).catch(() => null))?.isDirectory()) continue;
    for (const entry of (await entries(learn)).sort((left, right) => left.name.localeCompare(right.name))) {
      const thread = entry.name.slice(0, -".json".length);
      if (!entry.isFile() || !entry.name.endsWith(".json") || !NAME.test(thread)) continue;
      records.push({ file: path.join(learn, entry.name), ownerKey: thread === "lobby" ? `${owner}:learn` : `${owner}:learn:${thread}` });
    }
  }
  return records;
}

/**
 * 20261227-colleague-archived-chats: before 27 Dec 2026 a Colleague record kept every chat it was started fresh from
 * whole, in its previousConversations, so each save rewrote all of them. Since then each kept chat is its own file
 * beside the record (archivedChatsFolder: <record>-previous/<scopeId>.json, written once) with their message IDs
 * (message-ids.json), and the record keeps only its index entry (archivedChatIndex). This moves the chats records still
 * keep whole: each chat's file holds exactly the text the record held for it, and the record is rewritten last, every
 * other field as it was, in its order. Nothing is deleted: the record as it was is backed up, and each file the publisher
 * writes is verified against its copy before anything changes. A record keeping no chat whole is read and left; one that
 * is not a plain file or not JSON is left too, with a warning (Colleague refuses it until it is restored); a kept chat
 * it cannot read, or a kept chat's file already holding something else, stops the upgrade before anything changes. A
 * moved record keeps no chat whole, so a rerun finds nothing to do. Offline, with every writer stopped.
 */
export async function moveColleagueArchivedChats({ systemRoot, apply, backupRoot, report, plan = null, upgradeWrites = null }) {
  const root = privateStatePath(systemRoot, "colleague");
  const relative = file => path.relative(systemRoot, file);
  await publishStateUpgradeFiles({
    systemRoot,
    apply,
    backupRoot,
    report,
    plan,
    upgradeWrites,
    inputs: async () => [root],
    prepareUpdates: async (temporaryRoot, { stage }) => {
      const staged = (filePath, original, contents) => stagedUpgradeFile({ temporaryRoot, stage, filePath, original, contents });
      const updates = [];
      let moved = 0;
      for (const { file, ownerKey } of await colleagueRecords(root)) {
        await verifyUpgradeParents(systemRoot, file);
        const text = await readPlain(file);
        if (text === null) continue;
        let saved;
        try {
          if (text === "not-plain") throw new SyntaxError("not a plain file");
          saved = JSON.parse(text);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          report("warning", `${relative(file)} is not a plain file of JSON; it is left as it is, and Colleague refuses it until it is restored.`);
          continue;
        }
        if (!keepsArchivedChatsWhole(saved)) continue;
        let next;
        try {
          validateColleagueConversationRecord(saved, ownerKey);
          next = { ...saved, previousConversations: saved.previousConversations.map(archivedChatIndex) };
          validateColleagueRecord(next, ownerKey);
        } catch (error) {
          throw new Error(`${relative(file)}: ${error.message}`, { cause: error });
        }
        const folder = archivedChatsFolder(file);
        const files = [
          ...saved.previousConversations.map(chat => [path.join(folder, `${chat.scopeId}.json`), JSON.stringify(chat)]),
          [path.join(folder, "message-ids.json"),
            JSON.stringify(Object.fromEntries(saved.previousConversations.map(chat => [chat.scopeId, archivedChatMessageIds(chat)])))]
        ];
        for (const [filePath, contents] of files) {
          await verifyUpgradeParents(systemRoot, filePath);
          const there = await readPlain(filePath);
          if (there === contents) continue;
          if (there !== null) {
            throw new Error(`${relative(filePath)} is already there and holds something else than ${relative(file)} keeps for it; ` +
              "inspect it, then move or remove it before upgrading. Nothing was changed.");
          }
          updates.push(await staged(filePath, null, contents));
        }
        updates.push(await staged(file, text, JSON.stringify(next)));
        moved += saved.previousConversations.length;
        report("info", `${relative(file)}: ${saved.previousConversations.length} kept chat(s) to move to their own files.`);
      }
      report("info", `${moved} kept Colleague chat(s) to move to their own files.`);
      return updates;
    }
  });
}
