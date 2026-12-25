import { AppError } from "@jskit-ai/kernel/server/runtime";
import { conversationMessageVersion } from "@jskit-ai/assistant-core/server/conversation";
import { temporaryConversationTurnActionInputValidator } from "./inputSchemas.js";
import { parseIntegrationSetupRequest } from "@local/vibe64-runtime/shared";
import {
  assistantGoalManagementMessage,
  assistantGoalObjective,
  assistantRoutingRequestFromMetadata
} from "@local/vibe64-runtime/shared/assistantRouting";

/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */
/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

// A conversation's presentation is its title and its unsent draft.
const textFields = ["title", "draft"];
const messageFields = Object.keys(temporaryConversationTurnActionInputValidator.schema.getFieldDefinitions())
  .filter(key => !["sessionId", "conversationId", "vibe64User", "message", "messageId", "attachmentIds", "submissionKind"].includes(key));
/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {string} conversationId
 */
const temporaryConversationNamespace = (runtime, sessionId, conversationId) =>
  `${runtime.stateRoot}\0${sessionId}\0temporary\0${conversationId}`;

/** Destination-only preparation; native bindings and the unsent draft survive. */
function prepareCopiedSessionConversation(record) {
  const copy = structuredClone(record);
  if (["starting", "inProgress"].includes(copy.status)) {
    copy.status = "interrupted";
    copy.error = "Copied into a stopped development environment.";
  }
  // Nothing runs in the copy, so an AI task there waits for a person, as after a restart.
  if (copy.task?.active) {
    copy.task = { ...copy.task, phase: "needs_you", reason: "interrupted", message: "", waiting: false, pending: null, active: false };
  }
  return copy;
}

/**
 * Whether an AI task of this session has something running. This one saved flag is all terminals reads of a task's progress.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function sessionHasActiveAiTask(store, sessionId) {
  return (await store.listSessionConversations(sessionId)).some(record => record.task?.active === true);
}

const TITLE_MAX_LENGTH = 80;
const LEGACY_DEFAULT_TITLE = /^Temporary \d+$/;

/**
 * A chat's number is assigned once, at creation. Chats saved before that kept
 * the browser's "Temporary N" title, which restarted at 1 on every page load;
 * they are numbered by creation order (they always predate numbered chats).
 */
function numberedConversations(records) {
  let highest = 0;
  return records.map((record) => {
    if (Number.isInteger(record.number)) {
      highest = Math.max(highest, record.number);
      return record;
    }
    highest += 1;
    return { ...record, number: highest, title: LEGACY_DEFAULT_TITLE.test(record.title || "") ? "" : record.title };
  });
}

const TEXT_FIELD_MAX_LENGTH = 100_000;

function presentation(input = {}) {
  const result = {};
  for (const key of textFields) {
    if (!Object.hasOwn(input, key)) continue;
    // A name's own, shorter limit is checked below, once its white space is collapsed.
    if (key === "draft" && typeof input[key] === "string" && input[key].length > TEXT_FIELD_MAX_LENGTH) {
      throw new AppError(400, "A chat draft can be at most 100,000 characters.", {
        code: "vibe64_conversation_field_too_long",
        params: { field: key, max: TEXT_FIELD_MAX_LENGTH }
      });
    }
    if (typeof input[key] !== "string") {
      throw new AppError(400, `Invalid conversation ${key}.`, { code: "vibe64_conversation_field_invalid", params: { field: key } });
    }
    result[key] = input[key];
  }
  if (Object.hasOwn(result, "title")) {
    result.title = result.title.replace(/[\s\p{Cc}]+/gu, " ").trim();
    if (result.title.length > TITLE_MAX_LENGTH) {
      throw new AppError(400, `Chat names can be at most ${TITLE_MAX_LENGTH} characters.`, {
        code: "vibe64_conversation_title_too_long",
        params: { max: TITLE_MAX_LENGTH }
      });
    }
  }
  return result;
}

function visibleContextText(message) {
  const prefix = message.role === "user" ? "/goal "
    : ["Goal set: ", "Goal cleared: ", "Goal active: "].find(value => message.text.startsWith(value));
  if (!prefix || !message.text.startsWith(prefix)) return parseIntegrationSetupRequest(message)?.text ?? message.text;
  const objective = message.text.slice(prefix.length);
  const separator = objective.indexOf("\n\n");
  return separator < 0 ? message.text : prefix + assistantGoalObjective(objective, { objective: objective.slice(separator + 2) });
}

const RECENT_CONTEXT_MESSAGES = 40;
// Main's turns read for it at a time, newest first: one page holds the forty messages of a usual chat.
const RECENT_CONTEXT_PAGE_TURNS = 20;

/**
 * A turn's canonical visible messages, never native prompts or live reasoning.
 * @param {object} turn
 */
function contextMessages(turn) {
  return (turn.messages || []).filter(message =>
    ["user", "assistant", "commentary"].includes(message.role) && message.text?.trim() &&
    !assistantGoalManagementMessage(message, turn) && !(message.role === "user" && turn.metadata?.projectMessage)).map((message, index) => ({
    id: `main-context/${turn.turnId}/${index}`,
    role: message.role,
    text: visibleContextText(message),
    at: message.at,
    attachments: [],
    receipt: false
  })).filter(message => message.text.trim());
}

/**
 * Capture only the canonical visible transcript of Main's newest turns, read a page at a time from the newest until
 * they hold the forty messages kept, never the whole chat.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function recentChatContext(store, sessionId) {
  const candidates = [];
  let beforeTurnId = "";
  do {
    const { conversationLog, pagination } = await store.readConversationLogPage(sessionId, {
      beforeTurnId,
      limit: RECENT_CONTEXT_PAGE_TURNS,
      presentation: true
    });
    candidates.unshift(...conversationLog.flatMap(contextMessages));
    beforeTurnId = pagination.hasMoreBefore ? pagination.nextBeforeTurnId : "";
  } while (beforeTurnId && candidates.length < RECENT_CONTEXT_MESSAGES);
  const selected = candidates.sort((left, right) => Date.parse(left.at) - Date.parse(right.at)).slice(-RECENT_CONTEXT_MESSAGES);
  let remaining = 64 * 1024;
  let truncated = false;
  const messages = [];
  for (const message of selected.reverse()) {
    if (!remaining) {
      truncated = true;
      continue;
    }
    const bytes = Buffer.from(message.text, "utf8");
    let text = message.text;
    if (bytes.length > remaining) {
      // TextDecoder drops an incomplete UTF-8 suffix rather than splitting a character.
      text = new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true });
      truncated = true;
    }
    remaining -= Buffer.byteLength(text, "utf8");
    const value = { ...message, text };
    messages.unshift({ ...value, version: conversationMessageVersion(value) });
  }
  return { messages, truncated, capturedAt: new Date().toISOString() };
}

function routingRequest(record) {
  return assistantRoutingRequestFromMetadata(record.routingMetadata);
}

/**
 * A native changeover keeps its own record of a prompt it attempted.
 */
function attemptedChangeover(record) {
  return Object.values(JSON.parse(record.routingMetadata?.assistant_changeover || "null")?.engines || {})
    .map(value => value.pending).find(value => value?.attempted);
}

function requireSuccess(result) {
  if (result?.ok === false) throw Object.assign(new Error(result.error || "Assistant conversation operation failed."), result);
  return result;
}

const teamTemporaryModesRefusal = () => new AppError(403, "Senior and Junior are for the workspace owner. Choose Fix it with AI or Custom.", { code: "vibe64_assistant_owner_required" });
// It names the modes this person may pick: Senior and Junior are the workspace owner's only.
const temporaryAutoModeRefusal = (owner) => new AppError(
  400,
  `Auto is available in Main chat only. Choose ${owner ? "Senior or Junior" : "Fix it with AI or Custom"}.`,
  { code: "vibe64_temporary_chat_auto_unavailable" }
);
const conversationClosingRefusal = () => new AppError(409, "This conversation is closing.", { code: "vibe64_conversation_closing" });

export {
  attemptedChangeover,
  conversationClosingRefusal,
  messageFields,
  numberedConversations,
  prepareCopiedSessionConversation,
  sessionHasActiveAiTask,
  presentation,
  recentChatContext,
  requireSuccess,
  routingRequest,
  teamTemporaryModesRefusal,
  temporaryAutoModeRefusal,
  temporaryConversationNamespace
};
