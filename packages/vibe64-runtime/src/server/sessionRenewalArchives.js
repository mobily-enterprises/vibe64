import { constants, createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { rmBeneath, withFolderBeneath, writeFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { assertRenewalId } from "./sessionRenewalIds.js";
import { writeJsonFile } from "./sessionFiles.js";
import { readVibe64CurrentSessionAlias } from "./currentSessionAlias.js";
import {
  assertValidVibe64SessionId,
  RENEWAL_ARCHIVE_RESET_METADATA_NAMES,
  RENEWAL_ARCHIVE_SELECTION_METADATA,
  RENEWAL_ARCHIVE_SELECTION_NONE,
  renewalArchiveMetadata,
  unknownSessionError,
  VIBE64_SESSION_STATUS
} from "./sessionRecordRules.js";
import {
  ARCHIVE_EXECUTIONS,
  archiveCommandError,
  buildingRenewalArchiveRoot,
  metadataFilePath,
  preparedRenewalArchiveRoot,
  publishingRenewalArchiveRoot,
  removeSessionFile,
  runCommand,
  sessionArchiveMetadataPath,
  sessionArchivePath,
  sessionArchiveRecordExists,
  writeSessionFile
} from "./sessionStoreLayout.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { archiveBytes } from "@local/vibe64-execution/server/archiveProgress";

// A session's state is the session's to change while its renewal archive copies it: every folder is opened as itself
// through the folder holding it, never through a link or a folder swapped for one (filesBeneath, links: "none"), and
// a link is copied as a link, as fs.cp copies it, never followed. The archive's own changes to the copy go through
// filesBeneath too, so a link the copy holds is never written through.
const SESSION_STATE = Object.freeze({ links: "none", area: "the session's state" });
// Never through a link, and never waiting on a FIFO.
const STATE_FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** A link of the session's state as a link at `into`: a relative target becomes the absolute path it named, as fs.cp does. */
async function copyStateLink(linkPath, sourceFolder, into) {
  const target = await readlink(linkPath);
  await symlink(path.isAbsolute(target) ? target : path.resolve(sourceFolder, target), into);
}

/** One file of the session's state, opened through its open folder, copied to `into` with its mode. */
async function copyStateFile(at, name, sourceFolder, into) {
  const handle = await open(at(name), STATE_FILE_FLAGS).catch((error) => {
    // Swapped for a link since it was listed: copied as the link it is now.
    if (error?.code === "ELOOP") return null;
    throw error;
  });
  if (!handle) return copyStateLink(at(name), sourceFolder, into);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw vibe64Error(
        `The renewal archive cannot copy ${name}, which is neither a file, a folder nor a link.`,
        "vibe64_session_renewal_archive_entry_unsupported",
        { params: { name } }
      );
    }
    await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), createWriteStream(into, { flags: "wx" }));
    await chmod(into, info.mode & 0o7777);
  } finally {
    await handle.close();
  }
}

/**
 * Copies the folder at `relative` below the session root `root` to `into`, as fs.cp's recursive copy would, except
 * the entries `skip` names (their path below the root): folders and files opened through the folder holding them,
 * links copied as links.
 */
async function copySessionState(root, relative, into, skip) {
  await withFolderBeneath(root, relative, async ({ at, handle }) => {
    const sourceFolder = path.join(root, relative);
    await mkdir(into);
    for (const entry of await readdir(at(), { withFileTypes: true })) {
      const below = relative ? `${relative}/${entry.name}` : entry.name;
      if (skip(below)) continue;
      const target = path.join(into, entry.name);
      if (entry.isSymbolicLink()) {
        await copyStateLink(at(entry.name), sourceFolder, target);
      } else if (entry.isDirectory()) {
        await copySessionState(root, below, target, skip).catch(async (error) => {
          // Swapped for a link since it was listed: copied as the link it is now.
          if (error?.code !== "vibe64_path_link") throw error;
          await copyStateLink(at(entry.name), sourceFolder, target);
        });
      } else {
        await copyStateFile(at, entry.name, sourceFolder, target);
      }
    }
    await chmod(into, (await handle.stat()).mode & 0o7777);
  }, SESSION_STATE);
}

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionStoreLocks} SessionStoreLocks */
/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./types.js").SessionArchiveRecords} SessionArchiveRecords */
/** @typedef {import("./types.js").SessionArchiveAccess} SessionArchiveAccess */
/** @typedef {import("./types.js").SessionArchivePublishing} SessionArchivePublishing */

/**
 * The archive side of a renewal: prepares, commits, finalizes and restores
 * the archive of the renewed session.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionStoreLocks} dependencies.locks
 * @param {SessionRecordFiles} dependencies.recordFiles
 * @param {SessionArchiveRecords} dependencies.archiveRecords
 * @param {SessionArchiveAccess} dependencies.archiveAccess
 * @param {SessionArchivePublishing} dependencies.archivePublishing
 */
function createSessionRenewalArchives({
  state,
  storePaths,
  locks,
  recordFiles,
  archiveRecords,
  archiveAccess,
  archivePublishing
}) {
  function assertRenewalArchiveOwnership({
    metadata = {},
    renewalId = "",
    selectionMarkerRequired = true,
    sessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    if (
      toText(metadata.renewal_id) !== normalizedRenewalId ||
      toText(metadata.renewed_to) !== normalizedSuccessorSessionId
    ) {
      throw vibe64Error(
        `Renewal predecessor does not belong to renewal ${normalizedRenewalId}: ${normalizedSessionId}`,
        "vibe64_session_renewal_predecessor_mismatch",
        { params: { renewalId: normalizedRenewalId, sessionId: normalizedSessionId } }
      );
    }
    const selectedBeforeArchive = toText(metadata[RENEWAL_ARCHIVE_SELECTION_METADATA]);
    if (
      (selectionMarkerRequired || selectedBeforeArchive) &&
      ![normalizedSessionId, RENEWAL_ARCHIVE_SELECTION_NONE].includes(selectedBeforeArchive)
    ) {
      throw vibe64Error(
        `Renewal predecessor has no exact archive-selection marker: ${normalizedSessionId}`,
        "vibe64_session_renewal_archive_marker_invalid"
      );
    }
    return {
      renewalId: normalizedRenewalId,
      selectedBeforeArchive,
      sessionId: normalizedSessionId,
      successorSessionId: normalizedSuccessorSessionId
    };
  }

  async function readPublishedRenewalArchive({
    renewalId = "",
    sessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    if (!await sessionArchiveRecordExists(storePaths.paths(), normalizedSessionId)) {
      return null;
    }
    const archiveRecord = await archiveRecords.readSessionArchiveRecord(normalizedSessionId);
    if (!archiveRecord) {
      throw vibe64Error(
        `Renewal predecessor has a partially published archive: ${normalizedSessionId}`,
        "vibe64_session_renewal_archive_partially_published",
        { params: { sessionId: normalizedSessionId } }
      );
    }
    if (
      toText(archiveRecord.index?.metadata?.renewal_id) !== assertRenewalId(renewalId) ||
      toText(archiveRecord.index?.metadata?.renewed_to) !== assertValidVibe64SessionId(successorSessionId)
    ) {
      throw vibe64Error(
        `Published predecessor archive belongs to another renewal: ${normalizedSessionId}`,
        "vibe64_session_renewal_published_archive_mismatch",
        { params: { sessionId: normalizedSessionId } }
      );
    }
    return archiveRecord;
  }

  async function requirePreparedRenewalArchive({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    const archiveRecord = await archiveRecords.readPreparedRenewalArchive(normalizedSourceSessionId);
    if (!archiveRecord) {
      throw vibe64Error(
        `Renewal predecessor has no prepared archive: ${normalizedSourceSessionId}`,
        "vibe64_session_renewal_prepared_archive_required",
        { params: { sessionId: normalizedSourceSessionId } }
      );
    }
    await archiveRecords.validateSessionArchive(archiveRecord.archivePath);
    if (
      toText(archiveRecord.index?.metadata?.renewal_id) !== normalizedRenewalId ||
      toText(archiveRecord.index?.metadata?.renewed_to) !== normalizedSuccessorSessionId
    ) {
      throw vibe64Error(
        `Prepared predecessor archive belongs to another renewal: ${normalizedSourceSessionId}`,
        "vibe64_session_renewal_prepared_archive_mismatch",
        { params: { sessionId: normalizedSourceSessionId } }
      );
    }
    return archiveRecord;
  }

  async function prepareRenewalArchiveExclusive({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    await recordFiles.assertSessionNotPinned(normalizedSourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    const rootPaths = storePaths.paths();
    if (await sessionArchiveRecordExists(rootPaths, normalizedSourceSessionId)) {
      throw vibe64Error(
        `Renewal predecessor was published before its durable commit: ${normalizedSourceSessionId}`,
        "vibe64_session_renewal_archive_published_early",
        { params: { sessionId: normalizedSourceSessionId } }
      );
    }
    const buildRoot = buildingRenewalArchiveRoot(rootPaths, normalizedSourceSessionId);
    await removeTree(buildRoot);
    const existing = await archiveRecords.readPreparedRenewalArchive(normalizedSourceSessionId);
    if (existing) {
      return requirePreparedRenewalArchive({
        renewalId: normalizedRenewalId,
        sourceSessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      });
    }

    const sourcePaths = storePaths.paths(normalizedSourceSessionId);
    const successorPaths = storePaths.paths(normalizedSuccessorSessionId);
    const [sourceStatus, sourceMetadata, successorStatus, successorMetadata] = await Promise.all([
      recordFiles.readStatusFromPaths(sourcePaths),
      recordFiles.readMetadataFromPaths(sourcePaths),
      recordFiles.readStatusFromPaths(successorPaths),
      recordFiles.readMetadataFromPaths(successorPaths)
    ]);
    if (
      sourceStatus !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
      toText(sourceMetadata.renewal_quiesced_id) !== normalizedRenewalId ||
      successorStatus !== VIBE64_SESSION_STATUS.RENEWAL_PENDING ||
      toText(successorMetadata.renewal_id) !== normalizedRenewalId ||
      toText(successorMetadata.renewed_from) !== normalizedSourceSessionId
    ) {
      // Statuses are read from files a session can write: the refusal names the ones it needs, never theirs.
      throw vibe64Error(
        `A renewal archive is prepared only from a ${VIBE64_SESSION_STATUS.RENEWAL_QUIESCED} session whose ` +
          `${VIBE64_SESSION_STATUS.RENEWAL_PENDING} successor belongs to this renewal.`,
        "vibe64_session_renewal_archive_status_pair_invalid",
        {
          params: {
            expectedSourceStatus: VIBE64_SESSION_STATUS.RENEWAL_QUIESCED,
            expectedSuccessorStatus: VIBE64_SESSION_STATUS.RENEWAL_PENDING
          }
        }
      );
    }
    const selectedSessionId = rootPaths.currentSessionAliasPath
      ? await readVibe64CurrentSessionAlias({
        aliasPath: rootPaths.currentSessionAliasPath
      })
      : "";
    const selectedBeforeArchive = selectedSessionId === normalizedSourceSessionId
      ? normalizedSourceSessionId
      : RENEWAL_ARCHIVE_SELECTION_NONE;
    const preparedRoot = preparedRenewalArchiveRoot(rootPaths, normalizedSourceSessionId);
    const snapshotRoot = path.join(buildRoot, normalizedSourceSessionId);
    const stagedArchivePath = path.join(buildRoot, `${normalizedSourceSessionId}.tar.gz`);
    const stagedMetadataPath = path.join(buildRoot, `${normalizedSourceSessionId}.json`);
    const finalArchivePath = sessionArchivePath(rootPaths, normalizedSourceSessionId);
    const finalMetadataPath = sessionArchiveMetadataPath(rootPaths, normalizedSourceSessionId);
    const archivedAt = state.now().toISOString();
    try {
      await mkdir(buildRoot, { recursive: true });
      const dropZone = path.relative(sourcePaths.sessionRoot, sourcePaths.dropZoneRoot).split(path.sep).join("/");
      await copySessionState(sourcePaths.sessionRoot, "", snapshotRoot, (below) => below === dropZone);
      const snapshotPaths = storePaths.pathsForSessionRoot(normalizedSourceSessionId, snapshotRoot);
      const inSnapshot = (filePath) => path.relative(snapshotRoot, filePath).split(path.sep).join("/");
      await Promise.all(RENEWAL_ARCHIVE_RESET_METADATA_NAMES.map((name) => (
        rmBeneath(snapshotRoot, inSnapshot(metadataFilePath(snapshotPaths, name)), { ...SESSION_STATE, force: true })
      )));
      await Promise.all([
        ...Object.entries(renewalArchiveMetadata(successorMetadata, {
          archivedAt,
          renewalId: normalizedRenewalId,
          selectedBeforeArchive,
          successorSessionId: normalizedSuccessorSessionId
        })).map(([name, value]) => (
          writeFileBeneath(snapshotRoot, inSnapshot(metadataFilePath(snapshotPaths, name)), `${value}\n`, SESSION_STATE)
        )),
        writeFileBeneath(snapshotRoot, inSnapshot(snapshotPaths.statusPath), `${VIBE64_SESSION_STATUS.ARCHIVED}\n`, SESSION_STATE)
      ]);
      const summary = await recordFiles.readSessionSummaryFromPaths(snapshotPaths);
      const metadataRecord = archiveRecords.sessionArchiveMetadataRecord({
        archivePath: finalArchivePath,
        archivedAt,
        metadataPath: finalMetadataPath,
        sessionId: normalizedSourceSessionId,
        summary
      });
      const tarResult = await runCommand("tar", [
        "-czf",
        stagedArchivePath,
        "-C",
        buildRoot,
        normalizedSourceSessionId
      ], {
        allowedRoots: [buildRoot],
        bytes: await archiveBytes(snapshotRoot),
        cwd: state.normalizedProjectContextRoot,
        execution: ARCHIVE_EXECUTIONS.write,
        timers: state.archiveTimers,
        watch: stagedArchivePath
      });
      if (!tarResult.ok) {
        throw archiveCommandError(
          tarResult,
          `Cannot prepare renewal archive ${normalizedSourceSessionId}: ${tarResult.output}`,
          "vibe64_session_renewal_archive_write_failed"
        );
      }
      await archiveRecords.validateSessionArchive(stagedArchivePath);
      await writeJsonFile(stagedMetadataPath, metadataRecord);
      await removeTree(snapshotRoot);
      await mkdir(path.dirname(preparedRoot), { recursive: true });
      await rename(buildRoot, preparedRoot);
      return requirePreparedRenewalArchive({
        renewalId: normalizedRenewalId,
        sourceSessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      });
    } finally {
      await removeTree(buildRoot);
    }
  }

  async function detachRenewedSessionForArchive(options = {}) {
    return locks.runSessionArchiveExclusive(
      options.sourceSessionId,
      async () => {
        const sourcePaths = storePaths.paths(options.sourceSessionId);
        const mutationKey = sourcePaths.sessionRoot;
        const mutationContext = state.sessionMutationContext.getStore();
        if (
          mutationContext?.key === mutationKey &&
          mutationContext.participant?.active === true
        ) {
          throw vibe64Error(
            `Cannot prepare renewal archive during an active mutation: ${sourcePaths.sessionId}`,
            "vibe64_session_renewal_archive_during_mutation",
            { params: { sessionId: sourcePaths.sessionId } }
          );
        }
        return locks.withQueuedSessionLock(mutationKey, sourcePaths, "mutation", {
          timeoutMessage: `Timed out waiting to prepare renewed Vibe64 session: ${sourcePaths.sessionId}`,
          timeoutCode: "vibe64_session_mutation_lock_timeout"
        }, async () => {
          const archiveRecord = await prepareRenewalArchiveExclusive(options);
          return {
            archiveRecord,
            detached: false,
            prepared: true,
            published: false,
            renewalId: assertRenewalId(options.renewalId),
            sessionId: sourcePaths.sessionId,
            successorSessionId: assertValidVibe64SessionId(options.successorSessionId)
          };
        });
      }
    );
  }

  async function prepareRenewalSessionArchive(options = {}) {
    const prepared = await detachRenewedSessionForArchive(options);
    return prepared.archiveRecord;
  }

  async function restoreRenewalClosingSession({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    return locks.runSessionArchiveExclusive(normalizedSourceSessionId, async () => {
      const activePaths = storePaths.paths(normalizedSourceSessionId);
      const closingPaths = storePaths.closingSessionPaths(normalizedSourceSessionId);
      return locks.withQueuedSessionLock(activePaths.sessionRoot, activePaths, "mutation", {
        timeoutMessage: `Timed out waiting to restore renewed Vibe64 session: ${normalizedSourceSessionId}`,
        timeoutCode: "vibe64_session_mutation_lock_timeout"
      }, async () => {
        const [activeExists, closingExists] = await Promise.all([
          pathExists(activePaths.manifestPath),
          pathExists(closingPaths.manifestPath)
        ]);
        if (activeExists && closingExists) {
          throw vibe64Error(
            `Vibe64 session exists in both active and closing state: ${normalizedSourceSessionId}`,
            "vibe64_session_closing_state_conflict",
            { params: { sessionId: normalizedSourceSessionId } }
          );
        }
        if (
          closingExists ||
          await sessionArchiveRecordExists(storePaths.paths(), normalizedSourceSessionId)
        ) {
          throw vibe64Error(
            `A committed predecessor archive cannot be restored: ${normalizedSourceSessionId}`,
            "vibe64_session_renewal_archive_published",
            { params: { sessionId: normalizedSourceSessionId } }
          );
        }
        if (!activeExists) {
          throw unknownSessionError(normalizedSourceSessionId);
        }
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(activePaths),
          recordFiles.readMetadataFromPaths(activePaths)
        ]);
        if (
          status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
          toText(metadata.renewal_quiesced_id) !== normalizedRenewalId
        ) {
          throw vibe64Error(
            `Renewal predecessor ${normalizedSourceSessionId} is restored only while it is ${VIBE64_SESSION_STATUS.RENEWAL_QUIESCED} for this renewal.`,
            "vibe64_session_renewal_archive_status_invalid",
            { params: { expectedStatus: VIBE64_SESSION_STATUS.RENEWAL_QUIESCED, sessionId: normalizedSourceSessionId } }
          );
        }
        let selectedBeforeArchive = RENEWAL_ARCHIVE_SELECTION_NONE;
        const prepared = await archiveRecords.readPreparedRenewalArchive(normalizedSourceSessionId);
        if (prepared) {
          selectedBeforeArchive = await archiveAccess.withPreparedRenewalSession(
            normalizedSourceSessionId,
            (preparedSession) => assertRenewalArchiveOwnership({
              metadata: preparedSession.metadata,
              renewalId: normalizedRenewalId,
              sessionId: normalizedSourceSessionId,
              successorSessionId: normalizedSuccessorSessionId
            }).selectedBeforeArchive
          );
          await removeTree(preparedRenewalArchiveRoot(storePaths.paths(), normalizedSourceSessionId));
        }
        return {
          renewalId: normalizedRenewalId,
          restored: Boolean(prepared),
          selectedBeforeArchive,
          sessionId: normalizedSourceSessionId,
          status,
          successorSessionId: normalizedSuccessorSessionId
        };
      });
    });
  }

  async function commitRenewalArchive({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    return locks.runSessionArchiveExclusive(normalizedSourceSessionId, async () => {
      const rootPaths = storePaths.paths();
      const finalArchivePath = sessionArchivePath(rootPaths, normalizedSourceSessionId);
      const finalMetadataPath = sessionArchiveMetadataPath(rootPaths, normalizedSourceSessionId);
      const publishingRoot = publishingRenewalArchiveRoot(
        rootPaths,
        normalizedSourceSessionId
      );
      await removeTree(publishingRoot);
      const [initialArchiveExists, initialMetadataExists] = await Promise.all([
        pathExists(finalArchivePath),
        pathExists(finalMetadataPath)
      ]);
      const prepared = await requirePreparedRenewalArchive({
        renewalId: normalizedRenewalId,
        sourceSessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      });
      const preparedSession = await archiveAccess.withPreparedRenewalSession(
        normalizedSourceSessionId,
        (session) => session
      );
      const ownership = assertRenewalArchiveOwnership({
        metadata: preparedSession.metadata,
        renewalId: normalizedRenewalId,
        sessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      });
      const activePaths = storePaths.paths(normalizedSourceSessionId);
      const closingPaths = storePaths.closingSessionPaths(normalizedSourceSessionId);
      return locks.withQueuedSessionLock(activePaths.sessionRoot, activePaths, "mutation", {
        timeoutMessage: `Timed out waiting to commit renewed Vibe64 session: ${normalizedSourceSessionId}`,
        timeoutCode: "vibe64_session_mutation_lock_timeout"
      }, async () => {
        const [activeExists, closingExists] = await Promise.all([
          pathExists(activePaths.manifestPath),
          pathExists(closingPaths.manifestPath)
        ]);
        if (activeExists && closingExists) {
          throw vibe64Error(
            `Vibe64 session exists in both active and archiving state: ${normalizedSourceSessionId}`,
            "vibe64_session_archive_state_conflict",
            { params: { sessionId: normalizedSourceSessionId } }
          );
        }
        if (activeExists) {
          const [status, metadata] = await Promise.all([
            recordFiles.readStatusFromPaths(activePaths),
            recordFiles.readMetadataFromPaths(activePaths)
          ]);
          if (
            status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
            toText(metadata.renewal_quiesced_id) !== normalizedRenewalId
          ) {
            throw vibe64Error(
              `Renewal predecessor ${normalizedSourceSessionId} is committed only while it is ${VIBE64_SESSION_STATUS.RENEWAL_QUIESCED} for this renewal.`,
              "vibe64_session_renewal_archive_commit_status_invalid",
              { params: { expectedStatus: VIBE64_SESSION_STATUS.RENEWAL_QUIESCED, sessionId: normalizedSourceSessionId } }
            );
          }
          await archivePublishing.moveActiveSessionToClosing(activePaths, closingPaths);
          await state.renewalArchiveCommitStep({
            renewalId: normalizedRenewalId,
            sessionId: normalizedSourceSessionId,
            step: "closing-renamed"
          });
        } else if (!closingExists) {
          throw unknownSessionError(normalizedSourceSessionId);
        }

        const [closingStatus, closingMetadata] = await Promise.all([
          recordFiles.readStatusFromPaths(closingPaths),
          recordFiles.readMetadataFromPaths(closingPaths)
        ]);
        if (closingStatus === VIBE64_SESSION_STATUS.RENEWAL_QUIESCED) {
          if (
            toText(closingMetadata.renewal_quiesced_id) !==
              normalizedRenewalId
          ) {
            throw vibe64Error(
              `Renewal predecessor closing ownership is invalid: ${normalizedSourceSessionId}`,
              "vibe64_session_renewal_closing_owner_invalid",
              { params: { sessionId: normalizedSourceSessionId } }
            );
          }
          for (const name of RENEWAL_ARCHIVE_RESET_METADATA_NAMES) {
            await removeSessionFile(closingPaths.sessionRoot, metadataFilePath(closingPaths, name));
          }
          for (const [name, value] of Object.entries(renewalArchiveMetadata(preparedSession.metadata, {
            archivedAt: toText(preparedSession.metadata.renewal_archived_at),
            renewalId: normalizedRenewalId,
            selectedBeforeArchive: ownership.selectedBeforeArchive,
            successorSessionId: normalizedSuccessorSessionId
          }))) {
            await writeSessionFile(closingPaths.sessionRoot, metadataFilePath(closingPaths, name), `${value}\n`);
            await state.renewalArchiveCommitStep({
              metadataName: name,
              renewalId: normalizedRenewalId,
              sessionId: normalizedSourceSessionId,
              step: "closing-metadata-written"
            });
          }
          await writeSessionFile(
            closingPaths.sessionRoot,
            closingPaths.statusPath,
            `${VIBE64_SESSION_STATUS.ARCHIVED}\n`
          );
          await state.renewalArchiveCommitStep({
            renewalId: normalizedRenewalId,
            sessionId: normalizedSourceSessionId,
            step: "closing-status-written"
          });
        } else if (closingStatus === VIBE64_SESSION_STATUS.ARCHIVED) {
          assertRenewalArchiveOwnership({
            metadata: closingMetadata,
            renewalId: normalizedRenewalId,
            sessionId: normalizedSourceSessionId,
            successorSessionId: normalizedSuccessorSessionId
          });
        } else {
          throw vibe64Error(
            `Renewal predecessor closing status is invalid: ${normalizedSourceSessionId}`,
            "vibe64_session_renewal_closing_status_invalid",
            { params: { sessionId: normalizedSourceSessionId } }
          );
        }

        const archiveExists = initialArchiveExists || await pathExists(finalArchivePath);
        const metadataExists = initialMetadataExists || await pathExists(finalMetadataPath);
        if (archiveExists && metadataExists) {
          const published = await readPublishedRenewalArchive({
            renewalId: normalizedRenewalId,
            sessionId: normalizedSourceSessionId,
            successorSessionId: normalizedSuccessorSessionId
          });
          await archiveRecords.validateSessionArchive(published.archivePath);
          return published;
        }
        if (archiveExists || metadataExists) {
          await Promise.all([
            rm(finalArchivePath, { force: true }),
            rm(finalMetadataPath, { force: true })
          ]);
        }
        await mkdir(path.dirname(finalArchivePath), { recursive: true });
        const stagedArchivePath = path.join(
          publishingRoot,
          `${normalizedSourceSessionId}.tar.gz`
        );
        const stagedMetadataPath = path.join(
          publishingRoot,
          `${normalizedSourceSessionId}.json`
        );
        await mkdir(publishingRoot, { recursive: true });
        try {
          await copyFile(prepared.archivePath, stagedArchivePath);
          await copyFile(prepared.metadataPath, stagedMetadataPath);
          await archiveRecords.validateSessionArchive(stagedArchivePath);
          await rename(stagedArchivePath, finalArchivePath);
          await rename(stagedMetadataPath, finalMetadataPath);
        } finally {
          await removeTree(publishingRoot);
        }
        const committed = await readPublishedRenewalArchive({
          renewalId: normalizedRenewalId,
          sessionId: normalizedSourceSessionId,
          successorSessionId: normalizedSuccessorSessionId
        });
        await archiveRecords.validateSessionArchive(committed.archivePath);
        return committed;
      });
    });
  }

  async function finalizeRenewalArchiveCommit({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    const published = await readPublishedRenewalArchive({
      renewalId: normalizedRenewalId,
      sessionId: normalizedSourceSessionId,
      successorSessionId: normalizedSuccessorSessionId
    });
    if (!published) {
      throw vibe64Error(
        `Renewal predecessor has no published archive: ${normalizedSourceSessionId}`,
        "vibe64_session_renewal_archive_required",
        { params: { sessionId: normalizedSourceSessionId } }
      );
    }
    const finalized = await locks.runSessionArchiveExclusive(
      normalizedSourceSessionId,
      () => archivePublishing.publishSessionArchiveExclusive(normalizedSourceSessionId)
    );
    await removeTree(preparedRenewalArchiveRoot(storePaths.paths(), normalizedSourceSessionId));
    return finalized;
  }

  return Object.freeze({
    assertRenewalArchiveOwnership,
    commitRenewalArchive,
    detachRenewedSessionForArchive,
    finalizeRenewalArchiveCommit,
    prepareRenewalSessionArchive,
    restoreRenewalClosingSession
  });
}

export {
  createSessionRenewalArchives
};
