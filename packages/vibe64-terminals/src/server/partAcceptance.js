// How the person's answer reads as accepting a deep run's part as it is: the AI's accept question, the person's yes to
// it and their own words meaning to accept. Kept from deepRunCoverage.js when the deep-run gate went (24 Dec 2026), only
// for the person's acts (personActs.js) and the answer that nothing is accepted any more (serviceAgentConversations.js
// acceptPartsFromAnswer): a pass's files are its ledger's, and a file is left out there (`vibe64-helper pass
// leave-out`). The accept act goes with this module (the plan's item 12); numberedAnswers stays, for every act.
import { parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";

// Any question asking to accept parts as they are, titled or not (“Accept Part 2: client as it is?”): isAcceptQuestion,
// the one test of an accept question, the person's acts' (personActs.js) included.
const ANY_ACCEPT_QUESTION = /^Accept\b.*?\bas\s+(?:it\s+is|they\s+are)\?/iu;
// The person's own words meaning to accept: “accept Part 1 as it is”.
const OWN_WORDS_MEANT = /^accept\b.*?\bas\s+(?:it\s+is|they\s+are)\b/isu;
// The person's yes: their answer starts with yes or accept; anything after it is their reason.
const YES = /^(?:yes|accept(?:ed)?(?: it)?(?: as it is)?)\b/iu;
const ACCEPT_ANSWER = new RegExp(`${YES.source}[\\s,.:;!\\u2013\\u2014-]*(.*)$`, "iu");
const ANSWER_LINE = /^\s*\[(\d+)\]\s*(.*)$/u;

/** Whether a numbered question's label asks to accept parts as they are, in an accept question's form or not. */
const isAcceptQuestion = (label) => ANY_ACCEPT_QUESTION.test(String(label || "").trim());

/** Whether an answer to one question says yes: it starts with yes or accept, whatever follows. */
const saysYes = (answer) => YES.test(String(answer || ""));

/**
 * Each numbered question's answer, by its number: the person's `[N] …` lines, or, where the AI asked one question, the
 * whole answer.
 * @param {{ number: number | string }[]} questions
 * @param {string} answer
 * @returns {Map<number, string>}
 */
function numberedAnswers(questions, answer) {
  const answers = new Map(String(answer || "").split(/\r?\n/u).map((line) => ANSWER_LINE.exec(line)).filter(Boolean)
    .map(([, number, value]) => [Number(number), value.trim()]));
  if (!answers.size && questions.length === 1) answers.set(Number(questions[0].number), String(answer || "").trim());
  return answers;
}

/** Whether a message may answer yes to an accept question at all, read before anything else is. */
const answerMayAccept = (answer) => String(answer || "").split(/\r?\n/u)
  .some((line) => ACCEPT_ANSWER.test(line.replace(ANSWER_LINE, "$2").trim()));

/** Whether the AI's open question set asks to accept a part (isAcceptQuestion). */
const asksToAccept = (asking) => (parseNumberedQuestionPrompt(asking || "").questions || [])
  .some((question) => isAcceptQuestion(question.label));

/**
 * Whether the person's message is one that accepts parts, or means to: words that mean to (OWN_WORDS_MEANT), or a yes
 * to an accept question.
 * @param {string} asking the AI's question set the message answers
 * @param {string} answer the message
 */
const answerAcceptsParts = (asking, answer) => OWN_WORDS_MEANT.test(String(answer || "").trim()) ||
  (asksToAccept(asking) && answerMayAccept(answer));

export { answerAcceptsParts, answerMayAccept, isAcceptQuestion, numberedAnswers, saysYes };
