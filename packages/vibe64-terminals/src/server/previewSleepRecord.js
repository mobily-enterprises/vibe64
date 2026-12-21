// The sessions of one project whose Preview idle cleanup left asleep at a public origin, in one small record of the
// project's runtime state (runtime/sleeping-previews.json), so a server restart finds them without listing any
// project's sessions (recoverSleepingPreviews). The session's metadata stays the truth (outputTargetMetadata.js): an
// entry is added before the sleep is written and removed after it is cleared, so the record names every such session
// and at most a few more, which recovery drops once their metadata says they no longer sleep. A record whose contents
// are not one (not JSON, or no list of session ids) is kept aside by recovery, beside it, and written again from the
// project's sessions (replaceUnreadableSleepingPreviews).

import { constants as fsConstants } from "node:fs";
import { copyFile, readFile, rm } from "node:fs/promises";

import { writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isMissingPathError, isPlainObject } from "@local/vibe64-core/server/core";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { projectRuntimeStatePath } from "@local/vibe64-core/server/projectRuntimeOpenState";

const SLEEPING_PREVIEWS_FILE = "sleeping-previews.json";
const UNREADABLE_RECORD_CODE = "vibe64_sleeping_previews_record_unreadable";

// One change at a time per record: several sessions of a project fall asleep or wake at once.
const recordChanges = createKeyedQueue();

function sleepingPreviewsPath(projectRuntimeRoot) {
  const filePath = projectRuntimeStatePath(projectRuntimeRoot, SLEEPING_PREVIEWS_FILE);
  if (!filePath) throw new Error("The sleeping Previews record requires projectRuntimeRoot.");
  return filePath;
}

/**
 * The sessions the project's record names, [] when it has none. A record that cannot be read or is not one throws,
 * naming its path: it never reads as empty. One whose contents are not a record throws with UNREADABLE_RECORD_CODE.
 * @param {string} projectRuntimeRoot
 * @returns {Promise<string[]>}
 */
async function readSleepingPreviews(projectRuntimeRoot) {
  const filePath = sleepingPreviewsPath(projectRuntimeRoot);
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw new Error(`The sleeping Previews record ${filePath} could not be read: ${error?.message || error}`, { cause: error });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw unreadableRecordError(`The sleeping Previews record ${filePath} is not JSON: ${error.message}`, error);
  }
  const sessionIds = isPlainObject(parsed) ? parsed.sessionIds : null;
  if (!Array.isArray(sessionIds) || !sessionIds.every((sessionId) => typeof sessionId === "string" && sessionId.trim())) {
    throw unreadableRecordError(`The sleeping Previews record ${filePath} does not list session ids.`);
  }
  return sessionIds;
}

/** A record whose contents are not one: what recovery repairs (isUnreadableSleepingPreviewsRecord). */
function unreadableRecordError(message, cause = undefined) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code: UNREADABLE_RECORD_CODE });
}

/** Whether readSleepingPreviews failed because the record's contents are not one, rather than because of the disk. */
function isUnreadableSleepingPreviewsRecord(error) {
  return error?.code === UNREADABLE_RECORD_CODE;
}

/**
 * Writes the record as `sessionIds`, atomically, or removes it when it names none.
 * @param {string} filePath
 * @param {Iterable<string>} sessionIds
 */
async function writeSleepingPreviews(filePath, sessionIds) {
  const sorted = [...sessionIds].sort();
  if (sorted.length === 0) await rm(filePath, { force: true });
  else await writeJsonFileAtomic(filePath, { sessionIds: sorted });
}

/**
 * Repairs a record whose contents are not one, in its turn among the record's changes: once `findAsleep` has named the
 * sessions, it is kept aside (`<record>.unreadable-<time>`) and written again with them, atomically (an empty one is
 * removed), so a repair that fails leaves it as it was. A record readable by now is left as it is.
 * @param {string} projectRuntimeRoot
 * @param {() => Promise<string[]>} findAsleep the project's sessions whose Preview sleeps at a public origin
 * @param {{ now?: () => Date }} [options]
 * @returns {Promise<{ sessionIds: string[], keptAside: string }>} `keptAside`: where the unreadable record now is, ""
 *   when it was readable by now
 */
function replaceUnreadableSleepingPreviews(projectRuntimeRoot, findAsleep, { now = () => new Date() } = {}) {
  const filePath = sleepingPreviewsPath(projectRuntimeRoot);
  return recordChanges.run(filePath, async () => {
    try {
      return { sessionIds: await readSleepingPreviews(projectRuntimeRoot), keptAside: "" };
    } catch (error) {
      if (!isUnreadableSleepingPreviewsRecord(error)) throw error;
    }
    const sessionIds = [...new Set(await findAsleep())].sort();
    const keptAside = `${filePath}.unreadable-${now().toISOString().replace(/[:.]/gu, "-")}`;
    await copyFile(filePath, keptAside, fsConstants.COPYFILE_EXCL);
    await writeSleepingPreviews(filePath, sessionIds);
    return { sessionIds, keptAside };
  });
}

/**
 * Applies `change` to the record's session ids, one change at a time per record, and writes it only when it changed:
 * atomically, or removed once it names none.
 * @param {string} projectRuntimeRoot
 * @param {(sessionIds: Set<string>) => void} change
 */
function changeSleepingPreviews(projectRuntimeRoot, change) {
  const filePath = sleepingPreviewsPath(projectRuntimeRoot);
  return recordChanges.run(filePath, async () => {
    const before = await readSleepingPreviews(projectRuntimeRoot);
    const sessionIds = new Set(before);
    change(sessionIds);
    if (sessionIds.size === before.length && before.every((sessionId) => sessionIds.has(sessionId))) return;
    await writeSleepingPreviews(filePath, sessionIds);
  });
}

/**
 * Names the session in its project's record, before its sleep is written.
 * @param {string} projectRuntimeRoot
 * @param {string} sessionId
 */
function recordSleepingPreview(projectRuntimeRoot, sessionId) {
  return changeSleepingPreviews(projectRuntimeRoot, (sessionIds) => sessionIds.add(sessionId));
}

/**
 * Removes the sessions from their project's record, after their sleep is cleared or once recovery finds it gone.
 * @param {string} projectRuntimeRoot
 * @param {string[]} sessionIdsToForget
 */
function forgetSleepingPreviews(projectRuntimeRoot, sessionIdsToForget) {
  return changeSleepingPreviews(projectRuntimeRoot, (sessionIds) => {
    for (const sessionId of sessionIdsToForget) sessionIds.delete(sessionId);
  });
}

export {
  forgetSleepingPreviews,
  isUnreadableSleepingPreviewsRecord,
  readSleepingPreviews,
  recordSleepingPreview,
  replaceUnreadableSleepingPreviews
};
