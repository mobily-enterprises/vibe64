import {
  latestAssistantQuestionsAwaitingUserReply as questionsInRecentReplies,
  parseAnswerChoicePrompt,
  parseNumberedQuestionPrompt
} from "@jskit-ai/assistant-core/shared/conversation";

/**
 * The AI's questions the person can still answer, read the same by the chat's answer fields, routing, Colleague and
 * the person's acts: the AI's newest completed reply, when it asks numbered questions or offers answer choices and
 * nothing the AI wrote follows it (the owner, 22 Dec 2026: "Any later words end it", which supersedes the short
 * closing line 96b12af22 kept open). A tool call with no words keeps the question; a later reply or commentary, a
 * short closing line included, ends it. Nothing is offered while a reply is being written (JSKIT's read, with a
 * lookback of one); "" otherwise.
 * @param {object | object[]} conversationLog
 */
export function latestAssistantQuestionsAwaitingUserReply(conversationLog) {
  const asked = questionsInRecentReplies(conversationLog, { lookback: 1 });
  return asked && assistantWordsSincePerson(conversationLog).at(-1) === asked ? asked : vibe64QuestionAwaitingReply(conversationLog);
}

// The notices of a finished pass (assistantRoutingPlanFinish.js finishPass), the only Vibe64 notices that ask.
const PASS_FINISHED_NOTICE = "assistant-pass-finished:";

/**
 * Vibe64's own numbered question (a pass's finish asks whether to plan the items it left for later): the newest finished
 * pass's notice that asks numbered questions, while nothing the person or the AI wrote follows it; "" otherwise.
 * @param {object | object[]} conversationLog
 */
function vibe64QuestionAwaitingReply(conversationLog) {
  const turns = Array.isArray(conversationLog) ? conversationLog : conversationLog?.turns || [];
  for (const turn of [...turns].reverse()) {
    const spoke = [turn?.user, turn?.assistant, ...(turn?.commentary || [])].some((message) => String(message?.text || "").trim()) ||
      (turn?.messages || []).some((message) => message?.role !== "system" && String(message?.text || "").trim());
    if (spoke) return "";
    if (!String(turn?.system?.messageId || "").startsWith(PASS_FINISHED_NOTICE)) continue;
    const text = String(turn.system.text || "").trim();
    if (text && parseNumberedQuestionPrompt(text).questions.length) return text;
  }
  return "";
}

/**
 * The same replies for which the chat composer offers answer controls.
 */
export function assistantReplyAsksPerson(text) {
  return parseNumberedQuestionPrompt(text).questions.length > 0 || parseAnswerChoicePrompt(text).choices.length > 0;
}

/**
 * The AI's words since the person's latest message, oldest first: its replies and commentary, each one's text, as the
 * conversation stores them (a turn's message list, else its reply and commentary). A question the AI asked stays open
 * only while these end with it (the owner, 22 Dec 2026: latestAssistantQuestionsAwaitingUserReply).
 * @param {object | object[]} conversationLog
 * @returns {string[]}
 */
export function assistantWordsSincePerson(conversationLog) {
  const turns = Array.isArray(conversationLog) ? conversationLog : conversationLog?.turns || [];
  const words = [];
  for (const turn of [...turns].reverse()) {
    // Newest first: the turn's reply, its commentary from the last, then the person's message.
    const newestFirst = Array.isArray(turn?.messages) && turn.messages.length ? [...turn.messages].reverse() : [
      ...turn?.assistant ? [{ ...turn.assistant, role: "assistant" }] : [],
      ...[...(turn?.commentary || [])].reverse().map((message) => ({ ...message, role: "commentary" })),
      ...turn?.user ? [{ ...turn.user, role: "user" }] : []
    ];
    for (const message of newestFirst) {
      const text = String(message?.text || "").trim();
      if (!text) continue;
      if (message.role === "user") return words.reverse();
      if (["assistant", "commentary"].includes(message.role)) words.push(text);
    }
  }
  return words.reverse();
}
