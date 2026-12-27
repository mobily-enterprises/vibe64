// Release history: one text record per release or dry run, in
// `<project runtime>/publishing/releases/<id>.json`. A record holds the confirmed
// plan hash, versions, tags, build numbers, tools, each package's checksums and
// each target's outcome and proof, plus a short log without secrets. Every real release is kept for good, as the proof
// of what was published; a dry run older than DRY_RUN_KEPT_DAYS is removed when a new record is written.
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";

import { publishingError } from "../publishingError.js";
import { readJsonFile, serialized, writeJsonFile } from "./jsonFile.js";

const RELEASE_RECORD_CONTRACT = "vibe64.publishing-release.v1";
const RELEASE_ID = /^r-\d{8}-\d{6}-[0-9a-f]{6}$/u;
const LOG_LIMIT = 400;
const LINE_LIMIT = 2000;
// How long a dry run's record is kept (the person's answer, 26 Dec 2026): it published nothing, so nothing lasting
// rests on it. No other record names a dry run (a release names its plan by hash, never a dry run's id), so removing
// one leaves every kept record whole.
const DRY_RUN_KEPT_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * A release the history does not hold. Its code answers 404; each sentence has its own messageCode.
 */
function historyError(message, options) {
  return publishingError(message, "vibe64_publishing_release_missing", options);
}

/** `r-YYYYMMDD-HHMMSS` of an ISO time: a release id starts with the one of its creation, so ids sort by age. */
function idStamp(at) {
  return `r-${at.replace(/[-:]/gu, "").replace("T", "-").slice(0, 15)}`;
}

function releaseId(at) {
  return `${idStamp(at)}-${randomBytes(3).toString("hex")}`;
}

/**
 * @param {object} dependencies
 * @param {string} dependencies.runtimeRoot
 * @param {() => string} [dependencies.now]
 * @param {RuntimeLogger} dependencies.logger where a record that cannot be read is said
 */
function createReleaseHistoryStore({ runtimeRoot, now = () => new Date().toISOString(), logger }) {
  if (!path.isAbsolute(runtimeRoot || "")) throw new TypeError("The release history needs the project's publishing folder.");
  const directory = path.join(runtimeRoot, "releases");
  const exclusive = serialized();
  // Every record this store has read or written, without its log. The store is
  // its folder's only writer in this process, so a list reads only the records
  // it has not seen yet; read(id) still reads the file, log included. Each one is
  // frozen, so every list hands out the same records instead of copying the whole
  // history on each read (the page polls it every 2 s while a release runs).
  const known = new Map();
  // The records that could not be read, so a list says each once while it goes on without it.
  const unreadable = new Set();
  // Every record older than this id stamp was looked at by an earlier prune and is a real release (or one that could
  // not be read), so the next prune looks only at the records that aged past 90 days since.
  let prunedBefore = "";
  const remember = ({ log: _log, ...record }) => {
    // A copy: the caller may go on changing the record it was given.
    known.set(record.id, deepFreeze(structuredClone(record)));
  };
  const fileOf = (id) => {
    if (!RELEASE_ID.test(id || "")) throw historyError("That is not a release id.", { messageCode: "vibe64_publishing_release_id_unknown" });
    return path.join(directory, `${id}.json`);
  };

  async function read(id) {
    const record = await readJsonFile(fileOf(id), () => null);
    if (!record) throw historyError(`There is no release ${id}.`, { messageCode: "vibe64_publishing_release_not_found", params: { releaseId: id } });
    return record;
  }

  /**
   * Applies `change(record)` under the store's lock and saves the result.
   */
  function update(id, change) {
    return exclusive(async () => {
      const record = await read(id);
      const next = (await change(structuredClone(record))) || record;
      next.log = (next.log || []).slice(-LOG_LIMIT);
      await writeJsonFile(fileOf(id), next);
      remember(next);
      return next;
    });
  }

  async function create(fields = {}) {
    const createdAt = now();
    const record = {
      contract: RELEASE_RECORD_CONTRACT,
      id: releaseId(createdAt),
      createdAt,
      finishedAt: null,
      status: "running",
      log: [],
      ...fields
    };
    await writeJsonFile(fileOf(record.id), record);
    remember(record);
    await exclusive(() => pruneOldDryRuns());
    return record;
  }

  /**
   * Removes the dry runs older than DRY_RUN_KEPT_DAYS, under the store's lock so no update rewrites one meanwhile.
   * The ids say each record's age, so it opens only the records that aged past the limit since the last prune, each
   * once per process: never the whole history on each write.
   */
  async function pruneOldDryRuns() {
    const cutoff = idStamp(new Date(Date.parse(now()) - DRY_RUN_KEPT_DAYS * DAY_MS).toISOString());
    if (cutoff <= prunedBefore) return;
    const aged = (await recordIds()).filter((id) => id < cutoff && id >= prunedBefore);
    for (const id of aged) {
      let record = known.get(id);
      if (!record) {
        try {
          record = await readJsonFile(fileOf(id), () => null);
        } catch {
          // A damaged record is kept as it is, for a person to look at; the list already says it cannot be read.
          continue;
        }
      }
      if (record?.kind !== "dry-run") continue;
      await rm(fileOf(id), { force: true });
      known.delete(id);
      unreadable.delete(id);
    }
    prunedBefore = cutoff;
  }

  async function recordIds() {
    let names = [];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).filter((id) => RELEASE_ID.test(id));
  }

  function appendLog(id, message, level = "info") {
    return update(id, (record) => {
      record.log.push({ at: now(), level, message: String(message).slice(0, LINE_LIMIT) });
      return record;
    });
  }

  /**
   * Records without their logs, newest activity first, only those of `kind` ("release" or "dry-run") when it is given.
   * They are frozen and shared: change one through update().
   */
  async function list({ limit = 50, kind = "" } = {}) {
    const ids = new Set(await recordIds());
    for (const id of known.keys()) {
      if (!ids.has(id)) known.delete(id);
    }
    for (const id of ids) {
      if (known.has(id)) continue;
      let record = null;
      try {
        record = await readJsonFile(fileOf(id), () => null);
        unreadable.delete(id);
      } catch (error) {
        // One damaged record (a truncated file) must not take the whole history, and every release with it, away.
        if (!unreadable.has(id)) logger.warn({ error, releaseId: id }, "A release record could not be read; the history lists the others.");
        unreadable.add(id);
        continue;
      }
      // A write that finished while this read was pending is newer.
      if (record?.contract === RELEASE_RECORD_CONTRACT && !known.has(id)) remember(record);
    }
    /**
     * Newest activity first: a release resumed by a new confirmation moves up.
     */
    const activity = (record) => record.resumedAt || record.createdAt;
    return [...known.values()]
      .filter((record) => !kind || record.kind === kind)
      .sort((left, right) => activity(right).localeCompare(activity(left)) || right.id.localeCompare(left.id))
      .slice(0, limit);
  }

  return Object.freeze({
    directory,
    read,
    update,
    create,
    appendLog,
    list
  });
}

export { createReleaseHistoryStore };
