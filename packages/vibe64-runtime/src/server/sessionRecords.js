import path from "node:path";
import {
  createConversationOperationLease as createSessionOperationLease,
  beginConversationOperation as beginSessionOperation,
  finishConversationOperation as finishSessionOperation,
  conversationAgentRunEvent
} from "@jskit-ai/assistant-core/server/conversation";
import { isMissingPathError, pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { readFileBeneath, writeFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { sessionLockPath } from "./sessionLocks.js";
import {
  assertNormalSessionIsMutable,
  assertNormalSessionIsReadable,
  assertSafeAgentRunId,
  assertSafeBackgroundTaskId,
  assertValidVibe64SessionId,
  assertVibe64SessionStatus,
  BACKGROUND_TASK_EVENT_LIMIT,
  BACKGROUND_TASK_STATUS,
  HIDDEN_VIBE64_SESSION_STATUSES,
  LEARNING_SESSION_METADATA,
  learningSessionBinding,
  normalizeBackgroundTaskStatus,
  normalizeVibe64AgentRunState,
  OPEN_VIBE64_SESSION_STATUSES,
  RENEWAL_TRANSITION_VIBE64_SESSION_STATUSES,
  SESSION_LABEL_MAX_LENGTH,
  SESSION_LABEL_METADATA,
  unknownSessionError,
  VIBE64_SESSION_STATUS,
  vibe64AgentRunStateIsTerminal
} from "./sessionRecordRules.js";
import { retireAgentRunEvents } from "./agentRunHistory.js";
import {
  agentRunFilePath,
  agentRunHistoryFilePath,
  answersSession,
  artifactFilePath,
  backgroundTaskFilePath,
  metadataFilePath,
  metadataIsPrivate,
  readTextIfExists,
  removeSessionFile,
  revisionNumber,
  withRevisionMarker,
  writeSessionFile
} from "./sessionStoreLayout.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** A background task event is written unless its caller decides otherwise. */
const writeEveryEvent = () => true;

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionStoreLocks} SessionStoreLocks */
/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./types.js").SessionArchiveRecords} SessionArchiveRecords */
/** @typedef {import("./types.js").SessionArchiveAccess} SessionArchiveAccess */

/**
 * How the editor reads a session's artifacts: they live in its state, which the session can write, so each is read as
 * itself, never through a link in its place or a folder's (filesBeneath, links: "none").
 */
const ARTIFACT_FILES = Object.freeze({ links: "none", area: "the session's artifacts", encoding: "utf8" });

// The session folders each kind of read opens in an archived session (sessionArchiveAccess.js's parts), so its read
// extracts those and the session's own records (session.json, status, metadata), never the whole archive.
const RECORDS_ONLY = Object.freeze({ parts: [] });
const ARTIFACTS = Object.freeze({ parts: ["artifacts"] });
const AGENT_RUNS = Object.freeze({ parts: ["agent-runs"] });
const BACKGROUND_TASKS = Object.freeze({ parts: ["background-tasks"] });
const SESSION_RECORDS = Object.freeze({ parts: ["agent-runs", "background-tasks"] });

/** A JSON record's or artifact's text. */
function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Writes one of the session's records (session.json, status, a metadata value, an agent run, a background task) whole
 * and durably, through the session's folder as itself: a folder of it the session swapped for a link is refused, and
 * a link left in the record's place is replaced, never written through (sessionStoreLayout.js, SESSION_FOLDER_FILES).
 * A trusted record, in the editor's private state, is the editor's alone (0600, its folders 0700).
 * @param {{ sessionRoot: string }} sessionPaths
 * @param {string} filePath
 * @param {string} text
 * @param {{ private?: boolean }} [options]
 */
async function writeSessionRecord(sessionPaths, filePath, text, options = {}) {
  const modes = options.private === true ? { directoryMode: 0o700, fileMode: 0o600 } : {};
  await writeSessionFile(sessionPaths.sessionRoot, filePath, String(text), modes);
}

/**
 * Writes an artifact whole, the same way: every folder from the artifacts folder down is made or opened as itself, and
 * a link left in the artifact's place is replaced, never written through. Returns where it is.
 * @param {{ artifactsRoot: string }} sessionPaths
 * @param {string} relativePath
 * @param {string} text
 */
async function writeArtifactText(sessionPaths, relativePath, text) {
  const artifactPath = artifactFilePath(sessionPaths, relativePath);
  const below = path.relative(path.resolve(sessionPaths.artifactsRoot), artifactPath).split(path.sep).join("/");
  await writeFileBeneath(sessionPaths.artifactsRoot, below, String(text), { links: ARTIFACT_FILES.links, area: ARTIFACT_FILES.area });
  return artifactPath;
}

/**
 * An artifact's text, "" when there is none.
 * @param {{ artifactsRoot: string }} sessionPaths
 * @param {string} relativePath
 */
async function readArtifactText(sessionPaths, relativePath) {
  const artifactPath = artifactFilePath(sessionPaths, relativePath);
  const below = path.relative(path.resolve(sessionPaths.artifactsRoot), artifactPath).split(path.sep).join("/");
  try {
    return await readFileBeneath(sessionPaths.artifactsRoot, below, ARTIFACT_FILES);
  } catch (error) {
    if (isMissingPathError(error)) return "";
    throw error;
  }
}

/**
 * Reads and changes one session's record under its locks: status, metadata,
 * label, artifacts, agent runs, background tasks, and the session and its
 * summary.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionStoreLocks} dependencies.locks
 * @param {SessionRecordFiles} dependencies.recordFiles
 * @param {SessionArchiveRecords} dependencies.archiveRecords
 * @param {SessionArchiveAccess} dependencies.archiveAccess
 */
function createSessionRecords({
  state,
  storePaths,
  locks,
  recordFiles,
  archiveRecords,
  archiveAccess
}) {
  async function bumpSessionRevision(sessionPaths) {
    const manifest = await recordFiles.readManifestFromPaths(sessionPaths);
    const nextManifest = {
      ...manifest,
      revision: revisionNumber(manifest.revision) + 1,
      updatedAt: state.now().toISOString()
    };
    await writeSessionRecord(sessionPaths, sessionPaths.manifestPath, jsonText(nextManifest));
    return nextManifest;
  }

  /**
   * Runs operation under the session's mutation lock, and then raises the session's revision once, for it and every
   * mutation nested in it, when any of them changed something. `changed`, when given, says after the operation whether
   * it changed anything itself; the store's writers nested in it report their own changes, so an operation that writes
   * only through them passes `() => false`. A mutation without `changed` counts as a change. An answer that is the
   * session's names the revision that holds it either way: the raised one, or the one the session holds already.
   */
  async function mutateSessionRecord(sessionId, operation, options = {}) {
    const {
      changed = null,
      renewal = false
    } = options;
    const changedSomething = () => typeof changed !== "function" || changed();
    const requestedPaths = storePaths.paths(sessionId);
    const key = requestedPaths.sessionRoot;
    const inheritedContext = state.sessionMutationContext.getStore();
    if (inheritedContext?.key === key && inheritedContext.participant?.active === true) {
      const participant = beginSessionOperation(inheritedContext.lease);
      try {
        return await state.sessionMutationContext.run({
          changes: inheritedContext.changes,
          key,
          lease: inheritedContext.lease,
          participant,
          renewal: renewal || inheritedContext.renewal === true,
          sessionPaths: inheritedContext.sessionPaths
        }, () => operation(inheritedContext.sessionPaths));
      } finally {
        if (changedSomething()) inheritedContext.changes.made = true;
        finishSessionOperation(inheritedContext.lease, participant);
      }
    }
    return locks.withQueuedSessionLock(key, requestedPaths, "mutation", {
      timeoutMessage: `Timed out waiting to update Vibe64 session: ${requestedPaths.sessionId}`,
      timeoutCode: "vibe64_session_mutation_lock_timeout"
    }, async () => {
      // Resolve the active tree only after acquiring the stable session lock.
      // A close operation may have detached it while this writer was queued.
      const sessionPaths = await archiveRecords.ensureActiveSessionRoot(requestedPaths.sessionId);
      await recordFiles.assertStoredLearningScope(sessionPaths);
      const lease = createSessionOperationLease();
      const participant = beginSessionOperation(lease);
      const changes = { made: false };
      let result;
      try {
        result = await state.sessionMutationContext.run({
          changes,
          key,
          lease,
          participant,
          renewal,
          sessionPaths
        }, () => operation(sessionPaths));
      } finally {
        finishSessionOperation(lease, participant);
        await lease.idle;
      }
      if (!changedSomething() && !changes.made) {
        return answersSession(result, sessionPaths.sessionId)
          ? withRevisionMarker(result, await recordFiles.readManifestFromPaths(sessionPaths), sessionPaths.sessionId)
          : result;
      }
      const manifest = await bumpSessionRevision(sessionPaths);
      return withRevisionMarker(result, manifest, sessionPaths.sessionId);
    });
  }

  /**
   * @param {string} sessionId
   * @param {(sessionPaths: object) => Promise<any>} operation
   * @param {{ changed?: () => boolean }} [options] see mutateSessionRecord
   */
  async function mutateSession(sessionId, operation, options = {}) {
    const { changed = null } = options;
    const requestedPaths = storePaths.paths(sessionId);
    const inheritedContext = state.sessionMutationContext.getStore();
    if (
      inheritedContext?.key === requestedPaths.sessionRoot &&
      inheritedContext.participant?.active === true &&
      inheritedContext.renewal === true
    ) {
      return mutateSessionRecord(sessionId, operation, {
        changed,
        renewal: true
      });
    }
    return mutateSessionRecord(sessionId, async (sessionPaths) => {
      assertNormalSessionIsMutable({
        sessionId: sessionPaths.sessionId,
        status: await recordFiles.readStatusFromPaths(sessionPaths)
      });
      return operation(sessionPaths);
    }, { changed });
  }

  async function mutateSessionForRenewal(sessionId, operation, options = {}) {
    const { changed = null } = options;
    return mutateSessionRecord(sessionId, operation, {
      changed,
      renewal: true
    });
  }

  /**
   * Writes a metadata value's file unless it holds that value already; whether it wrote.
   */
  async function writeMetadataFile(sessionPaths, name, value) {
    const filePath = metadataFilePath(sessionPaths, name);
    const text = `${toText(value)}\n`;
    if (await readTextIfExists(filePath, sessionPaths.sessionRoot) === text) return false;
    await writeSessionRecord(sessionPaths, filePath, text, { private: metadataIsPrivate(sessionPaths, name) });
    return true;
  }

  /**
   * Removes a metadata value's file; whether there was one.
   */
  async function removeMetadataFile(sessionPaths, name) {
    const filePath = metadataFilePath(sessionPaths, name);
    if (!await pathExists(filePath)) return false;
    await removeSessionFile(sessionPaths.sessionRoot, filePath);
    return true;
  }

  async function runSessionExclusiveRecord(sessionId, operationName, operation, options = {}) {
    const {
      expectedRefusal = false,
      operation: diagnosticOperation = "",
      renewal = false,
      waitMs = 0
    } = options;
    if (typeof operation !== "function") {
      throw new TypeError("Exclusive Vibe64 session work requires an operation.");
    }
    const sessionPaths = await archiveRecords.ensureActiveSessionRoot(sessionId);
    const lockPath = sessionLockPath(sessionPaths, operationName);
    return locks.runReentrantExclusive(lockPath, async () => {
      let blockingOperation = "";
      const release = await locks.acquireStoreSessionLock(sessionPaths, operationName, {
        expectedRefusal,
        onRejected: (ownerOperation) => {
          blockingOperation = ownerOperation;
        },
        operation: diagnosticOperation,
        waitMs
      });
      return release ? { release } : {
        rejected: {
          acquired: false,
          blockingOperation,
          value: null
        }
      };
    }, operation, renewal ? doNothing : async () => {
      assertNormalSessionIsMutable({
        sessionId: sessionPaths.sessionId,
        status: await recordFiles.readStatusFromPaths(sessionPaths)
      });
    });
  }

  async function runSessionExclusive(sessionId, operationName, operation, options = {}) {
    return runSessionExclusiveRecord(sessionId, operationName, operation, options);
  }

  async function runSessionExclusiveForRenewal(sessionId, operationName, operation, options = {}) {
    return runSessionExclusiveRecord(sessionId, operationName, operation, {
      ...options,
      renewal: true
    });
  }

  async function writeStatus(sessionId, status) {
    const normalizedStatus = assertVibe64SessionStatus(status);
    if (!OPEN_VIBE64_SESSION_STATUSES.has(normalizedStatus)) await recordFiles.assertSessionNotPinned(sessionId);
    if (RENEWAL_TRANSITION_VIBE64_SESSION_STATUSES.has(normalizedStatus)) {
      throw vibe64Error(
        `Renewal session status requires a renewal transition: ${normalizedStatus}`,
        "vibe64_session_renewal_transition_required",
        { params: { status: normalizedStatus } }
      );
    }
    return mutateSession(sessionId, async (sessionPaths) => {
      const currentStatus = await recordFiles.readStatusFromPaths(sessionPaths);
      if (RENEWAL_TRANSITION_VIBE64_SESSION_STATUSES.has(currentStatus)) {
        throw vibe64Error(
          `Renewal session status requires a renewal transition: ${currentStatus}`,
          "vibe64_session_renewal_transition_required",
          { params: { status: currentStatus } }
        );
      }
      await writeSessionRecord(sessionPaths, sessionPaths.statusPath, `${normalizedStatus}\n`);
    });
  }

  async function readStatus(sessionId) {
    const status = await readStatusForRenewal(sessionId);
    if (HIDDEN_VIBE64_SESSION_STATUSES.has(status)) {
      throw vibe64Error(
        `Vibe64 session ${assertValidVibe64SessionId(sessionId)} is reserved for an in-progress renewal. Try again when the renewal has finished.`,
        "vibe64_session_renewal_private"
      );
    }
    return status;
  }

  async function readStatusForRenewal(sessionId) {
    return archiveAccess.withReadableSessionPathsForRenewal(sessionId, recordFiles.readStatusFromPaths, RECORDS_ONLY);
  }

  function assertMutableMetadataName(name) {
    if (name === LEARNING_SESSION_METADATA) {
      throw vibe64Error(
        "Learning purpose is immutable; start a separately admitted session.",
        "vibe64_learning_session_binding_immutable"
      );
    }
  }

  /**
   * Answers the session revision that holds the value, so a change announcing it can name that revision; a write
   * inside another one moves the revision only when that one ends, and answers none; a value the session holds already
   * moves none, and answers the revision that holds it.
   * @returns {Promise<{ sessionId: string, revision?: number }>}
   */
  async function writeMetadataValue(sessionId, name, value) {
    assertMutableMetadataName(name);
    let wrote = false;
    return mutateSession(sessionId, async (sessionPaths) => {
      wrote = await writeMetadataFile(sessionPaths, name, value);
      return { sessionId: sessionPaths.sessionId };
    }, { changed: () => wrote });
  }

  async function writeMetadataValueForRenewal(sessionId, name, value) {
    assertMutableMetadataName(name);
    let wrote = false;
    await mutateSessionForRenewal(sessionId, async (sessionPaths) => {
      wrote = await writeMetadataFile(sessionPaths, name, value);
    }, { changed: () => wrote });
  }

  async function writeSessionLabel(sessionId, sessionLabel, options = {}) {
    const { onlyIfUnnamed = false } = options;
    let wrote = false;
    return mutateSession(sessionId, async (sessionPaths) => {
      const sessionName = typeof sessionLabel === "string" ? sessionLabel.trim() : "";
      if (!sessionName || sessionName.length > SESSION_LABEL_MAX_LENGTH || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(sessionName)) {
        throw vibe64Error("Use a session name between 1 and 120 characters on one line.", "vibe64_session_name_invalid");
      }
      if (onlyIfUnnamed) {
        const current = toText(await readTextIfExists(metadataFilePath(sessionPaths, SESSION_LABEL_METADATA), sessionPaths.sessionRoot));
        if (current) return current;
      }
      wrote = await writeMetadataFile(sessionPaths, SESSION_LABEL_METADATA, sessionName);
      return sessionName;
    }, { changed: () => wrote });
  }

  async function readMetadataValue(sessionId, name) {
    return archiveAccess.withReadableSessionPaths(sessionId, async (sessionPaths) => {
      return toText(await readTextIfExists(metadataFilePath(sessionPaths, name), sessionPaths.sessionRoot));
    }, RECORDS_ONLY);
  }

  /**
   * Several metadata values under one readability check, read fresh each call.
   * @param {string} sessionId
   * @param {string[]} names
   * @returns {Promise<Record<string, string>>} each name's value, "" when unset
   */
  async function readMetadataValues(sessionId, names) {
    return archiveAccess.withReadableSessionPaths(sessionId, async (sessionPaths) => Object.fromEntries(
      await Promise.all(names.map(async (name) => [
        name,
        toText(await readTextIfExists(metadataFilePath(sessionPaths, name), sessionPaths.sessionRoot))
      ]))
    ), RECORDS_ONLY);
  }

  async function deleteMetadataValue(sessionId, name) {
    assertMutableMetadataName(name);
    let removed = false;
    await mutateSession(sessionId, async (sessionPaths) => {
      removed = await removeMetadataFile(sessionPaths, name);
    }, { changed: () => removed });
  }

  async function deleteMetadataValues(sessionId, names = []) {
    await Promise.all(names.map((name) => deleteMetadataValue(sessionId, name)));
  }

  async function readMetadata(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readMetadataFromPaths, RECORDS_ONLY);
  }

  async function readSessionNativeDescriptor(sessionId) {
    if (!state.admittedLearningScope) return readSessionSourceDescriptor(sessionId);
    return archiveAccess.withReadableSessionPaths(sessionId, async (sessionPaths, archiveRecord) => {
      const metadata = await recordFiles.readMetadataFromPaths(sessionPaths);
      const learning = learningSessionBinding(metadata, state.admittedLearningScope, sessionPaths.sessionId);
      const status = await recordFiles.readStatusFromPaths(sessionPaths);
      const source = await recordFiles.readSessionSourceDescriptorFromPaths(sessionPaths);
      return {
        ...source,
        sessionRoot: archiveRecord ? "" : source.sessionRoot,
        purpose: "learning",
        learning,
        status,
        archived: Boolean(archiveRecord) || status === VIBE64_SESSION_STATUS.ARCHIVED,
        nativeExecutionRoot: sessionSourcePath(source)
      };
    }, RECORDS_ONLY);
  }

  async function readSessionSourceDescriptor(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readSessionSourceDescriptorFromPaths, RECORDS_ONLY);
  }

  async function writeArtifact(sessionId, relativePath, text) {
    return mutateSession(sessionId, (sessionPaths) => writeArtifactText(sessionPaths, relativePath, text));
  }

  async function writeJsonArtifact(sessionId, relativePath, value) {
    return mutateSession(sessionId, (sessionPaths) => writeArtifactText(sessionPaths, relativePath, jsonText(value)));
  }

  async function readArtifact(sessionId, relativePath) {
    return archiveAccess.withReadableSessionPaths(sessionId, (sessionPaths) => readArtifactText(sessionPaths, relativePath), ARTIFACTS);
  }

  async function readArtifactForRenewal(sessionId, relativePath) {
    return archiveAccess.withReadableSessionPathsForRenewal(
      sessionId,
      (sessionPaths) => readArtifactText(sessionPaths, relativePath),
      ARTIFACTS
    );
  }

  async function writeJsonArtifactForRenewal(sessionId, relativePath, value) {
    return mutateSessionForRenewal(sessionId, (sessionPaths) => writeArtifactText(sessionPaths, relativePath, jsonText(value)));
  }

  async function readAgentRun(sessionId, runId) {
    return archiveAccess.withReadableSessionPaths(
      sessionId,
      (sessionPaths) => recordFiles.readAgentRunFromPath(sessionPaths, runId),
      AGENT_RUNS
    );
  }

  async function readAgentRuns(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readAgentRunsFromPaths, AGENT_RUNS);
  }

  /**
   * `{ active }`: whether any of the session's agent runs is active, reading
   * its runs again only after one of them changed.
   */
  async function readAgentRunActivity(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readAgentRunActivityFromPaths, AGENT_RUNS);
  }

  async function writeAgentRunEvent(sessionId, runId, options = {}) {
    const {
      event = {},
      patch = {}
    } = options;
    return mutateSession(sessionId, async (sessionPaths) => {
      const normalizedRunId = assertSafeAgentRunId(runId);
      const previous = await recordFiles.readAgentRunFromPath(sessionPaths, normalizedRunId) || {
        events: [],
        id: normalizedRunId
      };
      // The run keeps its last two turns; a new turn moves the events before them to its history.
      const record = await retireAgentRunEvents(
        agentRunHistoryFilePath(sessionPaths, normalizedRunId),
        conversationAgentRunEvent(previous, normalizedRunId, { event, patch }, {
          now: state.now,
          normalizeState: normalizeVibe64AgentRunState,
          isTerminal: vibe64AgentRunStateIsTerminal
        })
      );
      await writeSessionRecord(sessionPaths, agentRunFilePath(sessionPaths, normalizedRunId), jsonText(record));
      recordFiles.forgetAgentRunActivity(sessionPaths);
      return record;
    });
  }

  async function readBackgroundTask(sessionId, taskId) {
    return archiveAccess.withReadableSessionPaths(
      sessionId,
      (sessionPaths) => recordFiles.readBackgroundTaskFromPath(sessionPaths, taskId),
      BACKGROUND_TASKS
    );
  }

  async function readBackgroundTasks(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readBackgroundTasksFromPaths, BACKGROUND_TASKS);
  }

  async function writeBackgroundTaskEvent(sessionId, taskId, options = {}) {
    const {
      event = {},
      patch = {},
      reset = false,
      shouldWrite = writeEveryEvent
    } = options;
    let declined = false;
    return mutateSession(sessionId, async (sessionPaths) => {
      const normalizedTaskId = assertSafeBackgroundTaskId(taskId);
      const previous = reset === true
        ? { events: [], id: normalizedTaskId }
        : await recordFiles.readBackgroundTaskFromPath(sessionPaths, normalizedTaskId) || {
          events: [],
          id: normalizedTaskId
        };
      const eventAt = toText(event.at || patch.updatedAt) || state.now().toISOString();
      const status = normalizeBackgroundTaskStatus(patch.status || event.status || previous.status);
      const previousStatus = toText(previous.status);
      const eventRecord = {
        ...event,
        at: eventAt,
        kind: toText(event.kind || status || "updated"),
        message: toText(event.message || patch.message),
        status
      };
      if (!shouldWrite({
        event: eventRecord,
        patch,
        previous,
        status
      })) {
        declined = true;
        return previous;
      }
      const record = {
        ...previous,
        ...patch,
        events: [
          ...(Array.isArray(previous.events) ? previous.events : []),
          eventRecord
        ].slice(-BACKGROUND_TASK_EVENT_LIMIT),
        finishedAt: status === BACKGROUND_TASK_STATUS.RUNNING
          ? ""
          : toText(patch.finishedAt || previous.finishedAt) || eventAt,
        id: normalizedTaskId,
        kind: Object.hasOwn(patch, "kind")
          ? toText(patch.kind)
          : toText(eventRecord.kind || previous.kind),
        message: Object.hasOwn(patch, "message")
          ? toText(patch.message)
          : Object.hasOwn(event, "message")
            ? toText(event.message)
            : toText(previous.message),
        startedAt: status === BACKGROUND_TASK_STATUS.RUNNING && previousStatus !== BACKGROUND_TASK_STATUS.RUNNING
          ? eventAt
          : toText(patch.startedAt || previous.startedAt) || eventAt,
        status,
        updatedAt: eventAt
      };
      if (status !== BACKGROUND_TASK_STATUS.RUNNING && !Object.hasOwn(patch, "stage")) {
        delete record.stage;
      }
      if (status !== BACKGROUND_TASK_STATUS.FAILED && !Object.hasOwn(patch, "error")) {
        record.error = "";
      }
      await writeSessionRecord(sessionPaths, backgroundTaskFilePath(sessionPaths, normalizedTaskId), jsonText(record));
      return record;
    }, { changed: () => !declined });
  }

  async function readManifest(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readManifestFromPaths, RECORDS_ONLY);
  }

  async function readSession(sessionId) {
    return assertNormalSessionIsReadable(await readSessionForRenewal(sessionId));
  }

  async function readSessionForRenewal(sessionId) {
    return archiveAccess.withReadableSessionPathsForRenewal(sessionId, recordFiles.readSessionFromPaths, SESSION_RECORDS);
  }

  /**
   * What a change to the session tells the pages showing it, refused as readSession is: the session's identity,
   * manifest, revision and status, without its metadata, agent runs or background tasks.
   */
  async function readSessionChange(sessionId) {
    return assertNormalSessionIsReadable(await archiveAccess.withReadableSessionPathsForRenewal(sessionId, async (sessionPaths) => {
      const [manifest, status] = await Promise.all([
        recordFiles.readManifestFromPaths(sessionPaths),
        recordFiles.readStatusFromPaths(sessionPaths)
      ]);
      return { manifest, revision: revisionNumber(manifest.revision), sessionId: sessionPaths.sessionId, status };
    }, RECORDS_ONLY));
  }

  /**
   * The session's manifest, status and metadata, without its agent runs and
   * background tasks, wherever renewal may have left it.
   */
  async function readSessionSummaryForRenewalList(sessionId) {
    return archiveAccess.withReadableSessionPathsForRenewal(sessionId, recordFiles.readSessionSummaryFromPaths, RECORDS_ONLY);
  }

  async function readSessionSummary(sessionId) {
    return assertNormalSessionIsReadable(await readSessionSummaryForRenewal(sessionId));
  }

  async function readSessionSummaryForRenewal(sessionId) {
    const activePaths = storePaths.paths(sessionId);
    const unarchivedRead = await archiveAccess.readUnarchivedSessionIfPresent(
      sessionId,
      recordFiles.readSessionSummaryFromPaths
    );
    if (unarchivedRead.found) {
      return unarchivedRead.value;
    }
    const publishedArchive = await archiveRecords.readSessionArchiveRecord(sessionId);
    if (publishedArchive) {
      const summary = archiveRecords.sessionArchiveSummary(publishedArchive);
      learningSessionBinding(summary.metadata, state.admittedLearningScope, summary.sessionId);
      return summary;
    }
    throw unknownSessionError(activePaths.sessionId);
  }

  return Object.freeze({
    deleteMetadataValue,
    deleteMetadataValues,
    mutateSession,
    mutateSessionForRenewal,
    readAgentRun,
    readAgentRunActivity,
    readAgentRuns,
    readArtifact,
    readArtifactForRenewal,
    readBackgroundTask,
    readBackgroundTasks,
    readManifest,
    readMetadata,
    readMetadataValue,
    readMetadataValues,
    readSession,
    readSessionForRenewal,
    readSessionChange,
    readSessionNativeDescriptor,
    readSessionSourceDescriptor,
    readSessionSummary,
    readSessionSummaryForRenewalList,
    readStatus,
    readStatusForRenewal,
    runSessionExclusive,
    runSessionExclusiveForRenewal,
    writeAgentRunEvent,
    writeArtifact,
    writeBackgroundTaskEvent,
    writeJsonArtifact,
    writeJsonArtifactForRenewal,
    writeMetadataValue,
    writeMetadataValueForRenewal,
    writeSessionLabel,
    writeStatus
  });
}

export {
  createSessionRecords
};
