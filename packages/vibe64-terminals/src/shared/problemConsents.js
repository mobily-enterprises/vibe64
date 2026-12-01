// Problem consents: a host that was given a problem (raised by the person with Report a problem or by the session's AI
// with vibe64-helper raise-problem) may ask the person a question about it, such as leave for its support staff to
// read the project for 14 days to diagnose it. The host writes the whole question; Vibe64 names no host. The session
// shows each as a card in its chat, about the problem's reference and the host's link for it, until the signed-in
// person allows it or puts it away. The questions are the session's metadata PROBLEM_CONSENTS_METADATA, one JSON
// document; this file reads it the one way the server and the session's pages read it.

import { isRecord, isTime, text } from "./metadataValues.js";

const PROBLEM_CONSENTS_METADATA = "problem_consents";
const PROBLEM_CONSENTS_SCHEMA = "vibe64.problem-consents.v1";
const PROBLEM_CONSENT_LIMITS = Object.freeze({
  // The host's own name for what it asks, sent back when the person allows it.
  idCharacters: 64,
  // One line the card shows the person.
  questionCharacters: 300,
  // Waiting at once in one session: the oldest goes when another comes.
  consents: 5
});

/**
 * @typedef {object} ProblemConsent
 * @property {string} id the host's name for the question
 * @property {string} question what the card asks the person
 * @property {string} reference the problem the host asks about
 * @property {string} link the host's https address for that problem, or ""
 * @property {string} askedAt
 */

/** The host's id for a question, or "" when it is not one line within its bound. @param {unknown} value */
function problemConsentId(value) {
  const id = text(value);
  return id === id.trim() && id.length <= PROBLEM_CONSENT_LIMITS.idCharacters && /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$/u.test(id) ? id : "";
}

/** The question as the card shows it, one line, or "" when it has no words or is too long. @param {unknown} value */
function problemConsentQuestion(value) {
  const question = text(value).replace(/\s+/gu, " ").trim();
  return question.length <= PROBLEM_CONSENT_LIMITS.questionCharacters ? question : "";
}

/** The host's link for a problem when it is an absolute https address, else "". @param {unknown} value */
function problemLink(value) {
  try {
    return typeof value === "string" && new URL(value).protocol === "https:" ? value : "";
  } catch {
    return "";
  }
}

/** @param {unknown} value @returns {ProblemConsent | null} */
function problemConsent(value) {
  if (!isRecord(value)) return null;
  const id = problemConsentId(value.id);
  const question = problemConsentQuestion(value.question);
  if (!id || !question || !isTime(value.askedAt)) return null;
  return { id, question, reference: text(value.reference), link: problemLink(value.link), askedAt: value.askedAt };
}

/**
 * The session's waiting questions from its stored text (the metadata value, or the session's metadata record), oldest
 * first; none when the session has none or holds a document this file can't read.
 * @param {unknown} stored
 * @returns {ProblemConsent[]}
 */
function readProblemConsents(stored) {
  const raw = isRecord(stored) ? stored[PROBLEM_CONSENTS_METADATA] : stored;
  let value = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!isRecord(value) || value.schema !== PROBLEM_CONSENTS_SCHEMA || !Array.isArray(value.consents)) return [];
  const seen = new Set();
  return value.consents.map(problemConsent).filter((consent) => {
    if (!consent || seen.has(consent.id)) return false;
    seen.add(consent.id);
    return true;
  });
}

export {
  PROBLEM_CONSENTS_METADATA,
  PROBLEM_CONSENTS_SCHEMA,
  PROBLEM_CONSENT_LIMITS,
  problemConsentId,
  problemConsentQuestion,
  problemLink,
  readProblemConsents
};
