// Secret questions: a session's AI (or Colleague, for it) asks the person for a private value it needs, such as a
// password, a token or a key, with `vibe64-helper secret ask NAME --label "..."`, and the person gives it in a masked
// field on the session's card, or declines. The value goes to a private file in the session's temporary folder, never
// into the chat; the AI is told only the file's path. The requests are the session's metadata SECRET_QUESTIONS_METADATA,
// one JSON document of names, labels and states, never a value; this file reads it the one way the server, the AI's
// command and the session's pages all read it.

import { isRecord, isTime, text } from "./metadataValues.js";

const SECRET_QUESTIONS_METADATA = "secret_questions";
const SECRET_QUESTIONS_SCHEMA = "vibe64.secret-questions.v1";
// The folder below the session's temporary folder (its AI's TMPDIR) that holds the given values, one file per name.
const SECRET_QUESTIONS_FOLDER = "secrets";
const SECRET_QUESTION_LIMITS = Object.freeze({
  // A name is a file's name in the secrets folder, and Env's names are not bounded.
  nameCharacters: 128,
  // What the card shows the person: what the value is and what the AI needs it for.
  labelCharacters: 200,
  // A pasted key, token or password, never a file's worth.
  valueBytes: 16 * 1024,
  // Asked, given and declined together; forget one to ask another.
  questions: 20
});
const SECRET_QUESTION_STATES = Object.freeze(["asked", "given", "declined"]);

/**
 * @typedef {object} SecretQuestion
 * @property {string} name the value's name, as Env names a value, and its file's name
 * @property {string} label what the card says the value is for
 * @property {"asked" | "given" | "declined"} state
 * @property {string} askedAt
 * @property {"agent" | "colleague"} askedBy
 * @property {string} answeredAt when it was given or declined, or ""
 * @property {string} answeredBy who gave or declined it (a username), or ""
 */

/** @param {unknown} value @returns {SecretQuestion | null} */
function secretQuestion(value) {
  if (!isRecord(value) || !text(value.name) || !text(value.label).trim() || !SECRET_QUESTION_STATES.includes(value.state)
    || !isTime(value.askedAt)) return null;
  return {
    name: value.name,
    label: text(value.label).trim(),
    state: value.state,
    askedAt: value.askedAt,
    askedBy: value.askedBy === "colleague" ? "colleague" : "agent",
    answeredAt: isTime(value.answeredAt) ? value.answeredAt : "",
    answeredBy: text(value.answeredBy)
  };
}

/**
 * The session's secret questions from its stored text (the metadata value, or the session's metadata record), oldest
 * first; none when the session has none or holds a document this file can't read.
 * @param {unknown} stored
 * @returns {SecretQuestion[]}
 */
function readSecretQuestions(stored) {
  const raw = isRecord(stored) ? stored[SECRET_QUESTIONS_METADATA] : stored;
  let value = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!isRecord(value) || value.schema !== SECRET_QUESTIONS_SCHEMA || !Array.isArray(value.questions)) return [];
  const seen = new Set();
  return value.questions.map(secretQuestion).filter((question) => {
    if (!question || seen.has(question.name)) return false;
    seen.add(question.name);
    return true;
  });
}

/** The questions still waiting for the person, oldest first. @param {SecretQuestion[]} questions */
function pendingSecretQuestions(questions) {
  return questions.filter((question) => question.state === "asked");
}

export {
  SECRET_QUESTIONS_FOLDER,
  SECRET_QUESTIONS_METADATA,
  SECRET_QUESTIONS_SCHEMA,
  SECRET_QUESTION_LIMITS,
  SECRET_QUESTION_STATES,
  pendingSecretQuestions,
  readSecretQuestions
};
