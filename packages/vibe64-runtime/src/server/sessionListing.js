import { sessionLockIsAbandoned, sessionLockPath } from "./sessionLocks.js";
import {
  genuineLearningBinding,
  isValidVibe64SessionId,
  LEARNING_SESSION_METADATA,
  learningSessionBinding,
  normalizeSessionListOptions,
  sessionIsUnfinishedRenewalRecord,
  sessionListMayIncludeArchived,
  sessionStatusMatchesListOptions,
  VIBE64_SESSION_STATUS
} from "./sessionRecordRules.js";
import { readDirectoryEntries, sortedDirectoryNames } from "./sessionStoreLayout.js";
import { pathExists } from "@local/vibe64-core/server/core";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

// How long a list shows an archived session whose publication failed as unavailable before it packs it again; startup
// and the host's maintenance retry it whenever they run.
const ARCHIVE_RETRY_AFTER_MS = 15 * 60 * 1000;
// Each session's last failed publication, by its session folder, removed once it is published. Every store of a
// project in this process shares it; another process keeps its own and retries on its own wait, which costs at most one
// more attempt each 15 minutes.
// readable-check: allow no-process-state - per-process: this process's retry wait after its own failed attempts
const failedPublications = new Map();

/**
 * An archived session's summary as a list shows one it cannot open: its identity and where its files are.
 * @param {{ archivePath?: string, sessionId: string, sessionRoot?: string, unavailable: object }} entry
 */
function unavailableArchiveEntry({ archivePath = "", sessionId, sessionRoot = "", unavailable }) {
  return {
    archivePath,
    archived: true,
    metadata: {},
    sessionId,
    sessionName: "",
    sessionRoot,
    status: VIBE64_SESSION_STATUS.ARCHIVED,
    unavailable
  };
}

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionArchiveRecords} SessionArchiveRecords */
/** @typedef {import("./types.js").SessionRecords} SessionRecords */
/** @typedef {import("./types.js").SessionArchivePublishing} SessionArchivePublishing */
/** @typedef {ReturnType<typeof import("./currentSessionRecords.js").createCurrentSessionRecords>} CurrentSessionRecords */

/**
 * Lists sessions and session summaries, and publishes archived sessions left
 * unpublished.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionArchiveRecords} dependencies.archiveRecords
 * @param {SessionRecords} dependencies.sessionRecords
 * @param {SessionArchivePublishing} dependencies.archivePublishing
 * @param {CurrentSessionRecords} dependencies.currentSession
 */
function createSessionListing({
  state,
  storePaths,
  archiveRecords,
  sessionRecords,
  archivePublishing,
  currentSession
}) {
  async function readUnarchivedSessionRecords() {
    const rootPaths = storePaths.paths();
    const [activeEntries, closingEntries] = await Promise.all([
      readDirectoryEntries(rootPaths.activeSessionsRoot),
      readDirectoryEntries(rootPaths.closingSessionsRoot)
    ]);
    const activeSessionIds = sortedDirectoryNames(activeEntries, isValidVibe64SessionId);
    const closingSessionIds = sortedDirectoryNames(closingEntries, isValidVibe64SessionId);
    const sessionIds = [...new Set([
      ...activeSessionIds,
      ...closingSessionIds
    ])].sort((left, right) => left.localeCompare(right));
    const learning = !state.admittedLearningScope ? await Promise.all(sessionIds.map(currentSession.hasGenuineLearningBinding)) : [];
    return Promise.all(sessionIds.filter((_sessionId, index) => !learning[index]).map(async (sessionId) => ({
      sessionId,
      status: await sessionRecords.readStatusForRenewal(sessionId)
    })));
  }

  /**
   * Publishes each archived session left unpublished. One that cannot be
   * published is reported and stays for the next attempt; the others go on.
   * A list passes the records it has just read (readUnarchivedSessionRecords), so their statuses are read once, and
   * `afterFailure`, so a session that failed less than ARCHIVE_RETRY_AFTER_MS ago is reported with that failure and not
   * packed again on every list.
   * @param {Array<{ sessionId: string, status: string }>} [unarchivedRecords]
   * @param {{ afterFailure?: boolean }} [options]
   */
  async function recoverSessionArchives(unarchivedRecords, { afterFailure = false } = {}) {
    const recovered = [];
    const failures = [];
    for (const record of unarchivedRecords || await readUnarchivedSessionRecords()) {
      if (record.status !== VIBE64_SESSION_STATUS.ARCHIVED) continue;
      const key = storePaths.paths(record.sessionId).sessionRoot;
      const failed = failedPublications.get(key);
      if (afterFailure && failed && state.now().getTime() - failed.at < ARCHIVE_RETRY_AFTER_MS) {
        failures.push(failed.failure);
        continue;
      }
      try {
        const session = await sessionRecords.readSessionForRenewal(record.sessionId);
        if (
          toText(session.metadata.renewal_id) &&
          toText(session.metadata.renewed_to)
        ) {
          // Renewal owns a reversible close transaction. Ordinary history
          // reads must neither publish it nor interfere with its rollback.
          continue;
        }
        await archivePublishing.publishSessionArchive(record.sessionId);
        failedPublications.delete(key);
        recovered.push(record.sessionId);
      } catch (error) {
        const failure = {
          code: toText(error?.code) || "vibe64_session_archive_recovery_failed",
          error: toText(error?.message) || `Archived session ${record.sessionId} could not be published.`,
          ok: false,
          ...(error?.retryable === true ? { retryable: true } : {}),
          sessionId: record.sessionId
        };
        failedPublications.set(key, { at: state.now().getTime(), failure });
        failures.push(failure);
      }
    }
    return { failures, recovered };
  }

  async function sessionRecordsForList(options = {}) {
    const listOptions = normalizeSessionListOptions(options);
    const archivedListed = sessionListMayIncludeArchived(listOptions);
    let unarchivedRecords = await readUnarchivedSessionRecords();
    let unpublished = [];
    if (archivedListed) {
      // Terminal status plus an unpublished closing tree is resumed atomically.
      // One that still cannot be published is listed as unavailable below.
      unpublished = (await recoverSessionArchives(unarchivedRecords, { afterFailure: true })).failures;
      unarchivedRecords = unarchivedRecords.filter((record) => (
        record.status !== VIBE64_SESSION_STATUS.ARCHIVED
      ));
    }
    unarchivedRecords = unarchivedRecords.filter(({ status }) => (
      sessionStatusMatchesListOptions(status, listOptions)
    ));
    const creating = await Promise.all(unarchivedRecords.map(async ({ sessionId }) => (
      !await sessionLockIsAbandoned(sessionLockPath(storePaths.paths(sessionId), "create"))
    )));
    unarchivedRecords = unarchivedRecords.filter((_record, index) => !creating[index]);
    const unarchivedSessionIds = new Set(unarchivedRecords.map((record) => record.sessionId));
    const archive = archivedListed
      ? await archiveRecords.readSessionArchiveRecords()
      : { records: [], unreadable: [] };
    const archivedRecords = archive.records
      .filter((record) => !unarchivedSessionIds.has(record.sessionId))
      .filter((record) => sessionStatusMatchesListOptions(record.status, listOptions))
      .filter((record) => state.admittedLearningScope || !genuineLearningBinding(
        archiveRecords.sessionArchiveSummary(record).metadata?.[LEARNING_SESSION_METADATA],
        record.sessionId
      ));
    const unavailableRecords = archivedListed && sessionStatusMatchesListOptions(VIBE64_SESSION_STATUS.ARCHIVED, listOptions)
      ? await unavailableArchiveEntries({
        listed: new Set([...unarchivedSessionIds, ...archive.records.map((record) => record.sessionId)]),
        unpublished,
        unreadable: archive.unreadable
      })
      : [];
    return {
      archivedRecords,
      unarchivedRecords,
      unavailableRecords
    };
  }

  /**
   * The archived sessions an archived list cannot show as usable, each with why (`unavailable`, as the runtime's
   * availability check gives it): one whose archive could not be published, which an archived list tries again once
   * ARCHIVE_RETRY_AFTER_MS has passed, and one whose archive record cannot be read. Its files are left as they are.
   * @param {{ listed: Set<string>, unpublished: object[], unreadable: object[] }} found
   */
  async function unavailableArchiveEntries({ listed, unpublished, unreadable }) {
    const entries = await Promise.all(unpublished
      .filter((failure) => !listed.has(failure.sessionId))
      .map(async (failure) => {
        const closingRoot = storePaths.closingSessionPaths(failure.sessionId).sessionRoot;
        return unavailableArchiveEntry({
          sessionId: failure.sessionId,
          sessionRoot: await pathExists(closingRoot) ? closingRoot : storePaths.paths(failure.sessionId).sessionRoot,
          unavailable: {
            code: failure.code,
            detail: failure.error,
            message: "This session was archived, but Vibe64 could not pack it into History. Its files are kept where " +
              "they are, and History tries again shortly. If this stays, ask your Vibe64 administrator to " +
              "check them with the recovery details."
          }
        });
      }));
    for (const record of unreadable) {
      if (listed.has(record.sessionId)) continue;
      entries.push(unavailableArchiveEntry({
        archivePath: record.archivePath,
        sessionId: record.sessionId,
        unavailable: {
          code: "vibe64_session_archive_record_unreadable",
          detail: record.error,
          message: "This archived session's History record cannot be read, so it cannot be opened. Its archive is " +
            "kept unchanged; ask your Vibe64 administrator to restore the record from a verified backup with the " +
            "recovery details."
        }
      }));
    }
    return entries;
  }

  async function listSessions(options = {}) {
    const {
      archivedRecords,
      unarchivedRecords
    } = await sessionRecordsForList(options);
    const sessionIds = [
      ...unarchivedRecords.map((record) => record.sessionId),
      ...archivedRecords.map((record) => record.sessionId)
    ].sort((left, right) => left.localeCompare(right));
    return Promise.all(sessionIds.map((entrySessionId) => sessionRecords.readSession(entrySessionId)));
  }

  /**
   * @param {object} [options] the list's statuses; `includeUnavailable` adds the archived sessions it cannot show as
   *   usable (unavailableArchiveEntries), each with its `unavailable` reason.
   */
  async function listSessionSummaries({ includeUnavailable = false, ...options } = {}) {
    const {
      archivedRecords,
      unarchivedRecords,
      unavailableRecords
    } = await sessionRecordsForList(options);
    const unarchivedSummaries = await Promise.all(unarchivedRecords.map((record) => (
      sessionRecords.readSessionSummary(record.sessionId)
    )));
    return [
      ...unarchivedSummaries,
      ...archivedRecords.map(record => {
        const summary = archiveRecords.sessionArchiveSummary(record);
        learningSessionBinding(summary.metadata, state.admittedLearningScope, summary.sessionId);
        return summary;
      }),
      ...(includeUnavailable ? unavailableRecords : [])
    ].sort((left, right) => toText(left.sessionId).localeCompare(toText(right.sessionId)));
  }

  /**
   * Summaries (status and metadata, no agent runs or background tasks) of the
   * sessions renewal and session limits consider.
   */
  async function listSessionsForRenewal() {
    const sessions = await Promise.all(
      (await readUnarchivedSessionRecords())
        .filter(({ status }) => [
          VIBE64_SESSION_STATUS.ARCHIVED,
          VIBE64_SESSION_STATUS.ACTIVE,
          VIBE64_SESSION_STATUS.BLOCKED,
          VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING,
          VIBE64_SESSION_STATUS.RENEWAL_PENDING,
          VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
        ].includes(status))
        .map(({ sessionId }) => sessionRecords.readSessionSummaryForRenewalList(sessionId))
    );
    return sessions.filter((session) => (
      [
        VIBE64_SESSION_STATUS.ACTIVE,
        VIBE64_SESSION_STATUS.BLOCKED,
        VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
      ].includes(session.status) ||
      sessionIsUnfinishedRenewalRecord(session)
    ));
  }

  return Object.freeze({
    listSessionSummaries,
    listSessions,
    listSessionsForRenewal,
    recoverSessionArchives
  });
}

export {
  createSessionListing
};
