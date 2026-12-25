import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { conversationAgentRunRecord } from "@jskit-ai/assistant-core/server/conversation";
import { isMissingPathError, isPlainObject, pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { isTrustedSessionRecord, trustedConversationRecordPath } from "@local/vibe64-core/server/trustedSessionRecords";
import { readVibe64CurrentSessionAlias } from "./currentSessionAlias.js";
import {
  assertSafeAgentRunId,
  assertSafeBackgroundTaskId,
  isSafeAgentRunId,
  isSafeBackgroundTaskId,
  LEARNING_SESSION_METADATA,
  learningSessionBinding,
  METADATA_NAME_PATTERN,
  normalizeBackgroundTaskStatus,
  normalizeVibe64AgentRunState,
  SESSION_LABEL_METADATA,
  SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES,
  VIBE64_SESSION_STATUS,
  vibe64AgentRunStateIsActive
} from "./sessionRecordRules.js";
import {
  agentRunFilePath,
  backgroundTaskFilePath,
  createParsedFileCache,
  metadataFilePath,
  normalizeManifest,
  normalizeSessionLabel,
  readDirectoryEntries,
  readTextIfExists,
  revisionNumber,
  sessionFileLinkError,
  sortedFileNames
} from "./sessionStoreLayout.js";
import { fileIdentity } from "./sessionFiles.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */

const agentRunFileCache = createParsedFileCache(256);
// Each session's metadata values, by its metadata folder. Every writer, in this process or another, publishes a value
// by renaming a new file over it or removes it, so a value is read again only when its file's identity (device, inode,
// size, modification time) changed, and a write reads back one file, not every value. A value's file changed within
// the last two seconds is read on each read until it settles: a timestamp step is as coarse as two seconds on some
// filesystems, and ext4 gives a new file the inode a replaced one has just freed, so two replacements within one step
// can leave the very identity a read saw. A folder unchanged since a read that found it settled has had nothing added,
// replaced or removed, so one stat of the folder stands in for every value.
// readable-check: allow no-process-state - per-process: each session's metadata values, kept while their files keep their identity
const metadataFolderCache = new Map();
const METADATA_FOLDER_CACHE_LIMIT = 512;
const METADATA_SETTLED_NS = 2_000_000_000n;

/** What is at filePath itself (a link stays a link), or null for nothing. */
async function statIfExists(filePath) {
  try {
    return await lstat(filePath, { bigint: true });
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

/**
 * One metadata value, as `{ text, identity }`: the value read before when its file has that identity still, else
 * read now. `identity` is set only for a value whose file had settled before `settledBefore`, so only those are reused.
 */
async function readMetadataValueFile(filePath, previous, settledBefore, sessionRoot) {
  const stats = await statIfExists(filePath);
  const identity = stats?.isFile() ? fileIdentity(stats) : "";
  if (identity && previous?.identity === identity) return previous;
  const text = toText(await readTextIfExists(filePath, sessionRoot));
  return stats && stats.mtimeNs < settledBefore ? { identity, text } : { identity: "", text };
}

// Whether a session has an active agent run, by its runs folder, for the
// session list's every refresh. A run write here forgets its folder's answer
// and a change from elsewhere changes the folder, so only then are runs reread.
// readable-check: allow no-process-state - per-process: whether each session has an active agent run, kept while its runs folder is unchanged
const agentRunActivityCache = new Map();

/**
 * Reads a session's files from its paths: status, metadata, manifest, agent
 * runs, background tasks, the whole session and its summary, and the pinned
 * session.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 */
function createSessionRecordFiles({ state, storePaths }) {
  // The folder of the project's sessions' sources, where alone a session the store reads has its source (Core's
  // sessionSourcePath.js); a store made without one (a place that makes no sources) names none.
  const sourceRootField = toText(state.projectSessionSourceRoot)
    ? { projectSessionSourceRoot: toText(state.projectSessionSourceRoot) }
    : {};
  async function assertStoredLearningScope(sessionPaths) {
    if (state.admittedLearningScope || await pathExists(metadataFilePath(sessionPaths, LEARNING_SESSION_METADATA))) {
      await readMetadataFromPaths(sessionPaths);
    }
  }

  async function readStatusFromPaths(sessionPaths) {
    return toText(await readTextIfExists(sessionPaths.statusPath, sessionPaths.sessionRoot)) || VIBE64_SESSION_STATUS.ACTIVE;
  }

  async function readMetadataFromPaths(sessionPaths) {
    const metadata = await readUnboundMetadataFromPaths(sessionPaths);
    learningSessionBinding(metadata, state.admittedLearningScope, sessionPaths.sessionId);
    return metadata;
  }

  /**
   * Offline upgrades validate a supported old record before adding its binding.
   * Ordinary readers always pass through readMetadataFromPaths above.
   * The session's own metadata folder holds every value but its trusted records, which are read from the editor's
   * private state alone (Core's trustedSessionRecords.js): one the session's AI leaves in its own folder under a
   * trusted name is never read.
   */
  async function readUnboundMetadataFromPaths(sessionPaths) {
    if (!sessionPaths.trustedRecordsRoot) return readMetadataFolder(sessionPaths, sessionPaths.metadataRoot, () => true);
    const [own, trusted] = await Promise.all([
      readMetadataFolder(sessionPaths, sessionPaths.metadataRoot, (name) => !isTrustedSessionRecord(name)),
      readMetadataFolder(sessionPaths, sessionPaths.trustedRecordsRoot, isTrustedSessionRecord)
    ]);
    return { ...own, ...trusted };
  }

  /** The values in one folder whose names `kept` keeps, each read again only when its file changed. */
  async function readMetadataFolder(sessionPaths, folderPath, kept) {
    const folder = folderPath ? await statIfExists(folderPath) : null;
    if (!folder) return {};
    // A metadata folder the session swapped for a link is refused, never listed where it leads.
    if (folder.isSymbolicLink()) throw sessionFileLinkError(folderPath);
    const identity = `${folder.dev}:${folder.ino}:${folder.mtimeNs}:${folder.ctimeNs}`;
    const cached = metadataFolderCache.get(folderPath);
    if (cached?.identity === identity && cached.metadata) return { ...cached.metadata };
    const settledBefore = BigInt(Date.now()) * 1_000_000n - METADATA_SETTLED_NS;
    const names = sortedFileNames(
      await readDirectoryEntries(folderPath),
      (name) => METADATA_NAME_PATTERN.test(name) && kept(name)
    );
    const values = new Map();
    const metadataEntries = await Promise.all(
      names.map(async (name) => {
        const value = await readMetadataValueFile(
          metadataFilePath(sessionPaths, name),
          cached?.values.get(name),
          settledBefore,
          sessionPaths.sessionRoot
        );
        if (value.identity) values.set(name, value);
        return [name, value.text];
      })
    );
    const metadata = Object.fromEntries(metadataEntries);
    metadataFolderCache.delete(folderPath);
    metadataFolderCache.set(folderPath, { identity, metadata: folder.mtimeNs < settledBefore ? metadata : null, values });
    if (metadataFolderCache.size > METADATA_FOLDER_CACHE_LIMIT) {
      metadataFolderCache.delete(metadataFolderCache.keys().next().value);
    }
    return { ...metadata };
  }

  async function readSessionSourceDescriptorFromPaths(sessionPaths) {
    if (state.admittedLearningScope) await readMetadataFromPaths(sessionPaths);
    const metadataEntries = await Promise.all(
      SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES.map(async (name) => [
        name,
        toText(await readTextIfExists(metadataFilePath(sessionPaths, name), sessionPaths.sessionRoot))
      ])
    );
    return {
      metadata: Object.fromEntries(metadataEntries),
      projectContextRoot: sessionPaths.projectContextRoot,
      ...sourceRootField,
      sessionId: sessionPaths.sessionId,
      sessionRoot: sessionPaths.sessionRoot
    };
  }
  async function sessionNameForSession(sessionPaths, metadata = {}) {
    return normalizeSessionLabel(metadata[SESSION_LABEL_METADATA]) || sessionPaths.sessionId;
  }

  async function readAgentRunFromPath(sessionPaths, runId) {
    const normalizedRunId = assertSafeAgentRunId(runId);
    let record;
    try {
      // Every session read lists every run; reuse unchanged parsed records.
      record = await agentRunFileCache.read(
        agentRunFilePath(sessionPaths, normalizedRunId),
        (text) => text ? JSON.parse(text) : null,
        sessionPaths.sessionRoot
      );
    } catch (error) {
      if (isMissingPathError(error)) return null;
      if (!(error instanceof SyntaxError)) throw error;
      record = undefined;
    }
    if (record === null) {
      return null;
    }
    try {
      if (record === undefined) throw new SyntaxError();
      return conversationAgentRunRecord(record, normalizedRunId, {
        normalizeState: normalizeVibe64AgentRunState,
        isActive: vibe64AgentRunStateIsActive
      });
    } catch {
      throw vibe64Error(
        `Invalid vibe64 agent run: ${normalizedRunId}`,
        "vibe64_invalid_agent_run"
      );
    }
  }

  async function readAgentRunsFromPaths(sessionPaths) {
    const runNames = sortedFileNames(
      await readDirectoryEntries(sessionPaths.agentRunsRoot),
      (name) => name.endsWith(".json") && isSafeAgentRunId(name.slice(0, -".json".length))
    );
    const runs = await Promise.all(runNames.map((fileName) => {
      return readAgentRunFromPath(sessionPaths, fileName.slice(0, -".json".length));
    }));
    return runs
      .filter(Boolean)
      .sort((left, right) => {
        const timeComparison = toText(left.updatedAt).localeCompare(toText(right.updatedAt));
        return timeComparison || toText(left.id).localeCompare(toText(right.id));
      });
  }

  async function readAgentRunActivityFromPaths(sessionPaths) {
    const folder = sessionPaths.agentRunsRoot;
    const generation = agentRunActivityCache.get(folder)?.generation || 0;
    let identity = "";
    try {
      identity = fileIdentity(await stat(folder, { bigint: true }));
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    const cached = agentRunActivityCache.get(folder);
    if (cached && "active" in cached && cached.generation === generation && cached.identity === identity) {
      return { active: cached.active };
    }
    const active = (await readAgentRunsFromPaths(sessionPaths)).some((run) => run.active);
    // A run written while these were read leaves the answer to the next reader.
    if ((agentRunActivityCache.get(folder)?.generation || 0) === generation) {
      agentRunActivityCache.set(folder, { active, generation, identity });
    }
    return { active };
  }

  function forgetAgentRunActivity(sessionPaths) {
    const folder = sessionPaths.agentRunsRoot;
    agentRunActivityCache.set(folder, { generation: (agentRunActivityCache.get(folder)?.generation || 0) + 1 });
  }

  async function readBackgroundTaskFromPath(sessionPaths, taskId) {
    const normalizedTaskId = assertSafeBackgroundTaskId(taskId);
    const taskText = await readTextIfExists(backgroundTaskFilePath(sessionPaths, normalizedTaskId), sessionPaths.sessionRoot);
    if (!taskText) {
      return null;
    }
    try {
      const record = JSON.parse(taskText);
      return isPlainObject(record)
        ? {
            ...record,
            events: Array.isArray(record.events) ? record.events.filter(isPlainObject) : [],
            id: normalizedTaskId,
            status: normalizeBackgroundTaskStatus(record.status)
          }
        : null;
    } catch {
      throw vibe64Error(
        `Invalid vibe64 background task: ${normalizedTaskId}`,
        "vibe64_invalid_background_task"
      );
    }
  }

  async function readBackgroundTasksFromPaths(sessionPaths) {
    const taskNames = sortedFileNames(
      await readDirectoryEntries(sessionPaths.backgroundTasksRoot),
      (name) => name.endsWith(".json") && isSafeBackgroundTaskId(name.slice(0, -".json".length))
    );
    const tasks = await Promise.all(taskNames.map((fileName) => {
      return readBackgroundTaskFromPath(sessionPaths, fileName.slice(0, -".json".length));
    }));
    return tasks
      .filter(Boolean)
      .sort((left, right) => {
        const timeComparison = toText(left.updatedAt).localeCompare(toText(right.updatedAt));
        return timeComparison || toText(left.id).localeCompare(toText(right.id));
      });
  }

  function conversationPaths(sessionPaths, conversationId) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(String(conversationId || ""))) {
      throw vibe64Error("Invalid assistant conversation id.", "vibe64_invalid_conversation_id");
    }
    const root = path.join(sessionPaths.conversationsRoot, conversationId);
    return { ...sessionPaths, conversationRoot: root, conversationLogRoot: path.join(root, "conversation-log") };
  }

  /**
   * Where a temporary chat's or AI task's record is kept: with the session's trusted records in the editor's private
   * state (Core's trustedSessionRecords.js, trustedConversationRecordPath), since its routing request and goal and the
   * AI task's startedBy pick the person its turns, Save and Update act as; conversation.json in the conversation's own
   * folder only where the session keeps its trusted records there (metadataFilePath).
   * @param {object} sessionPaths
   * @param {string} conversationId
   */
  function conversationRecordPath(sessionPaths, conversationId) {
    const { conversationRoot } = conversationPaths(sessionPaths, conversationId);
    return sessionPaths.trustedRecordsRoot
      ? trustedConversationRecordPath(sessionPaths.trustedRecordsRoot, conversationId)
      : path.join(conversationRoot, "conversation.json");
  }

  /**
   * The ids of a session's conversations that have a record, from where their records are kept.
   * @param {object} sessionPaths
   * @param {(directoryPath: string) => Promise<import("node:fs").Dirent[]>} [readEntries] a state upgrade's checked reader
   */
  async function conversationIdsFromPaths(sessionPaths, readEntries = readDirectoryEntries) {
    if (!sessionPaths.trustedRecordsRoot) {
      return (await readEntries(sessionPaths.conversationsRoot)).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    }
    return (await readEntries(path.dirname(trustedConversationRecordPath(sessionPaths.trustedRecordsRoot, "x"))))
      .filter((entry) => entry.isFile() && /^[a-zA-Z0-9_-]{1,128}\.json$/u.test(entry.name))
      .map((entry) => entry.name.slice(0, -".json".length));
  }

  /**
   * A session's temporary chat and AI task records, oldest first.
   * @param {object} sessionPaths
   */
  async function readConversationsFromPaths(sessionPaths) {
    const ids = await conversationIdsFromPaths(sessionPaths);
    const records = await Promise.all(ids.map(async (conversationId) => {
      const text = await readTextIfExists(conversationRecordPath(sessionPaths, conversationId), sessionPaths.sessionRoot);
      if (!text) return null;
      let record;
      try {
        record = JSON.parse(text);
      } catch {
        record = null;
      }
      // The refusal names the chat, so the person can tell which record to repair.
      if (!isPlainObject(record) || typeof record.createdAt !== "string") {
        throw vibe64Error(`Invalid vibe64 conversation record: ${conversationId}`, "vibe64_invalid_conversation_record");
      }
      return record;
    }));
    return records.filter(Boolean).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async function readManifestFromPaths(sessionPaths) {
    const manifestText = await readTextIfExists(sessionPaths.manifestPath, sessionPaths.sessionRoot);
    try {
      return normalizeManifest(JSON.parse(manifestText));
    } catch {
      throw vibe64Error(`Invalid vibe64 session manifest: ${sessionPaths.sessionId}`, "vibe64_invalid_manifest");
    }
  }

  async function readSessionFromPaths(sessionPaths, archiveRecord = null) {
    const [
      manifest,
      status,
      metadata,
      agentRuns,
      backgroundTasks
    ] = await Promise.all([
      readManifestFromPaths(sessionPaths),
      readStatusFromPaths(sessionPaths),
      readMetadataFromPaths(sessionPaths),
      readAgentRunsFromPaths(sessionPaths),
      readBackgroundTasksFromPaths(sessionPaths)
    ]);
    const archived = Boolean(archiveRecord);
    const sessionName = await sessionNameForSession(sessionPaths, metadata);
    return {
      agentRuns,
      agentRunsRoot: archived ? "" : sessionPaths.agentRunsRoot,
      artifactsRoot: archived ? "" : sessionPaths.artifactsRoot,
      backgroundTasks,
      backgroundTasksRoot: archived ? "" : sessionPaths.backgroundTasksRoot,
      conversationLogRoot: archived ? "" : sessionPaths.conversationLogRoot,
      manifest,
      metadata,
      metadataRoot: archived ? "" : sessionPaths.metadataRoot,
      projectContextRoot: sessionPaths.projectContextRoot,
      ...sourceRootField,
      revision: revisionNumber(manifest.revision),
      sessionId: sessionPaths.sessionId,
      sessionName,
      pinnedSessionId: await readPinnedSessionId(),
      sessionRoot: archived ? "" : sessionPaths.sessionRoot,
      stateRoot: sessionPaths.stateRoot,
      status,
      updatedAt: toText(manifest.updatedAt || manifest.createdAt),
      ...(archived
        ? {
            archivePath: archiveRecord.archivePath,
            archiveStatus: archiveRecord.status,
            archived: true,
            archivedAt: toText(archiveRecord.archivedAt),
            archiveMetadataPath: archiveRecord.metadataPath
          }
        : {})
    };
  }

  async function readSessionSummaryFromPaths(sessionPaths) {
    const [
      manifest,
      status,
      metadata
    ] = await Promise.all([
      readManifestFromPaths(sessionPaths),
      readStatusFromPaths(sessionPaths),
      readMetadataFromPaths(sessionPaths)
    ]);
    const sessionName = await sessionNameForSession(sessionPaths, metadata);
    return {
      createdAt: toText(manifest.createdAt),
      manifest: {
        createdAt: toText(manifest.createdAt),
        revision: revisionNumber(manifest.revision),
        runtimeKind: toText(manifest.runtimeKind),
        updatedAt: toText(manifest.updatedAt || manifest.createdAt)
      },
      metadata,
      projectContextRoot: sessionPaths.projectContextRoot,
      ...sourceRootField,
      revision: revisionNumber(manifest.revision),
      sessionId: sessionPaths.sessionId,
      sessionName,
      pinnedSessionId: await readPinnedSessionId(),
      sessionRoot: sessionPaths.sessionRoot,
      stateRoot: sessionPaths.stateRoot,
      status,
      updatedAt: toText(manifest.updatedAt || manifest.createdAt)
    };
  }

  async function readPinnedSessionId() {
    const alias = storePaths.paths().currentSessionAliasPath;
    return alias ? readVibe64CurrentSessionAlias({ aliasPath: path.join(path.dirname(alias), "pinned") }) : "";
  }

  async function assertSessionNotPinned(sessionId) {
    if (await readPinnedSessionId() === sessionId) {
      throw vibe64Error("Unpin this session before archiving or renewing it.", "vibe64_session_pinned");
    }
  }

  return Object.freeze({
    assertSessionNotPinned,
    assertStoredLearningScope,
    conversationIdsFromPaths,
    conversationPaths,
    conversationRecordPath,
    forgetAgentRunActivity,
    readAgentRunActivityFromPaths,
    readAgentRunFromPath,
    readAgentRunsFromPaths,
    readBackgroundTaskFromPath,
    readBackgroundTasksFromPaths,
    readConversationsFromPaths,
    readManifestFromPaths,
    readMetadataFromPaths,
    readPinnedSessionId,
    readSessionFromPaths,
    readSessionSourceDescriptorFromPaths,
    readSessionSummaryFromPaths,
    readStatusFromPaths,
    readUnboundMetadataFromPaths
  });
}

export {
  createSessionRecordFiles
};
