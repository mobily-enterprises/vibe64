// A page's refresh: its schedule, who set it (the person each run acts as), its state and its last runs, and a command
// refresh's script, as the agent wrote it. A session's AI writes the project's state as the editor's own account, so
// both are kept in the project's private folder of the editor's private state (Core's trustedSessionRecords.js,
// trustedProjectRoot), not beside the page's versions, where they were until 3 Dec 2026:
//
//   <private project folder>/pages/<page id>/refresh.json        (was <project state>/pages/<page id>/refresh.json)
//   <private project folder>/pages/<page id>/refresh/<script>    (was <project state>/pages/<page id>/refresh/<script>)
//
// Callers name the page's own folder; refreshFolder gives the place its refresh is kept. Deleting the page deletes both.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { serializeByKey, writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { trustedProjectRoot } from "@local/vibe64-core/server/trustedSessionRecords";

const REFRESH_CONTRACT = "vibe64.page-refresh.v1";
const REFRESH_FILE = "refresh.json";
// Every record this editor writes says it was set where no session can change it. One without it was set below the
// project's state, where a session's AI could have named another person to run it as, and moved here by
// 20261203-trusted-records: it reads as paused, with why, until a person resumes it, which runs it as them.
const KEPT_PRIVATELY = "keptPrivately";
const MOVED_PAUSE_REASON = "Paused by Vibe64's update: resume it to keep it running, as you.";

/** A record as the editor uses it: one set before its move reads as paused until a person resumes it. */
function asKept(record) {
  if (!record || record[KEPT_PRIVATELY] === true) return record;
  return { ...record, paused: true, pausedReason: MOVED_PAUSE_REASON };
}
const SCRIPT_DIR = "refresh";
const RUNS_KEPT = 10;
const LOG_LIMIT = 8000;

/**
 * The end of a run's output, which is what a person needs to see why it failed.
 * @param {string} text
 */
function logTail(text) {
  const value = String(text || "").trimEnd();
  return value.length > LOG_LIMIT ? `…${value.slice(-LOG_LIMIT)}` : value;
}

/**
 * Where the refresh of the page whose folder is <project state>/pages/<page id> is kept: the same page's folder in the
 * project's private folder, or the page's own folder where the project's state has no private folder.
 * @param {string} folder the page's folder
 */
function refreshFolder(folder) {
  const trusted = trustedProjectRoot(path.dirname(path.dirname(folder)));
  return trusted ? path.join(trusted, "pages", path.basename(folder)) : folder;
}

function createPageRefreshRecords() {
  const pending = new Map();

  /**
   * @param {string} folder the page's folder
   * @returns {Promise<object | null>}
   */
  async function readAt(folder) {
    let record;
    try {
      record = JSON.parse(await readFile(path.join(folder, REFRESH_FILE), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error instanceof SyntaxError) return null;
      throw error;
    }
    return record?.contract === REFRESH_CONTRACT ? asKept(record) : null;
  }

  /**
   * Changes the refresh in one step; `edit` gets the record (or null) and returns the new one,
   * or null to leave it as it is.
   * @param {string} folder
   * @param {(record: object | null) => object | null | Promise<object | null>} edit
   */
  function changeAt(folder, edit) {
    return serializeByKey(pending, folder, async () => {
      const current = await readAt(folder);
      const next = await edit(current);
      if (!next) return current;
      const record = { ...next, contract: REFRESH_CONTRACT, [KEPT_PRIVATELY]: true, runs: (next.runs || []).slice(-RUNS_KEPT) };
      await writeJsonFileAtomic(path.join(folder, REFRESH_FILE), record);
      return record;
    });
  }

  /**
   * Replaces the refresh, and the script a command refresh runs.
   * @param {string} folder
   * @param {object} record
   * @param {{ name: string, content: Buffer } | null} script
   */
  function replaceAt(folder, record, script) {
    return changeAt(folder, async () => {
      await rm(path.join(folder, SCRIPT_DIR), { force: true, recursive: true });
      if (script) {
        await mkdir(path.join(folder, SCRIPT_DIR), { recursive: true });
        await writeFile(path.join(folder, SCRIPT_DIR, script.name), script.content, { mode: 0o600 });
      }
      return record;
    });
  }

  /** @param {string} folder */
  function removeAt(folder) {
    return serializeByKey(pending, folder, async () => {
      const current = await readAt(folder);
      await rm(path.join(folder, REFRESH_FILE), { force: true });
      await rm(path.join(folder, SCRIPT_DIR), { force: true, recursive: true });
      return current;
    });
  }

  /**
   * A command refresh's script.
   * @param {string} folder
   * @param {string} name
   */
  function readScriptAt(folder, name) {
    return readFile(path.join(folder, SCRIPT_DIR, name));
  }

  /**
   * change, read, readScript, remove and replace each take the page's own folder, and work where its refresh is kept.
   * @param {string} folder
   * @param {(record: object | null) => object | null | Promise<object | null>} edit
   */
  function change(folder, edit) {
    return changeAt(refreshFolder(folder), edit);
  }

  /** @param {string} folder */
  function read(folder) {
    return readAt(refreshFolder(folder));
  }

  /** @param {string} folder @param {string} name */
  function readScript(folder, name) {
    return readScriptAt(refreshFolder(folder), name);
  }

  /** @param {string} folder */
  function remove(folder) {
    return removeAt(refreshFolder(folder));
  }

  /** @param {string} folder @param {object} record @param {{ name: string, content: Buffer } | null} script */
  function replace(folder, record, script) {
    return replaceAt(refreshFolder(folder), record, script);
  }

  return Object.freeze({
    change,
    read,
    readScript,
    remove,
    replace
  });
}

export { createPageRefreshRecords, logTail, refreshFolder, RUNS_KEPT };
