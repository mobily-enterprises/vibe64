import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  conversationMessageIdentity,
  conversationMessageVersion,
  createConversationStorage,
  createConversationStreams,
  createConversationTranscript
} from "@jskit-ai/assistant-core/server/conversation";
import { isMissingPathError, isPlainObject, vibe64Error } from "@local/vibe64-core/server/core";
import { parseIntegrationSetupRequest } from "../shared/integrationSetupRequest.js";
import {
  VIBE64_ASSISTANT_ENGINE_ID_SET,
  defineVibe64AssistantSelection,
  vibe64AssistantSelectionFromMetadata
} from "../shared/assistantSelection.js";
import { normalizeVibe64ConversationAttachments } from "../shared/conversationAttachments.js";
import { writePrivateTextFile } from "./sessionFiles.js";
import {
  CONVERSATION_MESSAGE_FILE_PATTERN,
  CONVERSATION_TURN_ATTACHMENTS_FILE,
  CONVERSATION_TURN_ID_PATTERN,
  CONVERSATION_TURN_METADATA_FILE,
  UUID_V4_PATTERN
} from "./sessionRecordRules.js";
import {
  conversationTurnRoot,
  isoFromConversationTimestamp,
  readDirectoryEntries,
  readTextIfExists,
  removeSessionFile,
  SESSION_FOLDER_FILES,
  sessionFolderPath,
  sortedFileNames,
  writeSessionFile
} from "./sessionStoreLayout.js";
import {
  HISTORY_DIRECTORY,
  createChatHistory,
  readOnceMoreIfHistoryMoved,
  turnFact,
  turnFacts,
  writeConversationRecord
} from "./sessionTranscriptHistory.js";
import {
  LEGACY_TRANSCRIPT_FILE,
  TRANSCRIPT_LOG_FILE,
  conversationUpgradeRequired,
  emptyTranscriptRecord,
  readTranscriptLog,
  unsupportedTranscript
} from "./sessionTranscriptLog.js";
import { enqueueSessionMutation } from "./sessionStoreLocks.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { rmBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { trustedConversationFolder } from "@local/vibe64-core/server/trustedSessionRecords";

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./types.js").SessionArchiveAccess} SessionArchiveAccess */
/** @typedef {import("./types.js").SessionRecords} SessionRecords */

const conversationStreams = createConversationStreams();
const conversationMessageIds = new WeakMap();
// The session folders a chat read opens in an archived session (sessionArchiveAccess.js's parts): Main chat's
// transcript and the temporary chats' folders, or only the latter for their records.
const TRANSCRIPTS = Object.freeze({ parts: ["conversation-log", "conversations"] });
const CONVERSATIONS = Object.freeze({ parts: ["conversations"] });

function conversationRecordHasMessage(record, messageId) {
  let ids = conversationMessageIds.get(record);
  if (!ids) {
    ids = new Set();
    for (const turn of record.turns.values()) {
      for (const message of turn.messages) if (message.messageId) ids.add(message.messageId);
    }
    conversationMessageIds.set(record, ids);
  }
  return Boolean(messageId) && ids.has(messageId);
}

function validIntegrationSetupCompletion(value) {
  return typeof value.configurationHash === "string" && /^[a-f0-9]{64}$/u.test(value.configurationHash) &&
    typeof value.verifiedAt === "string" && Number.isFinite(Date.parse(value.verifiedAt));
}

function validIntegrationContinuation(value) {
  if (!isPlainObject(value)) return false;
  if (value.status === "pending") return Object.keys(value).length === 1;
  return Object.keys(value).length === 3 && ["sending", "accepted"].includes(value.status) &&
    VIBE64_ASSISTANT_ENGINE_ID_SET.has(value.engineId) &&
    typeof value.threadId === "string" && value.threadId.trim() === value.threadId && value.threadId.length > 0;
}

function normalizeConversationTurnMetadata(value = null) {
  if (!isPlainObject(value)) {
    throw vibe64Error(
      "Conversation turn metadata must be an object.",
      "vibe64_invalid_conversation_turn_metadata"
    );
  }
  const other = { ...value };
  for (const key of [
    "actorDisplayName",
    "actorId",
    "engineId",
    "assistantSelection",
    "assistantRouting",
    "nativeMessageVersions"
  ]) delete other[key];
  return {
    ...other,
    actorDisplayName: toText(value.actorDisplayName),
    actorId: toText(value.actorId),
    ...(VIBE64_ASSISTANT_ENGINE_ID_SET.has(value.engineId) ? { engineId: value.engineId } : {}),
    ...(value.assistantSelection ? { assistantSelection: defineVibe64AssistantSelection(value.assistantSelection) } : {}),
    ...(isPlainObject(value.assistantRouting) &&
      ["senior", "junior", "fix", "helper", "review", "deslop", "ui_pass", "pass"].includes(value.assistantRouting.resolvedMode) ? {
          assistantRouting: Object.fromEntries(["requestedMode", "resolvedMode", "reason", "parentMessageId", "settingsRevision"]
            .filter((key) => value.assistantRouting[key] !== undefined).map((key) => [key, value.assistantRouting[key]]))
        } : {}),
    ...(isPlainObject(value.nativeMessageVersions) ? {
      nativeMessageVersions: Object.fromEntries(Object.entries(value.nativeMessageVersions)
        .filter(([, version]) => typeof version === "string" && /^[a-f0-9]{64}$/u.test(version)))
    } : {})
  };
}

/**
 * The chat's saved current file (`conversation-log/transcript.jsonl`, see
 * sessionTranscriptLog.js) as `{ saved, record }`: saved is what the next
 * append starts from, null while the chat has no transcript yet. Its older
 * turns are its history (sessionTranscriptHistory.js), which the record's
 * header describes. A chat still in a previous release's shape is refused
 * until the offline upgrade has converted it; reading never converts it.
 */
async function readConversationRecord(sessionPaths) {
  try {
    const saved = await readTranscriptLog(path.join(sessionPaths.conversationLogRoot, TRANSCRIPT_LOG_FILE), sessionPaths.sessionRoot);
    return { saved, record: saved.record };
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
  const entries = await readDirectoryEntries(sessionPaths.conversationLogRoot);
  if (entries.some((entry) => CONVERSATION_TURN_ID_PATTERN.test(entry.name) ||
    [LEGACY_TRANSCRIPT_FILE, "rewound.json", "message-ids.json"].includes(entry.name))) {
    throw conversationUpgradeRequired();
  }
  // History without the current file that names it is damage, never an empty chat.
  if (entries.some((entry) => entry.name === HISTORY_DIRECTORY)) throw unsupportedTranscript();
  return { saved: null, record: emptyTranscriptRecord() };
}

/** Writes a JSON file of a chat's turn, in the session's own folder, through its folders held open (writeSessionFile). */
function writeTurnJson(sessionPaths, turnId, fileName, value) {
  return writeSessionFile(
    sessionPaths.sessionRoot,
    path.join(conversationTurnRoot(sessionPaths, turnId), fileName),
    `${JSON.stringify(value, null, 2)}\n`
  );
}

/**
 * Conversation storage: transcripts and their turns, integration setup
 * requests, a session's conversations and their live streams.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionRecordFiles} dependencies.recordFiles
 * @param {SessionArchiveAccess} dependencies.archiveAccess
 * @param {SessionRecords} dependencies.sessionRecords
 */
function createSessionConversationStore({
  state,
  storePaths,
  recordFiles,
  archiveAccess,
  sessionRecords
}) {
  async function readConversationMessage(sessionPaths, turnId, fileName) {
    const match = toText(fileName).match(CONVERSATION_MESSAGE_FILE_PATTERN);
    if (!match) {
      return null;
    }
    const messageId = toText(match[3]);
    return {
      at: isoFromConversationTimestamp(match[2]),
      role: match[1],
      text: toText(await readTextIfExists(path.join(conversationTurnRoot(sessionPaths, turnId), fileName), sessionPaths.sessionRoot)),
      ...(messageId ? { messageId } : {})
    };
  }

  /** One conversation turn read from its per-turn message files, the layout the transcript state upgrade reads. */
  async function readConversationTurnDirectory(sessionPaths, turnId) {
    const fileNames = sortedFileNames(
      await readDirectoryEntries(conversationTurnRoot(sessionPaths, turnId)),
      (name) => CONVERSATION_MESSAGE_FILE_PATTERN.test(name)
    );
    const messages = (await Promise.all(
      fileNames.map((fileName) => readConversationMessage(sessionPaths, turnId, fileName))
    )).filter(Boolean);
    const [attachments, metadata] = await Promise.all([
      readConversationTurnAttachments(sessionPaths, turnId),
      readConversationTurnMetadata(sessionPaths, turnId)
    ]);
    return {
      messages: messages.map((message) => message.role === "user" && attachments.length ? { ...message, attachments } : message),
      ...(metadata ? { metadata } : {})
    };
  }

  async function readIntegrationSetupDecision(sessionPaths, turnId, assistant) {
    const request = parseIntegrationSetupRequest(assistant);
    if (!request) return null;
    const requestId = createHash("sha256").update(assistant.text).digest("hex");
    const file = path.join(conversationTurnRoot(sessionPaths, turnId), "integration-setup.json");
    const text = await readTextIfExists(file, sessionPaths.sessionRoot);
    let decision = { outcome: "pending" };
    if (text) {
      let saved;
      try {
        saved = JSON.parse(text);
      } catch {
        throw vibe64Error("Invalid integration setup decision.", "vibe64_invalid_integration_setup_decision");
      }
      const completed = saved?.outcome === "completed";
      if (!isPlainObject(saved) || Object.keys(saved).length !== (completed ? 6 : 2) ||
          typeof saved.requestId !== "string" || !/^[a-f0-9]{64}$/u.test(saved.requestId) ||
          (completed ? !validIntegrationSetupCompletion(saved) || !validIntegrationContinuation(saved.continuation) ||
            typeof saved.continuationMessageId !== "string" ||
            !UUID_V4_PATTERN.test(saved.continuationMessageId) : saved.outcome !== "skipped")) {
        throw vibe64Error("Invalid integration setup decision.", "vibe64_invalid_integration_setup_decision");
      }
      if (saved.requestId === requestId) decision = saved;
    }
    return { integrationId: request.integrationId, requestId, ...decision };
  }

  async function readIntegrationSetupRequest(sessionId, turnId) {
    if (typeof turnId !== "string" || !CONVERSATION_TURN_ID_PATTERN.test(turnId)) {
      throw vibe64Error("Invalid integration setup request.", "vibe64_invalid_integration_setup_request");
    }
    return archiveAccess.withReadableSessionPaths(sessionId, async (sessionPaths) =>
      (await readConversationTurn(sessionPaths, turnId)).integrationSetup || null, TRANSCRIPTS);
  }

  /**
   * Only the authorized setup-command owner may supply this evidence after
   * checking the application's result against the current configuration.
   */
  async function completeIntegrationSetupRequest(sessionId, selection = {}) {
    if (!validIntegrationSetupCompletion(selection)) {
      throw vibe64Error("Invalid integration setup completion.", "vibe64_invalid_integration_setup_completion");
    }
    return decideIntegrationSetupRequest(sessionId, selection, {
      configurationHash: selection.configurationHash,
      verifiedAt: selection.verifiedAt,
      continuationMessageId: randomUUID(),
      continuation: { status: "pending" },
      outcome: "completed"
    });
  }

  async function skipIntegrationSetupRequest(sessionId, selection = {}) {
    return decideIntegrationSetupRequest(sessionId, selection, { outcome: "skipped" });
  }

  /**
   * Persist before contacting the provider. A previous claim must be inspected,
   * even after a restart; lack of local history does not prove non-delivery.
   */
  async function claimIntegrationContinuation(sessionId, selection = {}) {
    return updateIntegrationContinuation(sessionId, selection, "sending");
  }

  async function acceptIntegrationContinuation(sessionId, selection = {}) {
    return updateIntegrationContinuation(sessionId, selection, "accepted");
  }

  async function updateIntegrationContinuation(sessionId, selection, status) {
    const { turnId, requestId, continuationMessageId, engineId, threadId } = selection;
    const continuation = { status, engineId, threadId };
    if (typeof turnId !== "string" || !CONVERSATION_TURN_ID_PATTERN.test(turnId) ||
        !validIntegrationContinuation(continuation)) {
      throw vibe64Error("Invalid integration continuation.", "vibe64_invalid_integration_continuation");
    }
    return sessionRecords.mutateSession(sessionId, async (sessionPaths) => {
      const saved = (await readConversationTurn(sessionPaths, turnId)).integrationSetup;
      if (!saved || saved.outcome !== "completed" || saved.requestId !== requestId ||
          saved.continuationMessageId !== continuationMessageId) {
        throw vibe64Error(
          "This integration completion has changed or no longer exists.",
          "vibe64_integration_completion_changed"
        );
      }
      if (saved.continuation.status !== "pending" &&
          (saved.continuation.engineId !== engineId || saved.continuation.threadId !== threadId)) {
        throw vibe64Error(
          "This continuation belongs to a different assistant thread.",
          "vibe64_integration_continuation_thread_changed"
        );
      }
      if (status === "accepted" && saved.continuation.status === "pending") {
        throw vibe64Error(
          "This integration continuation has not been claimed.",
          "vibe64_integration_continuation_not_claimed"
        );
      }
      if (saved.continuation.status === "accepted" ||
          (status === "sending" && saved.continuation.status === "sending")) {
        return { changed: false, integrationSetup: saved };
      }
      const updated = { ...saved, continuation };
      const { integrationId, ...record } = updated;
      await writeTurnJson(sessionPaths, turnId, "integration-setup.json", record);
      return { changed: true, integrationSetup: { ...record, integrationId } };
    });
  }

  async function decideIntegrationSetupRequest(sessionId, { turnId, requestId }, decision) {
    if (typeof turnId !== "string" || !CONVERSATION_TURN_ID_PATTERN.test(turnId) ||
        typeof requestId !== "string" || !/^[a-f0-9]{64}$/u.test(requestId)) {
      throw vibe64Error("Invalid integration setup request.", "vibe64_invalid_integration_setup_request");
    }
    return sessionRecords.mutateSession(sessionId, async (sessionPaths) => {
      const turn = await readConversationTurn(sessionPaths, turnId);
      if (!turn.integrationSetup || turn.integrationSetup.requestId !== requestId) {
        throw vibe64Error(
          "This integration setup request has changed or no longer exists.",
          "vibe64_integration_setup_request_changed"
        );
      }
      if (turn.integrationSetup.outcome === "completed" && decision.outcome === "completed" &&
          turn.integrationSetup.configurationHash !== decision.configurationHash) {
        throw vibe64Error(
          "This request was completed against a different integration configuration.",
          "vibe64_integration_setup_configuration_changed"
        );
      }
      // The first saved decision wins, including across independent store instances.
      if (turn.integrationSetup.outcome !== "pending") return turn.integrationSetup;
      await writeTurnJson(sessionPaths, turnId, "integration-setup.json", { requestId, ...decision });
      return { ...turn.integrationSetup, ...decision };
    });
  }

  async function readConversationTurnAttachments(sessionPaths, turnId) {
    const source = await readTextIfExists(path.join(
      conversationTurnRoot(sessionPaths, turnId),
      CONVERSATION_TURN_ATTACHMENTS_FILE
    ), sessionPaths.sessionRoot);
    if (!source) {
      return [];
    }
    try {
      const value = JSON.parse(source);
      const attachments = normalizeVibe64ConversationAttachments(value);
      if (!Array.isArray(value) || attachments.length !== value.length) {
        throw new TypeError("Conversation attachments must be a valid attachment list.");
      }
      return attachments;
    } catch (error) {
      throw vibe64Error(
        `Conversation turn ${turnId} attachments are invalid: ${toText(error?.message) || "unknown error"}`,
        "vibe64_invalid_conversation_turn_attachments"
      );
    }
  }

  async function readConversationTurnMetadata(sessionPaths, turnId) {
    const text = await readTextIfExists(path.join(
      conversationTurnRoot(sessionPaths, turnId),
      CONVERSATION_TURN_METADATA_FILE
    ), sessionPaths.sessionRoot);
    if (!text) {
      return null;
    }
    try {
      return normalizeConversationTurnMetadata(JSON.parse(text));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw vibe64Error(
          `Conversation turn ${turnId} metadata is not valid JSON.`,
          "vibe64_invalid_conversation_turn_metadata_json",
          { params: { turnId } }
        );
      }
      throw error;
    }
  }

  /**
   * The session lease owns cross-process exclusion; JSKIT owns the transaction,
   * over the current turns. History turns are read and written through JSKIT's
   * own transaction over the segment that holds them (createChatHistory), so
   * every turn has JSKIT's shape and rules wherever it is kept. One appended
   * line (or the current file saved whole, with history's new files first)
   * commits messages, native receipts and runtime metadata together.
   */
  function conversationRecordTransaction(sessionPaths, callback, write = false, newTurnMetadata = null, changes = {}) {
    if (write) return recordTransaction(sessionPaths, callback, true, newTurnMetadata, changes);
    return readOnceMoreIfHistoryMoved(() => recordTransaction(sessionPaths, callback, false, newTurnMetadata));
  }

  function recordTransaction(sessionPaths, callback, write, newTurnMetadata, changes = {}) {
    let loaded;
    let history;
    let summary;
    let committed = false;
    async function commit(next) {
      // Whatever the transaction saves, its current turns or only history's, changes the session.
      changes.made = true;
      // Transactions cannot change rewind markers; keep the saved ones. The
      // message index JSKIT keeps on the record stays with it for the next one.
      loaded.saved = await writeConversationRecord(sessionPaths.conversationLogRoot, loaded.saved, {
        ...next,
        rewound: next.rewound ?? loaded.record.rewound,
        ...(summary ? { summary } : {})
      }, history, sessionPaths.sessionRoot);
      committed = true;
    }
    const storage = createConversationStorage({
      async readRecord() {
        loaded = await readConversationRecord(sessionPaths);
        const { conversationLogRoot, sessionRoot } = sessionPaths;
        history = createChatHistory(conversationLogRoot, loaded.record, loaded.saved?.identity || "", sessionRoot);
        return { ...loaded.record, revision: await history.chatRevision() };
      },
      async writeRecord(_scope, next) {
        await commit(next);
      }
    });
    const rewound = (id) => loaded.record.rewound.includes(id);
    const visible = (ids) => (loaded.record.rewound.length ? ids.filter((id) => !rewound(id)) : ids);
    const operation = storage[write ? "write" : "read"](sessionPaths.conversationLogRoot, (transaction) => {
      // A turn as JSKIT reads it, wherever the chat keeps it.
      const readStoredTurn = (id) => (history.holds(id) ? history.readTurn(id) : transaction.readTurn(id));
      const turnWrite = (id, operation) => (history.holds(id) ? history.write(id, operation) : operation(transaction));
      return callback({
        ...transaction,
        /**
         * A read sees the saved record unchanged, so its message index applies.
         * A message id counts as sent in any turn, hidden ones included, and in history.
         */
        async hasMessage(id) {
          const current = write ? await transaction.hasMessage(id) : conversationRecordHasMessage(loaded.record, id);
          return current || Boolean(await history.findMessageTurnId(id));
        },
        async listTurnIds() {
          return visible([...history.ids(), ...await transaction.listTurnIds()]);
        },
        /**
         * What a page needs to choose its turns, for every visible turn, without
         * reading history's turns: each history turn's from the history index.
         */
        async listTurnFacts() {
          const current = await Promise.all((await transaction.listTurnIds())
            .map(async (id) => turnFacts(id, turnFact(await transaction.readTurn(id)))));
          const facts = [...await history.facts(), ...current];
          return loaded.record.rewound.length ? facts.filter((fact) => !rewound(fact.turnId)) : facts;
        },
        nextTurnId: () => history.nextTurnId(transaction),
        readRevision: () => history.readRevision(transaction),
        readChangesAfter: (after) => history.readChangesAfter(transaction, after, rewound),
        /**
         * Identity lookups see the same turns as listTurnIds.
         */
        async findMessageTurnId(id) {
          const turnId = await transaction.findMessageTurnId(id) || await history.findMessageTurnId(id);
          return turnId && !rewound(turnId) ? turnId : "";
        },
        async readTurn(id) {
          const turn = await readStoredTurn(id);
          if (!turn || rewound(id)) return turn;
          const integrationSetup = await readIntegrationSetupDecision(sessionPaths, id, turn.assistant);
          return integrationSetup ? { ...turn, integrationSetup } : turn;
        },
        // Every turn after one, hidden ones included, as JSKIT's own reads them.
        async readTurnsAfter(turnId) {
          if (!turnId || history.holds(turnId)) return [...await history.readTurnsAfter(turnId), ...await transaction.readTurnsAfter("")];
          return transaction.readTurnsAfter(turnId);
        },
        async readSummary() {
          return summary ? structuredClone(summary) : transaction.readSummary();
        },
        async writeSummary(value) {
          if (!history.holds(value?.throughTurnId)) {
            summary = undefined;
            return transaction.writeSummary(value);
          }
          await history.write(value.throughTurnId, (segment) => segment.writeSummary(value));
          summary = { text: value.text, throughTurnId: value.throughTurnId };
        },
        async updateTurnMetadata(id, patch) {
          return turnWrite(id, (target) => target.updateTurnMetadata(id, patch));
        },
        async appendMessage(id, { data, ...message }) {
          const saved = await readStoredTurn(id);
          // A system message's structured data (a turn interruption's red entry, say) is its own turn's metadata, which
          // every read and the chat keep; a message keeps only its words.
          const systemData = message.role === "system" && isPlainObject(data) ? data : null;
          if (data !== undefined && !systemData) message.data = data;
          let metadata = message.turnMetadata || systemData ? normalizeConversationTurnMetadata({
            ...saved?.metadata,
            ...message.turnMetadata,
            ...systemData
          }) : saved?.metadata;
          if (!saved && !metadata?.assistantSelection && newTurnMetadata) {
            metadata = normalizeConversationTurnMetadata({
              ...newTurnMetadata,
              ...metadata
            });
          }
          if (!saved && !metadata?.assistantSelection) {
            const selection = vibe64AssistantSelectionFromMetadata(
              await recordFiles.readMetadataFromPaths(sessionPaths),
              { required: false }
            );
            if (selection && (!metadata?.engineId || metadata.engineId === selection.engineId)) {
              metadata = normalizeConversationTurnMetadata({ ...metadata, engineId: selection.engineId, assistantSelection: selection });
            }
          }
          if (metadata?.engineId && message.role !== "thinking") {
            metadata.nativeMessageVersions = {
              ...metadata.nativeMessageVersions,
              [conversationMessageIdentity(id, message)]: conversationMessageVersion(message)
            };
          }
          await turnWrite(id, (target) => target.appendMessage(id, { ...message, ...(metadata ? { turnMetadata: metadata } : {}) }));
        },
        async replaceAssistant(id, message) {
          const previous = await readStoredTurn(id);
          const metadata = previous?.metadata || {};
          const key = conversationMessageIdentity(id, { role: "assistant" });
          await turnWrite(id, async (target) => {
            if (previous?.assistant && !metadata.nativeMessageVersions?.[key]) {
              await target.updateTurnMetadata(id, {
                nativeMessageVersions: {
                  ...metadata.nativeMessageVersions,
                  [key]: conversationMessageVersion(previous.assistant)
                }
              });
            }
            await target.replaceAssistant(id, message);
          });
        }
      });
    });
    if (!write) return operation;
    // A transaction that changed only history turns or the summary changed nothing JSKIT's record holds, so JSKIT
    // saves nothing: its changes commit here, after the transaction, under the same lease.
    return operation.then(async (result) => {
      if (!committed && (history.changed() || summary)) await commit(loaded.record);
      return result;
    });
  }

  async function readConversationTurn(sessionPaths, turnId) {
    return conversationRecordTransaction(sessionPaths, async (transaction) => await transaction.readTurn(turnId) || {
      turnId,
      user: null,
      assistant: null,
      thinking: [],
      commentary: [],
      messages: []
    });
  }

  async function readConversationTail(sessionId, options = {}) {
    const { userLimit = 2 } = options;
    return withConversationTransaction(sessionId, async (transaction) => {
      const turns = [];
      let users = 0;
      for (const id of (await transaction.listTurnIds()).reverse()) {
        const turn = await transaction.readTurn(id);
        turns.unshift(turn);
        if (turn.user && ++users >= userLimit) break;
      }
      return turns;
    }, false);
  }

  /**
   * The first user message the chat ever had, a rewound turn's included: it names the session only while it is the
   * message being sent (Terminals' sessionNaming.js), so a rewind never makes a later message name it
   * (sessionNaming.unit.test.js, "later messages including after rewind do not backfill names").
   * @param {string} sessionId
   */
  async function readFirstUserMessage(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, (paths) => readOnceMoreIfHistoryMoved(async () => {
      const { record, saved } = await readConversationRecord(paths);
      const first = await createChatHistory(paths.conversationLogRoot, record, saved?.identity || "", paths.sessionRoot)
        .firstUserMessage();
      if (first) return first;
      for (const turn of record.turns.values()) {
        const user = turn.messages.find((message) => message.role === "user");
        if (user) return user;
      }
      return null;
    }), TRANSCRIPTS);
  }

  async function readSessionConversation(sessionId, conversationId) {
    return archiveAccess.withReadableSessionPaths(sessionId, async (paths) => {
      const text = await readTextIfExists(recordFiles.conversationRecordPath(paths, conversationId), paths.sessionRoot);
      return text ? JSON.parse(text) : null;
    }, CONVERSATIONS);
  }

  async function listSessionConversations(sessionId) {
    return archiveAccess.withReadableSessionPaths(sessionId, recordFiles.readConversationsFromPaths, CONVERSATIONS);
  }

  async function writeSessionConversation(sessionId, conversationId, patch) {
    return sessionRecords.mutateSession(sessionId, async (paths) => {
      const file = recordFiles.conversationRecordPath(paths, conversationId);
      const text = await readTextIfExists(file, paths.sessionRoot);
      const previous = text ? JSON.parse(text) : {};
      const record = {
        ...previous,
        ...patch,
        conversationId,
        createdAt: previous.createdAt || state.now().toISOString(),
        updatedAt: state.now().toISOString()
      };
      const recordText = `${JSON.stringify(record, null, 2)}\n`;
      if (paths.trustedRecordsRoot) await writePrivateTextFile(file, recordText);
      else await writeSessionFile(paths.sessionRoot, file, recordText);
      return record;
    });
  }

  async function deleteSessionConversation(sessionId, conversationId) {
    return sessionRecords.mutateSession(sessionId, async (paths) => {
      // Removed through its folders held open: a link the session left in place of one is refused, never followed.
      const below = sessionFolderPath(paths.sessionRoot, recordFiles.conversationPaths(paths, conversationId).conversationRoot);
      await rmBeneath(paths.sessionRoot, below, { ...SESSION_FOLDER_FILES, recursive: true, force: true });
      await removeSessionFile(paths.sessionRoot, recordFiles.conversationRecordPath(paths, conversationId));
      // Its own folder beside its record in the private state, with its passes' ledgers.
      if (paths.trustedRecordsRoot) await removeTree(trustedConversationFolder(paths.trustedRecordsRoot, conversationId));
    });
  }

  /**
   * A transcript transaction under the session's lock when it may write. JSKIT writes the record only when the
   * transaction changed it, and a change to history's turns or the summary commits after it (recordTransaction), so
   * one that changed nothing (a turn monitor saving an answer already saved, on every poll) leaves the session's
   * revision and manifest as they were; a store write nested in it counts on its own.
   */
  function withConversationTransaction(scope, callback, write) {
    const sessionId = typeof scope === "string" ? scope : scope.sessionId;
    const changes = { made: false };
    const operation = (paths) => {
      const scopedPaths = typeof scope === "string" ? paths : recordFiles.conversationPaths(paths, scope.conversationId);
      const turnMetadata = typeof scope === "string" ? null : scope.turnMetadata;
      const run = () => conversationRecordTransaction(scopedPaths, callback, write, turnMetadata, changes);
      // Nested session mutations can have concurrent participants. Serialize
      // transcript writes within that lease as well as between root mutations.
      return write ? enqueueSessionMutation(scopedPaths.conversationLogRoot, run) : run();
    };
    if (!write) return archiveAccess.withReadableSessionPaths(sessionId, operation, TRANSCRIPTS);
    return sessionRecords.mutateSession(sessionId, operation, { changed: () => changes.made });
  }

  /** A read-only transcript transaction for JSKIT's conversation transcript. */
  function readConversationStorage(scope, callback) {
    return withConversationTransaction(scope, callback, false);
  }

  /** A transcript transaction that may write, serialized with the session's other transcript writes. */
  function writeConversationStorage(scope, callback) {
    return withConversationTransaction(scope, callback, true);
  }

  const conversationStorage = Object.freeze({
    read: readConversationStorage,
    write: writeConversationStorage
  });

  const {
    readConversationLog,
    readConversationLogPage,
    conversationMessageIdExists,
    findSubmittedTurn: findSubmittedConversationTurn,
    writeConversationUserMessage: appendUserMessage,
    writeConversationAssistantMessage,
    upsertConversationAssistantMessage,
    writeConversationCommentaryMessage,
    writeConversationThinkingMessage,
    writeConversationSystemMessage
  } = createConversationTranscript({
    clock: state.now,
    storage: conversationStorage
  });

  /**
   * One conversation-log entry by turn ID, or null like an absent log entry.
   */
  function readConversationLogTurn(scope, turnId) {
    return withConversationTransaction(scope, async (transaction) => {
      if (!(await transaction.listTurnIds()).includes(turnId)) return null;
      const turn = await transaction.readTurn(turnId);
      return turn?.messages?.length ? turn : null;
    }, false);
  }

  /** Whether a hidden renewal successor's main transcript holds a message, read through renewal-only session access. */
  function conversationMessageIdExistsForRenewal(sessionId, messageId) {
    return archiveAccess.withReadableSessionPathsForRenewal(sessionId, (paths) => (
      conversationRecordTransaction(paths, (transaction) => transaction.hasMessage(String(messageId ?? "").trim()))
    ), TRANSCRIPTS);
  }

  function writeConversationUserMessage(scope, input) {
    return appendUserMessage(scope, { ...input, attachments: normalizeVibe64ConversationAttachments(input?.attachments) });
  }

  function conversationStreamScope(scope) {
    return typeof scope === "string" ? storePaths.paths(scope).sessionRoot
      : recordFiles.conversationPaths(storePaths.paths(scope.sessionId), scope.conversationId).conversationRoot;
  }

  function readConversationStream(scope) {
    return conversationStreams.read(conversationStreamScope(scope));
  }

  function updateConversationStream(scope, message) {
    return conversationStreams.update(conversationStreamScope(scope), message);
  }

  function completeConversationStreamMessage(scope, messageId) {
    return conversationStreams.complete(conversationStreamScope(scope), messageId);
  }

  function clearConversationStream(scope) {
    return conversationStreams.clear(conversationStreamScope(scope));
  }

  return Object.freeze({
    acceptIntegrationContinuation,
    claimIntegrationContinuation,
    clearConversationStream,
    completeConversationStreamMessage,
    completeIntegrationSetupRequest,
    conversationMessageIdExists,
    conversationMessageIdExistsForRenewal,
    conversationStorage,
    deleteSessionConversation,
    findSubmittedConversationTurn,
    listSessionConversations,
    readConversationLog,
    readConversationLogPage,
    readConversationLogTurn,
    readConversationStream,
    readConversationTail,
    readFirstUserMessage,
    readIntegrationSetupRequest,
    readConversationTurnDirectory,
    readSessionConversation,
    skipIntegrationSetupRequest,
    updateConversationStream,
    upsertConversationAssistantMessage,
    writeConversationAssistantMessage,
    writeConversationCommentaryMessage,
    writeConversationSystemMessage,
    writeConversationThinkingMessage,
    writeConversationUserMessage,
    writeSessionConversation
  });
}

export {
  createSessionConversationStore
};
