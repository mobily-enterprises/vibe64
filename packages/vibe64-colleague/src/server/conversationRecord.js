import { createConversationStorage, prepareConversationRuntimeCopy } from "@jskit-ai/assistant-core/server/conversation";

const invalid = () => {
  throw new Error("Colleague history has an unsupported shape. Inspect it before upgrading.");
};
const RUNTIME_ID = /^[\w-]+(?::learn(?::[\w-]+)?)?(?::colleague_[\w-]+)?$/u;
const SCOPE_ID = /^colleague_[\w-]+$/u;

/** Whether a kept chat's message is the person's, with its receipt. */
export function hasUserReceipt(chat, messageId) {
  return chat.conversationLog.some(turn => turn.messages.some(message =>
    message.role === "user" && message.messageId === messageId && message.receipt !== false));
}

/**
 * What a record keeps of a chat it was started fresh from, since 27 Dec 2026 (20261227-colleague-archived-chats): what
 * the list of kept chats, a repeated Start fresh and the chat's owner read. The chat itself is in its own file
 * (archivedChatsFolder), written once. Its unconfirmed count never changes: a kept chat is read-only.
 */
export function archivedChatIndex(chat) {
  return {
    scopeId: chat.scopeId,
    runtimeId: chat.runtimeId,
    ...(Object.hasOwn(chat, "assistantSelection") ? { assistantSelection: chat.assistantSelection } : {}),
    archivedAt: chat.archivedAt,
    freshOperation: chat.freshOperation,
    unconfirmedCount: chat.unconfirmedMessages.filter(message => !hasUserReceipt(chat, message.messageId)).length
  };
}

/**
 * Every message ID a kept chat holds, which a send never reuses: its turns' messages, the unconfirmed messages the
 * browser reported and the requests its runtime (and each runtime before it) last sent.
 */
export function archivedChatMessageIds(chat) {
  const runtime = chat.conversationMetadata?.runtime;
  return [...new Set([
    ...chat.unconfirmedMessages.map(message => message.messageId),
    ...chat.conversationLog.flatMap(turn => turn.messages.map(message => message.messageId)),
    ...[runtime, ...(runtime?.predecessors || [])].map(segment => segment?.request?.messageId)
  ].filter(id => typeof id === "string" && id))];
}

/**
 * The record as releases before 27 Dec 2026 kept it, each chat it was started fresh from whole in its
 * previousConversations, as the released upgrades read and write it. The product record owns chat identities; JSKIT
 * still owns every canonical turn.
 */
export function validateColleagueConversationRecord(record, ownerKey) {
  const chat = value => {
    if (!value || typeof value.scopeId !== "string" || !/^colleague_[\w-]+$/u.test(value.scopeId) ||
        !Array.isArray(value.conversationLog) || value.conversationLog.some(turn =>
      !turn || typeof turn.turnId !== "string" || !Array.isArray(turn.messages) ||
          turn.messages.some(message => !message || typeof message.text !== "string" || typeof message.role !== "string")) ||
        (value.conversationSummary !== undefined && (typeof value.conversationSummary?.text !== "string" ||
          typeof value.conversationSummary.throughTurnId !== "string"))) invalid();
  };
  if (![1, 2, 3].includes(record?.schemaVersion)) invalid();
  chat(record);
  if (record.schemaVersion !== 3) return;
  if (!Array.isArray(record.previousConversations)) invalid();
  const scopes = new Set(), runtimes = new Set(), operations = new Set();
  for (const value of [record, ...record.previousConversations]) {
    chat(value);
    identity(value, ownerKey, scopes, runtimes);
  }
  for (const [index, old] of record.previousConversations.entries()) {
    archived(record, index, operations);
    if (!Array.isArray(old.unconfirmedMessages) || old.unconfirmedMessages.length > 8) invalid();
    const ids = new Set();
    for (const message of old.unconfirmedMessages) {
      if (!message || typeof message.messageId !== "string" || !message.messageId || message.messageId.length > 128 ||
          typeof message.clientId !== "string" || !message.clientId || message.clientId.length > 128 ||
          typeof message.text !== "string" || !message.text.trim() || message.text.length > 24000 ||
          message.source !== "client-reported" || message.status !== "unconfirmed" || ids.has(message.messageId)) invalid();
      ids.add(message.messageId);
    }
  }
}

/** A chat's identity: its runtime ID is its owner's (a Learn thread's owner key is <user>:learn or <user>:learn:<attemptId>). */
function identity(value, ownerKey, scopes, runtimes) {
  if (typeof value.scopeId !== "string" || !SCOPE_ID.test(value.scopeId) ||
      typeof value.runtimeId !== "string" || !RUNTIME_ID.test(value.runtimeId) ||
      (ownerKey && value.runtimeId !== ownerKey && value.runtimeId !== `${ownerKey}:${value.scopeId}`) ||
      scopes.has(value.scopeId) || runtimes.has(value.runtimeId)) invalid();
  scopes.add(value.scopeId);
  runtimes.add(value.runtimeId);
}

/** A kept chat's time and the Start fresh that kept it, which named the chat after it. */
function archived(record, index, operations) {
  const old = record.previousConversations[index];
  if (typeof old.archivedAt !== "string" || !Number.isFinite(Date.parse(old.archivedAt)) ||
      !old.freshOperation || typeof old.freshOperation.operationId !== "string" ||
      !old.freshOperation.operationId || old.freshOperation.operationId.length > 128 ||
      old.freshOperation.conversationId !== (record.previousConversations[index + 1]?.scopeId || record.scopeId) ||
      operations.has(old.freshOperation.operationId)) invalid();
  operations.add(old.freshOperation.operationId);
}

/**
 * The record as Colleague keeps it since 27 Dec 2026: its current chat, and for each chat it was started fresh from
 * only its index entry (archivedChatIndex), the chat itself in its own file.
 */
export function validateColleagueRecord(record, ownerKey) {
  if (record?.schemaVersion !== 3 || !Array.isArray(record.previousConversations)) invalid();
  validateColleagueConversationRecord({ ...record, previousConversations: [] }, ownerKey);
  const scopes = new Set([record.scopeId]), runtimes = new Set([record.runtimeId]), operations = new Set();
  for (const [index, old] of record.previousConversations.entries()) {
    if (!old || Object.hasOwn(old, "conversationLog") || !Number.isInteger(old.unconfirmedCount) || old.unconfirmedCount < 0 ||
        old.unconfirmedCount > 8) invalid();
    identity(old, ownerKey, scopes, runtimes);
    archived(record, index, operations);
  }
}

/** A chat Start fresh keeps, whole, as its own file holds it: checked as the record it leaves names it. */
export function validateArchivedChat(chat, record, ownerKey) {
  validateColleagueConversationRecord({ ...record, previousConversations: [chat] }, ownerKey);
}

/** Whether a record still keeps a chat whole, as releases before 27 Dec 2026 kept them: its state upgrade moves it. */
export function keepsArchivedChatsWhole(record) {
  return Array.isArray(record?.previousConversations) && record.previousConversations.some(old => Object.hasOwn(old || {}, "conversationLog"));
}

/**
 * Explicit offline copy; never called by normal loading or recovery. The chats a record was started fresh from are
 * read-only, in files of their own, which a copy takes as they are.
 */
export async function prepareCopiedColleagueConversation(record, ownerKey, { at }) {
  if (record?.schemaVersion !== 3) throw new Error("Upgrade the parent's Colleague history before copying it.");
  validateColleagueRecord(record, ownerKey);
  const copy = structuredClone(record);
  if (copy.summaryHelper) copy.summaryHelper.executionId = "";
  const storage = createConversationStorage({
    readRecord: async () => ({
      metadata: copy.conversationMetadata || {},
      turns: new Map(copy.conversationLog.map(turn => [turn.turnId, turn])),
      ...(copy.conversationSummary ? { summary: copy.conversationSummary } : {})
    }),
    async writeRecord(_key, { metadata, summary }, transaction) {
      copy.conversationMetadata = metadata;
      if (summary) copy.conversationSummary = summary;
      // With their revision stamps, as Colleague saves them, so the cursors copied in its metadata still match it.
      copy.conversationLog = (await transaction.readChangesAfter(-1)).turns;
    }
  });
  await storage.write(copy.runtimeId, transaction => prepareConversationRuntimeCopy(transaction, { at }));
  if (copy.status === "working") {
    copy.status = "interrupted";
    copy.error = "Copied into a stopped development environment.";
  }
  for (const watch of copy.watches || []) {
    if (["active", "pending"].includes(watch.status)) watch.status = "paused";
  }
  for (const assignment of copy.assignments || []) {
    if (["active", "waiting"].includes(assignment.status)) {
      assignment.status = "needs-user";
      assignment.summary = "Copied assignment is paused. Inspect its target before continuing.";
    }
  }
  // These are queued notifications that could otherwise launch an autonomous
  // turn when the copied user's browser reconnects; written history is retained.
  copy.observations = [];
  return copy;
}
