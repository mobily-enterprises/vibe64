// A message the person steers into a running turn is answered where they can see it. Routing sends it to the AI with
// one added line (withSteerReplyRequest), which asks for an answer through `vibe64-helper reply` (agentReplyCommand.js)
// and marks the message's turn `replyRequested`; the reply is Vibe64's record, kept in that same turn's metadata
// (`steerReply`, recordSteerReply), so every chat's history read returns it and shows it as a reply linked to the
// message (src/lib/vibe64SteerReplies.js). Every other in-turn update stays progress.
import { vibe64Error } from "@local/vibe64-core/server/core";
import { MAIN_CHAT_NOTE_TURN_METADATA_KEY } from "./mainChatNote.js";

const STEER_REPLY_REQUESTED = "replyRequested";
const STEER_REPLY = "steerReply";
// A reply is a short answer in the chat, never a report; its turn's metadata stays small.
const STEER_REPLY_MAX_CHARACTERS = 4000;
// How far back a reply without --to looks for the newest steered message: a running turn's own steers are recent.
const DEFAULT_LOOKBACK_TURNS = 50;
// An id the line can name as it is; another (none Vibe64 makes) is left to the default, the newest waiting message.
const NAMEABLE_MESSAGE_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

/** The line after a steered message, telling the AI how to answer it. @param {string} messageId */
function steerReplyLine(messageId) {
  const to = NAMEABLE_MESSAGE_ID.test(messageId) ? `--to ${messageId} ` : "";
  return `[Vibe64: answer this message now with \`vibe64-helper reply ${to}"<your answer>"\`, in plain words: the person ` +
    "sees that reply in the chat, and your other updates stay folded. Then carry on, without saying it again at the end.]";
}

/**
 * The request a steer goes out as: the person's own steer (theirs or an orchestrator's for them) gains the reply line
 * and its turn is marked as waiting for a reply, while the chat keeps showing the words as sent. Vibe64's own steers (a
 * note, another session's message) and slash commands go unchanged, as does every request that starts a turn.
 * @param {object} input the routed request
 */
function withSteerReplyRequest(input) {
  const message = typeof input?.message === "string" ? input.message : "";
  const messageId = String(input?.messageId || "").trim();
  if (input?.submissionKind !== "steer" || !message.trim() || !messageId || message.startsWith("/") ||
      input.turnMetadata?.projectMessage || input.turnMetadata?.[MAIN_CHAT_NOTE_TURN_METADATA_KEY]) return input;
  return {
    ...input,
    message: `${message}\n\n${steerReplyLine(messageId)}`,
    displayMessage: input.displayMessage || message,
    turnMetadata: { ...input.turnMetadata, [STEER_REPLY_REQUESTED]: true }
  };
}

const replyError = (message, code) => vibe64Error(message, code, { status: 409 });
const steerTurnFor = (turn, messageId) => turn?.user?.messageId === messageId && turn.metadata?.[STEER_REPLY_REQUESTED] === true;

/**
 * The steered message `to` names in one chat: `{ turn }` when it waits for a reply, `{ refusal }` when it cannot take
 * one, or null when this chat does not hold it.
 */
async function namedSteer(transaction, to) {
  const turnId = await transaction.findMessageTurnId(to);
  if (!turnId) return null;
  const turn = await transaction.readTurn(turnId);
  if (!steerTurnFor(turn, to)) {
    return {
      refusal: replyError(`The message ${to} was not sent while you were working, so it takes no reply. ` +
      "Answer it in your message to the person.", "vibe64_steer_reply_not_steered")
    };
  }
  if (turn.metadata[STEER_REPLY]) {
    return { refusal: replyError(`The message ${to} already has your reply.`, "vibe64_steer_reply_already_answered") };
  }
  return { turn };
}

/**
 * The newest steered message of the chat's current request still waiting for a reply, or null. Looking back stops at
 * the request that started the running work: a steered message before it belongs to earlier work.
 */
async function newestWaitingSteer(transaction) {
  const ids = (await transaction.listTurnIds()).slice(-DEFAULT_LOOKBACK_TURNS).reverse();
  for (const id of ids) {
    const turn = await transaction.readTurn(id);
    if (!turn?.user) continue;
    if (turn.metadata?.[STEER_REPLY_REQUESTED] !== true) {
      if (turn.metadata?.[MAIN_CHAT_NOTE_TURN_METADATA_KEY]) continue;
      return null;
    }
    return turn.metadata[STEER_REPLY] ? null : turn;
  }
  return null;
}

/**
 * Records the AI's reply to a steered message in that message's turn, in the session's Main chat or one of its
 * temporary chats: the one `to` names, or the newest waiting one. Refused, naming why, when no steered message waits.
 * @param {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ to?: string, text: string, at: string, turnId?: string }} reply turnId: the AI's running turn, when known
 * @returns {Promise<{ conversationId: string, messageId: string, turn: object }>}
 */
async function recordSteerReply(store, sessionId, { to = "", text, at, turnId = "" }) {
  const chats = [{ scope: sessionId, conversationId: "" }, ...(await store.listSessionConversations(sessionId))
    .map(({ conversationId }) => ({ scope: { sessionId, conversationId }, conversationId }))];
  let chosen = null;
  for (const chat of chats) {
    if (to) {
      const found = await store.conversationStorage.read(chat.scope, (transaction) => namedSteer(transaction, to));
      if (found?.refusal) throw found.refusal;
      if (found) {
        chosen = chat;
        break;
      }
    } else {
      const turn = await store.conversationStorage.read(chat.scope, newestWaitingSteer);
      if (turn && (!chosen || turn.user.at > chosen.at)) chosen = { ...chat, messageId: turn.user.messageId, at: turn.user.at };
    }
  }
  if (!chosen) {
    throw to
      ? replyError(`No message ${to} is in this session's chats.`, "vibe64_steer_reply_message_unknown")
      : replyError("No message the person sent while you were working is waiting for a reply.", "vibe64_steer_reply_nothing_waiting");
  }
  const messageId = to || chosen.messageId;
  // Checked again where it is written: another reply may have been recorded since.
  const turn = await store.conversationStorage.write(chosen.scope, async (transaction) => {
    const found = await namedSteer(transaction, messageId);
    if (found?.refusal) throw found.refusal;
    if (!found) throw replyError(`No message ${messageId} is in this session's chats.`, "vibe64_steer_reply_message_unknown");
    await transaction.updateTurnMetadata(found.turn.turnId, { [STEER_REPLY]: { text, at, turnId } });
    return transaction.readTurn(found.turn.turnId);
  });
  return { conversationId: chosen.conversationId, messageId, turn };
}

export {
  STEER_REPLY,
  STEER_REPLY_MAX_CHARACTERS,
  STEER_REPLY_REQUESTED,
  recordSteerReply,
  steerReplyLine,
  withSteerReplyRequest
};
