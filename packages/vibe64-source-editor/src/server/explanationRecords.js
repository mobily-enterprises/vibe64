import { readFile, rm } from "node:fs/promises";
import path from "node:path";

import { writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isMissingPathError } from "@local/vibe64-core/server/core";
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";

import { sourceEditorExecutionProfileSnapshot } from "./explanationProfile.js";
import { positiveInteger, SOURCE_EDITOR_EXPLANATION_PROMPT_VERSION, sourceEditorExplanationMessageId } from "./explanationText.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeSourceEditorRelativePath, sourceEditorError, sourceEditorLanguageForPath } from "./sourceFiles.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  forgetHelperExecution,
  keepHelperExecution,
  keepHelperOwner,
  keptHelperOwner,
  projectHelperExecutions,
  provenHelperExecution
} from "@local/vibe64-terminals/server/helperExecutions";

/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {Map<string, object>} SourceEditorExplanationChats - each explanation in memory, by project, session and explanation id */
/** @typedef {Map<string, string>} SourceEditorExplanationOwners - the identity of each explanation's owner, by the same key */

// Saved source explanations and their cleanup ledger: the record each
// explanation keeps, normalization, and the helper threads still to delete.
const SOURCE_EDITOR_EXPLANATION_CLEANUP_FILE = "source-editor-explanation-cleanup.json";

const SOURCE_EDITOR_EXPLANATION_CLEANUP_MAX_AGE_MS = 30 * 60 * 1000;
// A record that changed only its time is written again once it is this old, so cleanup, which reads its age, never
// mistakes a streaming explanation for an abandoned one, and a stream's progress events do not rewrite the ledger each.
const SOURCE_EDITOR_EXPLANATION_CLEANUP_REFRESH_MS = 60 * 1000;

// readable-check: allow no-process-state - per-process: orders this process's rewrites of each explanation cleanup ledger, one after another
const sourceEditorExplanationCleanupQueues = new Map();

function normalizeSourceEditorExplanationId(value = "") {
  const id = toText(value);
  if (!/^[a-z0-9_-]+$/u.test(id)) {
    throw sourceEditorError("Invalid source explanation id.", "vibe64_source_explanation_id_invalid");
  }
  return id;
}

function sourceEditorExplanationMemoryKey(context = {}, explanationId = "") {
  return `${currentProjectScopeKey()}\0${toText(context.sessionId)}:${normalizeSourceEditorExplanationId(explanationId)}`;
}

function sourceEditorExplanationNotFound(explanationId = "") {
  return sourceEditorError("Source explanation was not found.", "vibe64_source_explanation_not_found", {
    explanationId
  }, 404);
}

// An explanation belongs to the person who started it, decided from the signed-in person
// (`context.agentAccountIdentity`), never from the ids the browser sends. Its owner is kept in
// memory while it lives (`explanationOwners`, by its memory key) and on its helper in the cleanup
// ledger, which outlives a restart. A person's request sees and changes only their own
// explanations; only closing the session (`context.allExplanations`) reaches every one.
function sourceEditorExplanationOwnedBy(context = {}, owner = "") {
  return context.allExplanations === true || toText(owner) === toText(context.agentAccountIdentity);
}

function sourceEditorCleanupRecordOwner(record = {}) {
  return toText(record.helper?.actorIdentity);
}

/**
 * Refuses, as not found, an explanation that another person owns, then records the caller as the
 * owner of the explanation it starts or continues.
 * @param {object} context
 * @param {string} explanationId
 * @param {object} stores
 * @param {SourceEditorExplanationChats} stores.explanationChats
 * @param {SourceEditorExplanationOwners} stores.explanationOwners
 * @param {Map<string, object>} stores.explanationTurns
 * @param {boolean} [stores.claim]
 */
async function requireSourceEditorExplanationOwner(context = {}, explanationId = "", {
  claim = false,
  explanationChats,
  explanationOwners,
  explanationTurns
} = {}) {
  const key = sourceEditorExplanationMemoryKey(context, explanationId);
  const id = normalizeSourceEditorExplanationId(explanationId);
  const ledgerRecord = (await readSourceEditorExplanationCleanupRecords(context)).find((record) => record.id === id);
  if (explanationOwners.has(key) && !explanationChats.has(key) && !explanationTurns.has(key) && !ledgerRecord) {
    explanationOwners.delete(key);
  }
  const owners = [
    ...(explanationOwners.has(key) ? [explanationOwners.get(key)] : []),
    ...(explanationTurns.has(key) ? [explanationTurns.get(key).actorIdentity] : []),
    ...(ledgerRecord ? [sourceEditorCleanupRecordOwner(ledgerRecord)] : [])
  ];
  if (owners.some((owner) => !sourceEditorExplanationOwnedBy(context, owner))) {
    throw sourceEditorExplanationNotFound(explanationId);
  }
  if (claim) {
    explanationOwners.set(key, toText(context.agentAccountIdentity));
  }
}

/**
 * The caller's own explanation turns, for a cleanup that may stop only those.
 * @param {object} context
 * @param {Map<string, object>} explanationTurns
 * @param {SourceEditorExplanationOwners} explanationOwners
 */
function ownedSourceEditorExplanationTurns(context = {}, explanationTurns, explanationOwners) {
  return new Map([...explanationTurns].filter(([key, task]) => (
    sourceEditorExplanationOwnedBy(context, task.actorIdentity) &&
    (!explanationOwners.has(key) || sourceEditorExplanationOwnedBy(context, explanationOwners.get(key)))
  )));
}

/**
 * Forgets the owners of this session's explanations that are gone from memory and from the turns.
 * @param {object} context
 * @param {object} stores
 * @param {SourceEditorExplanationChats} stores.explanationChats
 * @param {SourceEditorExplanationOwners} stores.explanationOwners
 * @param {Map<string, object>} stores.explanationTurns
 */
function forgetSourceEditorExplanationOwners(context = {}, {
  explanationChats,
  explanationOwners,
  explanationTurns
} = {}) {
  const sessionPrefix = `${currentProjectScopeKey()}\0${toText(context.sessionId)}:`;
  for (const key of [...explanationOwners.keys()]) {
    if (key.startsWith(sessionPrefix) && !explanationChats.has(key) && !explanationTurns.has(key)) {
      explanationOwners.delete(key);
    }
  }
}

function sourceEditorExplanationCleanupPath(context = {}) {
  return path.join(context.sourceEditorTempRoot, SOURCE_EDITOR_EXPLANATION_CLEANUP_FILE);
}

function normalizeSourceEditorCleanupRecord(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  let id = "";
  try {
    id = normalizeSourceEditorExplanationId(source.id);
  } catch {
    return null;
  }
  const agentThreadId = toText(source.agentThreadId);
  if (!agentThreadId && !source.helper) {
    return null;
  }
  return {
    ...(source.helper ? { helper: structuredClone(source.helper) } : {}),
    agentThreadId,
    agentTurnId: toText(source.agentTurnId),
    createdAt: toText(source.createdAt),
    id,
    originId: toText(source.originId),
    sessionId: toText(source.sessionId),
    sourcePath: toText(source.sourcePath),
    status: toText(source.status || "ready"),
    updatedAt: toText(source.updatedAt)
  };
}

function sourceEditorCleanupRecordFromExplanation(context = {}, explanation = {}) {
  const record = explanation;
  return normalizeSourceEditorCleanupRecord({
    ...(context.assistantHelper && context.explanationId === record.id ? { helper: context.assistantHelper } : {}),
    agentThreadId: record.agentThreadId,
    agentTurnId: record.agentTurnId,
    createdAt: record.createdAt,
    id: record.id,
    originId: record.ownerOriginId,
    sessionId: context.sessionId,
    sourcePath: record.sourceRange?.path,
    status: record.status,
    updatedAt: record.updatedAt
  });
}

function sourceEditorCleanupLedgerPayload(records = []) {
  const byId = new Map();
  for (const record of records) {
    const normalized = normalizeSourceEditorCleanupRecord(record);
    if (normalized) {
      byId.set(normalized.id, normalized);
    }
  }
  return {
    records: [...byId.values()].sort((left, right) => left.id.localeCompare(right.id)),
    version: 1
  };
}

async function readSourceEditorExplanationCleanupRecords(context = {}) {
  const ledgerPath = sourceEditorExplanationCleanupPath(context);
  if (!ledgerPath) {
    return [];
  }
  try {
    const text = await readFile(ledgerPath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw sourceEditorError(
        "Explanations are unavailable in this session because its helper list is damaged. Ask the workspace owner to repair or remove it, or start a new session.",
        "vibe64_source_explanation_ledger_invalid",
        { file: SOURCE_EDITOR_EXPLANATION_CLEANUP_FILE },
        409
      );
    }
    const rawRecords = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.records) ? parsed.records : []);
    return sourceEditorCleanupLedgerPayload(rawRecords).records;
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
}

async function writeSourceEditorExplanationCleanupRecords(context = {}, records = []) {
  const ledgerPath = sourceEditorExplanationCleanupPath(context);
  if (!ledgerPath) {
    return [];
  }
  const payload = sourceEditorCleanupLedgerPayload(records);
  if (!payload.records.length) {
    await rm(ledgerPath, {
      force: true
    });
    return payload.records;
  }
  await writeJsonFileAtomic(ledgerPath, payload);
  return payload.records;
}

function mutateSourceEditorExplanationCleanupRecords(context = {}, transform = (records) => records) {
  const ledgerPath = sourceEditorExplanationCleanupPath(context);
  if (!ledgerPath) {
    return Promise.resolve([]);
  }
  const previous = sourceEditorExplanationCleanupQueues.get(ledgerPath) || Promise.resolve();
  const queued = previous
    .catch(() => null)
    .then(async () => {
      // The caller sees and rewrites only its own records; every other person's stays as it is.
      const allRecords = await readSourceEditorExplanationCleanupRecords(context);
      const owned = (record) => sourceEditorExplanationOwnedBy(context, sourceEditorCleanupRecordOwner(record));
      const records = allRecords.filter(owned);
      const nextRecords = await transform(records);
      // The transform's own records back, unchanged: nothing to write.
      if (nextRecords === records) return records;
      const written = await writeSourceEditorExplanationCleanupRecords(context, [
        ...(Array.isArray(nextRecords) ? nextRecords : records),
        ...allRecords.filter((record) => !owned(record))
      ]);
      return written.filter(owned);
    });
  const stored = queued
    .catch(() => null)
    .finally(() => {
      if (sourceEditorExplanationCleanupQueues.get(ledgerPath) === stored) {
        sourceEditorExplanationCleanupQueues.delete(ledgerPath);
      }
    });
  sourceEditorExplanationCleanupQueues.set(ledgerPath, stored);
  return queued;
}

async function upsertSourceEditorExplanationCleanupRecord(context = {}, explanation = {}) {
  const cleanupRecord = sourceEditorCleanupRecordFromExplanation(context, explanation);
  if (!cleanupRecord) {
    return;
  }
  // The helper is this request's own: its execution id is the one its turn reported, or one the ledger's reader proved,
  // and its conversation and AI the ones its turn reported or its kept owner named (provenSourceEditorHelper). Its
  // owner is kept before the ledger names it.
  const helper = cleanupRecord.helper;
  if (helper) {
    const kept = projectHelperExecutions(context.runtime.stateRoot);
    await keepHelperOwner(kept, helper.scope.id, {
      conversationId: helper.conversationId,
      selection: helper.selection,
      executionProfile: helper.executionProfile ?? null
    });
    if (helper.executionId) await keepHelperExecution(kept, helper.scope.id, helper.executionId);
  }
  await mutateSourceEditorExplanationCleanupRecords(context, (records) => {
    const existing = records.find((record) => record.id === cleanupRecord.id);
    const next = { ...existing, ...cleanupRecord };
    if (existing && sourceEditorCleanupRecordOnlyRetimed(existing, next)) return records;
    return [...records.filter((record) => record.id !== cleanupRecord.id), next];
  });
}

/**
 * True when `next` differs from the stored `existing` record only by a newer time that cleanup's age does not need
 * yet: every streamed progress event writes its explanation again, changing nothing in the ledger but its time.
 */
function sourceEditorCleanupRecordOnlyRetimed(existing, next) {
  const { updatedAt: existingAt, ...existingRest } = existing;
  const { updatedAt: nextAt, ...nextRest } = next;
  if (JSON.stringify(existingRest) !== JSON.stringify(nextRest)) return false;
  const existingMs = Date.parse(existingAt);
  const nextMs = Date.parse(nextAt);
  return Number.isFinite(existingMs) && Number.isFinite(nextMs) &&
    nextMs - existingMs < SOURCE_EDITOR_EXPLANATION_CLEANUP_REFRESH_MS;
}

async function removeSourceEditorExplanationCleanupRecord(context = {}, explanationId = "") {
  let normalizedId = "";
  try {
    normalizedId = normalizeSourceEditorExplanationId(explanationId);
  } catch {
    return;
  }
  let removed;
  await mutateSourceEditorExplanationCleanupRecords(context, (records) => {
    removed = records.find((record) => record.id === normalizedId);
    return records.filter((record) => record.id !== normalizedId);
  });
  if (removed?.helper) await removeSourceEditorHelper(context, removed.helper);
}

/**
 * Removes a closed helper's folder and forgets its execution.
 */
async function removeSourceEditorHelper(context, helper) {
  await removeTree(sourceEditorHelperRoot(context, helper));
  await forgetHelperExecution(projectHelperExecutions(context.runtime.stateRoot), helper.scope.id);
}

/**
 * The helper a ledger record names, with its execution id only when it is the one the helper's turn reported, and the
 * conversation, AI selection and profile its kept owner names in place of the record's. The ledger is in the editor's
 * temporary folder, which every session can write, as the editor's own account: a record naming another session's
 * execution, or another conversation or AI, or one the session made up, stops and deletes nothing of theirs (Terminals'
 * helperExecutions.js). With no kept owner the helper has no conversation, and keeps the record's selection only for
 * a follow-up, which checks it against the person's own AI before it runs.
 */
async function provenSourceEditorHelper(context, helper) {
  const stateRoot = context.runtime?.stateRoot;
  const kept = stateRoot ? projectHelperExecutions(stateRoot) : "";
  const id = toText(helper.scope?.id);
  const executionId = kept ? await provenHelperExecution(kept, id, toText(helper.executionId)) : "";
  const owner = kept ? await keptHelperOwner(kept, id) : null;
  return {
    ...helper,
    executionId,
    conversationId: owner?.conversationId || "",
    ...(owner ? { selection: owner.selection, executionProfile: owner.executionProfile } : {})
  };
}

/**
 * The kept owner of a ledger record's helper (Terminals' helperExecutions.js), or null when none is kept: such a
 * helper is closed with no native call.
 */
function sourceEditorHelperOwner(context, helper) {
  return keptHelperOwner(projectHelperExecutions(context.runtime.stateRoot), toText(helper.scope?.id));
}

function sourceEditorHelperRoot(context, helper) {
  const root = path.join(context.runtime.stateRoot, "assistant-helpers", helper.scope.id);
  if (!/^source_[a-f0-9-]+$/u.test(helper.scope.id) || helper.scope.workdir !== path.join(root, "workdir") ||
      helper.scope.runtimeRoot !== path.join(root, "runtime")) {
    throw sourceEditorError("The source explanation has invalid cleanup paths.", "vibe64_source_explanation_cleanup_failed");
  }
  return root;
}

async function readSourceEditorExplanationCleanupRecord(context = {}, explanationId = "") {
  const normalizedId = normalizeSourceEditorExplanationId(explanationId);
  const record = (await readSourceEditorExplanationCleanupRecords(context))
    .find((entry) => entry.id === normalizedId &&
      sourceEditorExplanationOwnedBy(context, sourceEditorCleanupRecordOwner(entry))) || null;
  return record?.helper ? { ...record, helper: await provenSourceEditorHelper(context, record.helper) } : record;
}

/**
 * @param {object} [context]
 * @param {object} [record]
 * @param {object} [options]
 * @param {TerminalsService} options.terminals
 */
async function deleteSourceEditorExplanationAgentThread(context = {}, record = {}, {
  terminals
} = {}) {
  if (record.helper) {
    sourceEditorHelperRoot(context, record.helper);
    // Only the conversation, with the AI, its own turn reported: a helper with no kept owner makes no native call.
    const owner = await sourceEditorHelperOwner(context, record.helper);
    if (!owner) return { ok: true, status: "notFound", threadId: "" };
    const helper = await provenSourceEditorHelper(context, record.helper);
    const deleted = await terminals.deleteEphemeralAgentConversation(helper.scope, {
      conversationId: owner.conversationId,
      cleanupExecutionId: helper.executionId,
      ...(owner.executionProfile ? { executionProfile: owner.executionProfile } : {})
    }, { assistantSelection: owner.selection, vibe64User: context.vibe64User });
    if (deleted?.ok !== true) {
      const reason = String(deleted?.error || "").trim().slice(0, 512).replace(/[.\s]+$/u, "");
      throw sourceEditorError(
        `The source explanation helper could not be closed${reason ? `: ${reason}` : ""}.`,
        deleted?.code || "vibe64_source_explanation_agent_cleanup_unconfirmed"
      );
    }
    return deleted;
  }
  // A record with no helper (one naming only a thread) has no kept owner, so nothing the editor kept names a
  // conversation to delete: the ledger's own thread id, a session's to write, is never handed to the session's agent.
  return { ok: true, status: "notFound", threadId: "" };
}

/**
 * @param {object} [context]
 * @param {string} [explanationId]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 */
async function readSourceEditorExplanationRecord(context = {}, explanationId = "", {
  explanationChats
} = {}) {
  const record = explanationChats.get(sourceEditorExplanationMemoryKey(context, explanationId));
  if (!record) {
    throw sourceEditorError("Source explanation was not found. Explain the code again to start a new one.", "vibe64_source_explanation_not_found", {
      explanationId
    }, 404);
  }
  return normalizeSourceEditorExplanation(record);
}

/**
 * @param {object} [context]
 * @param {object} [explanation]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 */
async function writeSourceEditorExplanation(context = {}, explanation = {}, {
  explanationChats
} = {}) {
  const record = normalizeSourceEditorExplanation({
    ...explanation,
    updatedAt: new Date().toISOString()
  });
  if (context.assistantHelper && context.explanationId === record.id) {
    context.assistantHelper.conversationId = record.agentThreadId || context.assistantHelper.conversationId;
    context.assistantHelper.runId = record.agentTurnId || context.assistantHelper.runId;
  }
  explanationChats.set(sourceEditorExplanationMemoryKey(context, record.id), record);
  await upsertSourceEditorExplanationCleanupRecord(context, record);
  return record;
}

/**
 * @param {object} [context]
 * @param {string} [explanationId]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 */
async function readStoppedSourceEditorExplanation(context = {}, explanationId = "", options = {}) {
  const {
    explanationChats
  } = options;
  try {
    const record = await readSourceEditorExplanationRecord(context, explanationId, {
      explanationChats
    });
    return ["stopping", "stopped"].includes(record.status) ? record : null;
  } catch {
    return null;
  }
}

function normalizeSourceEditorExplanation(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const sourceRange = source.sourceRange && typeof source.sourceRange === "object" && !Array.isArray(source.sourceRange)
    ? source.sourceRange
    : {};
  return {
    agentThreadId: toText(source.agentThreadId),
    agentSettings: null,
    agentTurnId: toText(source.agentTurnId),
    body: String(source.body || ""),
    createdAt: toText(source.createdAt),
    engine: toText(source.engine || (source.agentThreadId ? "agent-chat" : "")),
    error: String(source.error || ""),
    executionProfile: sourceEditorExecutionProfileSnapshot(source.executionProfile),
    followups: normalizeSourceEditorFollowups(source.followups),
    id: normalizeSourceEditorExplanationId(source.id),
    messages: normalizeSourceEditorMessages(source.messages),
    model: toText(source.model || "agent-chat"),
    ownerOriginId: toText(source.ownerOriginId || source.originId),
    promptVersion: toText(source.promptVersion || SOURCE_EDITOR_EXPLANATION_PROMPT_VERSION),
    sourceRange: {
      endColumn: positiveInteger(sourceRange.endColumn, 1),
      endLine: positiveInteger(sourceRange.endLine, 1),
      fileHash: toText(sourceRange.fileHash),
      language: toText(sourceRange.language || sourceEditorLanguageForPath(sourceRange.path)),
      path: normalizeSourceEditorRelativePath(sourceRange.path),
      scope: toText(sourceRange.scope || "selection"),
      ...(["description", "steps"].includes(sourceRange.presentation) ? { presentation: sourceRange.presentation } : {}),
      ...(sourceRange.symbolId ? { symbolId: toText(sourceRange.symbolId) } : {}),
      selectedTextHash: toText(sourceRange.selectedTextHash),
      startColumn: positiveInteger(sourceRange.startColumn, 1),
      startLine: positiveInteger(sourceRange.startLine, 1)
    },
    stale: source.stale === true,
    staleReason: toText(source.staleReason),
    status: toText(source.status || "ready"),
    summary: String(source.summary || ""),
    title: toText(source.title || "Code explanation"),
    updatedAt: toText(source.updatedAt)
  };
}

function normalizeSourceEditorFollowups(value = []) {
  return (Array.isArray(value) ? value : [])
    .map((entry) => {
      const role = toText(entry?.role);
      const text = String(entry?.text || "");
      if (!["assistant", "user"].includes(role) || !text.trim()) {
        return null;
      }
      return {
        createdAt: toText(entry.createdAt),
        id: toText(entry.id) || sourceEditorExplanationMessageId(),
        role,
        text
      };
    })
    .filter(Boolean);
}

function normalizeSourceEditorMessages(value = []) {
  return (Array.isArray(value) ? value : [])
    .map((entry) => {
      const role = toText(entry?.role);
      const text = String(entry?.text || "");
      const status = toText(entry.status || "complete");
      if (!["assistant", "user"].includes(role) || (!text.trim() && status === "complete")) {
        return null;
      }
      return {
        createdAt: toText(entry.createdAt),
        id: toText(entry.id) || sourceEditorExplanationMessageId(),
        role,
        status,
        text
      };
    })
    .filter(Boolean);
}

function sourceEditorCleanupActiveIds(value = []) {
  return new Set((Array.isArray(value) ? value : [])
    .map((id) => {
      try {
        return normalizeSourceEditorExplanationId(id);
      } catch {
        return "";
      }
    })
    .filter(Boolean));
}

function sourceEditorCleanupRecordAgeMs(record = {}, nowMs = Date.now()) {
  const timestampMs = Date.parse(record.updatedAt || record.createdAt || "");
  return Number.isFinite(timestampMs) ? Math.max(0, nowMs - timestampMs) : Number.POSITIVE_INFINITY;
}

function shouldCleanupSourceEditorExplanationRecord(record = {}, options = {}) {
  const {
    activeIds = new Set(),
    nowMs = Date.now(),
    originId = ""
  } = options;
  if (activeIds.has(record.id)) {
    return false;
  }
  const recordOriginId = toText(record.originId);
  const requestedOriginId = toText(originId);
  if (requestedOriginId && recordOriginId && requestedOriginId === recordOriginId) {
    return true;
  }
  return sourceEditorCleanupRecordAgeMs(record, nowMs) >= SOURCE_EDITOR_EXPLANATION_CLEANUP_MAX_AGE_MS;
}

export {
  deleteSourceEditorExplanationAgentThread,
  forgetSourceEditorExplanationOwners,
  mutateSourceEditorExplanationCleanupRecords,
  normalizeSourceEditorExplanation,
  normalizeSourceEditorExplanationId,
  normalizeSourceEditorFollowups,
  normalizeSourceEditorMessages,
  ownedSourceEditorExplanationTurns,
  readSourceEditorExplanationCleanupRecord,
  readSourceEditorExplanationRecord,
  readStoppedSourceEditorExplanation,
  removeSourceEditorExplanationCleanupRecord,
  removeSourceEditorHelper,
  requireSourceEditorExplanationOwner,
  shouldCleanupSourceEditorExplanationRecord,
  sourceEditorCleanupActiveIds,
  sourceEditorExplanationMemoryKey,
  sourceEditorExplanationOwnedBy,
  sourceEditorHelperRoot,
  upsertSourceEditorExplanationCleanupRecord,
  writeSourceEditorExplanation
};
