import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isMissingPathError, pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import {
  assertNormalSessionIsReadable,
  assertValidVibe64SessionId,
  unknownSessionError,
  VIBE64_SESSION_STATUS
} from "./sessionRecordRules.js";
import {
  ARCHIVE_EXECUTIONS,
  archiveCommandError,
  artifactFilePath,
  assertSafeArtifactPath,
  readDirectoryEntries,
  runCommand
} from "./sessionStoreLayout.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { archiveBytes } from "@local/vibe64-execution/server/archiveProgress";

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionStoreLocks} SessionStoreLocks */
/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./types.js").SessionArchiveRecords} SessionArchiveRecords */

/**
 * The folders of a session that a read may leave packed in its archive. A read names the ones it reads; the
 * session's own records (session.json, status, metadata) and anything else always come out.
 */
const SESSION_ARCHIVE_PARTS = Object.freeze(["agent-runs", "artifacts", "background-tasks", "conversation-log", "conversations"]);
const ATTACHMENT_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

/**
 * tar's arguments that leave out every part `parts` does not name, or none without `parts` (the whole session). An
 * archive names its session folder with or without a leading "./"; an excluded folder leaves out all it holds.
 * @param {string} sessionId
 * @param {string[] | undefined} parts
 */
function archivePartExclusions(sessionId, parts) {
  if (!parts) return [];
  const unknown = parts.filter((part) => !SESSION_ARCHIVE_PARTS.includes(part));
  if (unknown.length) throw new TypeError(`Unknown session archive part: ${unknown.join(", ")}`);
  return SESSION_ARCHIVE_PARTS.filter((part) => !parts.includes(part))
    .flatMap((part) => [`--exclude=${sessionId}/${part}`, `--exclude=./${sessionId}/${part}`]);
}

/** An archive listing's entries, each without a leading "./"; a folder's ends with "/". @param {string[]} members */
function archiveEntries(members) {
  return new Set(members.map((member) => member.replace(/^\.\//u, "")));
}

/**
 * Whether attachment expiry has anything to do in an archive, from its listing: a payload to remove, or an entry it
 * would refuse (one not a folder where a folder belongs, or not an attachment's), which only extraction reports.
 * @param {Set<string>} entries
 * @param {string} sessionId
 */
function attachmentsToExpire(entries, sessionId) {
  const root = `${sessionId}/artifacts/attachments/`;
  if (entries.has(`${sessionId}/artifacts`) || entries.has(`${sessionId}/artifacts/attachments`)) return true;
  for (const entry of entries) {
    if (!entry.startsWith(root) || entry === root) continue;
    const [id, name] = entry.slice(root.length).split("/");
    if (!ATTACHMENT_ID_PATTERN.test(id) || name === undefined || name === "file") return true;
  }
  return false;
}

/**
 * Whether artifact expiry has anything to do in an archive, from its listing: one of the paths, a folder at one, or
 * something not a folder on the way to one.
 * @param {Set<string>} entries
 * @param {string} sessionId
 * @param {string[]} relativePaths
 */
function artifactsToExpire(entries, sessionId, relativePaths) {
  return relativePaths.some((relativePath) => {
    const segments = relativePath.split("/");
    return entries.has(`${sessionId}/artifacts/${relativePath}/`) || segments.some((_segment, index) => (
      entries.has(`${sessionId}/artifacts/${segments.slice(0, index + 1).join("/")}`)
    ));
  });
}

/**
 * Opens archived sessions: extracts an archive for a read or a change,
 * republishes it, prunes its artifacts and attachments, and resolves the
 * readable paths of open and archived sessions.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionStoreLocks} dependencies.locks
 * @param {SessionRecordFiles} dependencies.recordFiles
 * @param {SessionArchiveRecords} dependencies.archiveRecords
 */
function createSessionArchiveAccess({
  state,
  storePaths,
  locks,
  recordFiles,
  archiveRecords
}) {
  /**
   * Runs `operation` on the session extracted from its archive, then removes the extraction. `options.parts` names
   * the session folders it reads (SESSION_ARCHIVE_PARTS), and only those of them come out; without it, all of them.
   * @param {object} record
   * @param {(sessionPaths: object, record: object) => Promise<any>} operation
   * @param {{ temporaryRoot?: string, parts?: string[] }} [options]
   */
  async function withExtractedSessionArchive(record, operation, options = {}) {
    const { temporaryRoot = "", parts } = options;
    const exclusions = archivePartExclusions(record.sessionId, parts);
    const extractionRoot = path.join(
      temporaryRoot || path.join(storePaths.paths().sessionsRoot, ".archive-read"),
      `${record.sessionId}-${randomUUID()}`
    );
    const extractedSessionRoot = path.join(extractionRoot, record.sessionId);
    try {
      await mkdir(extractionRoot, {
        recursive: true
      });
      const extractResult = await runCommand("tar", [
        "-xzf",
        record.archivePath,
        ...exclusions,
        "-C",
        extractionRoot
      ], {
        allowedRoots: [
          extractionRoot,
          path.dirname(record.archivePath)
        ],
        cwd: state.normalizedProjectContextRoot,
        execution: ARCHIVE_EXECUTIONS.read,
        sizedBy: record.archivePath
      });
      if (!extractResult.ok) {
        throw archiveCommandError(
          extractResult,
          `Cannot read Vibe64 session archive ${record.archivePath}: ${extractResult.output}`,
          "vibe64_session_archive_read_failed"
        );
      }
      const sessionPaths = storePaths.pathsForSessionRoot(record.sessionId, extractedSessionRoot);
      if (!await pathExists(sessionPaths.manifestPath)) {
        throw vibe64Error(
          `Vibe64 session archive does not contain session ${record.sessionId}.`,
          "vibe64_session_archive_missing_session"
        );
      }
      return await operation(sessionPaths, record);
    } finally {
      await removeTree(extractionRoot);
    }
  }

  async function readUnarchivedSessionIfPresent(sessionId, operation) {
    for (const sessionPaths of [
      storePaths.paths(sessionId),
      storePaths.closingSessionPaths(sessionId)
    ]) {
      if (!await pathExists(sessionPaths.manifestPath)) {
        continue;
      }
      try {
        const value = await operation(sessionPaths, null);
        if (await pathExists(sessionPaths.manifestPath)) {
          return {
            found: true,
            value
          };
        }
      } catch (error) {
        // Closing only renames the tree; its contents do not change. Retry at
        // the next location only when the manifest moved during this read.
        if (await pathExists(sessionPaths.manifestPath)) {
          throw error;
        }
      }
    }
    return {
      found: false
    };
  }

  /**
   * @param {string} sessionId
   * @param {(sessionPaths: object, archiveRecord: object | null) => Promise<any>} operation
   * @param {{ parts?: string[] }} [options] `parts`: the session folders the operation reads (SESSION_ARCHIVE_PARTS),
   *   all that an archived session's read extracts besides its own records; without it, the whole session
   */
  async function withReadableSessionPathsForRenewal(sessionId, operation, options = {}) {
    const read = async (sessionPaths, archiveRecord) => {
      await recordFiles.assertStoredLearningScope(sessionPaths);
      return operation(sessionPaths, archiveRecord);
    };
    const activePaths = storePaths.paths(sessionId);
    const unarchivedRead = await readUnarchivedSessionIfPresent(sessionId, read);
    if (unarchivedRead.found) {
      return unarchivedRead.value;
    }
    const publishedArchive = await archiveRecords.readSessionArchiveRecord(sessionId);
    if (publishedArchive) {
      return withExtractedSessionArchive(publishedArchive, read, { parts: options.parts });
    }
    throw unknownSessionError(activePaths.sessionId);
  }

  async function withPublishedRenewalSession(sessionId, operation) {
    if (typeof operation !== "function") {
      throw new TypeError("Published renewal session work requires an operation.");
    }
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    const archiveRecord = await archiveRecords.readSessionArchiveRecord(normalizedSessionId);
    if (!archiveRecord) {
      throw vibe64Error(
        `Renewal predecessor has no published archive: ${normalizedSessionId}`,
        "vibe64_session_renewal_archive_required",
        { params: { sessionId: normalizedSessionId } }
      );
    }
    return withExtractedSessionArchive(archiveRecord, async (sessionPaths, record) => {
      const session = await recordFiles.readSessionFromPaths(sessionPaths, record);
      return operation({
        ...session,
        artifactsRoot: sessionPaths.artifactsRoot,
        sessionRoot: sessionPaths.sessionRoot
      });
    });
  }

  /**
   * @param {string} sessionId
   * @param {(session: object, changes: object) => Promise<any>} operation
   * @param {{ beforeWork?: Function, unchanged?: (entries: Set<string>) => any }} [options] `unchanged`: what to
   *   answer, from the archive's listing, when the operation has nothing to do there (undefined when it has), so the
   *   archive is not extracted
   */
  async function withArchivedSession(sessionId, operation, options = {}) {
    const { beforeWork = doNothing, unchanged = doNothing } = options;
    if (typeof operation !== "function") {
      throw new TypeError("Archived session work requires an operation.");
    }
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    return locks.runSessionArchiveExclusive(normalizedSessionId, async () => {
      // A published renewal can still retain its predecessor until the source
      // transaction commits. It is not yet eligible for post-archive work.
      for (const sessionPaths of [storePaths.paths(normalizedSessionId), storePaths.closingSessionPaths(normalizedSessionId)]) {
        if (await pathExists(sessionPaths.sessionRoot)) {
          throw vibe64Error(
            `Session archive is not finalized: ${normalizedSessionId}`,
            "vibe64_session_archive_not_finalized",
            { params: { sessionId: normalizedSessionId } }
          );
        }
      }
      const archiveRecord = await archiveRecords.requireSessionArchiveRecord(storePaths.paths(), normalizedSessionId);
      if (archiveRecord.sessionId !== normalizedSessionId) {
        throw vibe64Error(
          `Session archive identity does not match: ${normalizedSessionId}`,
          "vibe64_invalid_session_archive_metadata",
          { params: { sessionId: normalizedSessionId } }
        );
      }
      const members = await archiveRecords.validateSessionArchive(archiveRecord.archivePath);
      const answer = unchanged(archiveEntries(members));
      if (answer !== undefined) return answer;
      await beforeWork({ stage: "extract", archivePath: archiveRecord.archivePath });
      return withExtractedSessionArchive(archiveRecord, async (sessionPaths, record) => {
        const session = await recordFiles.readSessionFromPaths(sessionPaths, record);
        if (session.status !== VIBE64_SESSION_STATUS.ARCHIVED) {
          throw vibe64Error(
            `Session archive contains an unarchived session: ${normalizedSessionId}`,
            "vibe64_session_archive_unarchived_session",
            { params: { sessionId: normalizedSessionId } }
          );
        }
        // Its temporary chats and AI tasks come with it: none continues after the archive.
        const archived = {
          ...session,
          artifactsRoot: sessionPaths.artifactsRoot,
          conversations: await recordFiles.readConversationsFromPaths(sessionPaths),
          sessionRoot: sessionPaths.sessionRoot
        };
        let available = true;
        let publishing = false;
        const requireExclusive = () => {
          if (!available || publishing) throw new Error("Archived artifact publication is outside its exclusive operation.");
        };
        /**
         * Each change inside this extraction publishes at once. A failed one
         * leaves it unavailable, so a retry never publishes a partly modified
         * extraction.
         */
        const change = async (work) => {
          requireExclusive();
          publishing = true;
          try {
            return await work();
          } catch (error) {
            available = false;
            throw error;
          } finally {
            publishing = false;
          }
        };
        const publishArtifacts = async (files) => {
          requireExclusive();
          if (!Array.isArray(files) || !files.length || files.length > 1000) {
            throw new TypeError("Archived artifact publication requires a bounded file list.");
          }
          return change(async () => {
            const published = new Set();
            for (const file of files) {
              const relativePath = assertSafeArtifactPath(file.relativePath);
              if (published.has(relativePath)) throw new Error("Archived artifact publication repeats a path.");
              published.add(relativePath);
              const target = await archivedArtifactPath(archived, relativePath, { createParents: true });
              const sourcePath = path.resolve(file.sourcePath || "");
              if (!path.isAbsolute(file.sourcePath || "") || await realpath(sourcePath) !== sourcePath) {
                throw new Error("Archived artifact source must be an absolute regular file without symlink parents.");
              }
              const identity = await lstat(sourcePath);
              if (!identity.isFile()) throw new Error("Archived artifact source is not a regular file.");
              const source = await open(sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
              try {
                const before = await source.stat();
                if (!before.isFile() || before.ino !== identity.ino || before.dev !== identity.dev) {
                  throw new Error("Archived artifact source changed before publication.");
                }
                // archivedArtifactPath made and checked the target's folders; the write makes none.
                await writeFileAtomic(target, before.size ? source.createReadStream({ autoClose: false, end: before.size - 1 }) : "", {
                  beforePublish: async () => {
                    const after = await source.stat();
                    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
                      throw new Error("Archived artifact source changed during publication.");
                    }
                  },
                  createDirectory: false,
                  createMode: 0o600
                });
              } finally {
                await source.close();
              }
            }
            await publishExtractedSessionArchive(archived, { beforeWork });
            return { ok: true, paths: [...published].sort() };
          });
        };
        const pruneArtifacts = async (relativePaths, options = {}) => {
          const { beforePrune } = options;
          const requested = artifactExpiryRequest(relativePaths, beforePrune);
          return change(() => pruneExtractedArtifacts(archived, requested, { beforePrune, beforeWork }));
        };
        const pruneAttachments = async ({ beforePrune } = {}) => {
          if (typeof beforePrune !== "function") throw new TypeError("Attachment expiry requires a host callback.");
          return change(() => pruneExtractedAttachments(archived, { beforePrune, beforeWork }));
        };
        try {
          return await operation(archived, { publishArtifacts, pruneArtifacts, pruneAttachments });
        } finally {
          available = false;
        }
      });
    });
  }

  async function archivedArtifactPath(session, relativePath, options = {}) {
    const { createParents = false } = options;
    if (!(await lstat(session.sessionRoot)).isDirectory() || await realpath(session.sessionRoot) !== path.resolve(session.sessionRoot)) {
      throw new Error("Archived artifact root must be a regular directory without symlink parents.");
    }
    const target = artifactFilePath(session, relativePath);
    const parts = path.relative(session.sessionRoot, target).split(path.sep);
    let current = session.sessionRoot;
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]);
      const parent = index < parts.length - 1;
      if (parent && createParents) {
        await mkdir(current, { recursive: false }).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      }
      const info = await lstat(current).catch((error) => {
        if (isMissingPathError(error)) return null;
        throw error;
      });
      if (!info) continue;
      if (info.isSymbolicLink() || (parent ? !info.isDirectory() : !info.isFile())) {
        throw new Error("Archived artifact paths must contain only regular directories and files.");
      }
    }
    return target;
  }

  async function publishExtractedSessionArchive(session, options = {}) {
    const { beforePublish = doNothing, beforeWork = doNothing } = options;
    await beforeWork({ stage: "publish", archivePath: session.archivePath, sessionRoot: session.sessionRoot });
    // Keep the archive index, metadata, messages and archival time unchanged.
    await writeFileAtomic(session.archivePath, async (candidatePath) => {
      const result = await runCommand("tar", ["-czf", candidatePath, "-C", path.dirname(session.sessionRoot), session.sessionId], {
        allowedRoots: [path.dirname(session.sessionRoot), path.dirname(session.archivePath)],
        bytes: await archiveBytes(session.sessionRoot),
        cwd: state.normalizedProjectContextRoot,
        execution: ARCHIVE_EXECUTIONS.write,
        timers: state.archiveTimers,
        watch: candidatePath
      });
      if (!result.ok) {
        throw archiveCommandError(
          result,
          `Cannot prepare updated session archive: ${result.output}`,
          "vibe64_session_archive_update_failed"
        );
      }
    }, {
      beforePublish: async (candidatePath) => {
        await archiveRecords.validateSessionArchive(candidatePath);
        await beforePublish(candidatePath);
      },
      createDirectory: false
    });
  }

  function artifactExpiryRequest(relativePaths, beforePrune) {
    if (typeof beforePrune !== "function") throw new TypeError("Artifact expiry requires a host callback.");
    if (!Array.isArray(relativePaths) || relativePaths.length > 1000) {
      throw new TypeError("Artifact expiry requires a bounded exact path list.");
    }
    return [...new Set(relativePaths.map(assertSafeArtifactPath))].sort();
  }

  async function pruneExtractedArtifacts(session, requested, { beforePrune, beforeWork }) {
    const removed = [];
    for (const relativePath of requested) {
      const target = await archivedArtifactPath(session, relativePath);
      try {
        await rm(target);
        removed.push(relativePath);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
    }
    if (removed.length) {
      await publishExtractedSessionArchive(session, {
        beforeWork,
        beforePublish: async (candidatePath) => {
          const proof = await beforePrune({ session, relativePaths: removed, candidatePath });
          if (proof?.ok !== true) throw new Error("The host did not confirm artifact expiry.");
        }
      });
    }
    return { ok: true, paths: removed };
  }

  async function pruneExtractedAttachments(session, { beforePrune, beforeWork }) {
    const attachmentRoot = path.join(session.artifactsRoot, "attachments");
    const removed = [];
    for (const directory of [session.artifactsRoot, attachmentRoot]) {
      const info = await lstat(directory).catch((error) => {
        if (isMissingPathError(error)) return null;
        throw error;
      });
      if (!info) return { ok: true, attachmentIds: [] };
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Archived attachments must use regular directories.");
    }
    for (const entry of await readDirectoryEntries(attachmentRoot)) {
      if (!ATTACHMENT_ID_PATTERN.test(entry.name) || !entry.isDirectory()) {
        throw new Error("Archived attachments contain an unknown entry; inspect it before expiry.");
      }
      const payload = path.join(attachmentRoot, entry.name, "file");
      const info = await lstat(payload).catch((error) => {
        if (isMissingPathError(error)) return null;
        throw error;
      });
      if (!info) continue;
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Archived attachment payload is not a regular file.");
      await rm(payload);
      removed.push(entry.name);
    }
    if (!removed.length) return { ok: true, attachmentIds: [] };
    await publishExtractedSessionArchive(session, {
      beforeWork,
      beforePublish: async (candidatePath) => {
        const proof = await beforePrune({ session, attachmentIds: [...removed].sort(), candidatePath });
        if (proof?.ok !== true) throw new Error("The host did not confirm attachment expiry.");
      }
    });
    return { ok: true, attachmentIds: removed.sort() };
  }

  /** Expires archived artifacts; an archive whose listing holds none of them is left unextracted. */
  async function pruneArchivedSessionArtifacts(sessionId, options = {}) {
    const { relativePaths, beforePrune, beforeWork } = options;
    const requested = artifactExpiryRequest(relativePaths, beforePrune);
    return withArchivedSession(
      sessionId,
      (_session, { pruneArtifacts }) => pruneArtifacts(relativePaths, { beforePrune }),
      { beforeWork, unchanged: (entries) => artifactsToExpire(entries, sessionId, requested) ? undefined : { ok: true, paths: [] } }
    );
  }

  /** Expires archived attachments; an archive whose listing holds no attachment payload is left unextracted. */
  async function pruneArchivedSessionAttachments(sessionId, options = {}) {
    const { beforePrune, beforeWork } = options;
    if (typeof beforePrune !== "function") throw new TypeError("Attachment expiry requires a host callback.");
    return withArchivedSession(
      sessionId,
      (_session, { pruneAttachments }) => pruneAttachments({ beforePrune }),
      { beforeWork, unchanged: (entries) => attachmentsToExpire(entries, sessionId) ? undefined : { ok: true, attachmentIds: [] } }
    );
  }

  async function withPreparedRenewalSession(sessionId, operation) {
    if (typeof operation !== "function") {
      throw new TypeError("Prepared renewal session work requires an operation.");
    }
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    const archiveRecord = await archiveRecords.readPreparedRenewalArchive(normalizedSessionId);
    if (!archiveRecord) {
      throw vibe64Error(
        `Renewal predecessor has no prepared archive: ${normalizedSessionId}`,
        "vibe64_session_renewal_prepared_archive_required",
        { params: { sessionId: normalizedSessionId } }
      );
    }
    await archiveRecords.validateSessionArchive(archiveRecord.archivePath);
    return withExtractedSessionArchive(archiveRecord, async (sessionPaths, record) => {
      const session = await recordFiles.readSessionFromPaths(sessionPaths, record);
      return operation({
        ...session,
        artifactsRoot: sessionPaths.artifactsRoot,
        sessionRoot: sessionPaths.sessionRoot
      });
    });
  }

  /**
   * @param {string} sessionId
   * @param {(sessionPaths: object, archiveRecord: object | null) => Promise<any>} operation
   * @param {{ parts?: string[] }} [options] as withReadableSessionPathsForRenewal's
   */
  async function withReadableSessionPaths(sessionId, operation, options = {}) {
    return withReadableSessionPathsForRenewal(sessionId, async (sessionPaths, archiveRecord) => {
      assertNormalSessionIsReadable({
        sessionId: sessionPaths.sessionId,
        status: await recordFiles.readStatusFromPaths(sessionPaths)
      });
      return operation(sessionPaths, archiveRecord);
    }, options);
  }

  return Object.freeze({
    pruneArchivedSessionArtifacts,
    pruneArchivedSessionAttachments,
    readUnarchivedSessionIfPresent,
    withArchivedSession,
    withExtractedSessionArchive,
    withPreparedRenewalSession,
    withPublishedRenewalSession,
    withReadableSessionPaths,
    withReadableSessionPathsForRenewal
  });
}

export {
  createSessionArchiveAccess
};
