import { AppError } from "@jskit-ai/kernel/server/runtime";
import {
  PROBLEM_CONSENTS_METADATA,
  PROBLEM_CONSENTS_SCHEMA,
  PROBLEM_CONSENT_LIMITS,
  problemConsentId,
  problemConsentQuestion,
  problemLink,
  readProblemConsents
} from "../../shared/problemConsents.js";

// Problem consents' owner (shared/problemConsents.js holds their shape): a host that was given a problem may ask the
// person a question about it. `ask` records it as the session's card, at once, through a reload, until the signed-in
// person answers: `allow` tells the host (answerConsent) and shows its words, or its refusal, which keeps the card;
// `dismiss` puts the card away and tells the host nothing. A host without answerConsent asks nothing. The cards are
// the session's metadata, changed one at a time per session and published so its page shows them at once.

const CHANGED = Object.freeze({ reason: "problem-consents-changed", payload: Object.freeze({ clientRefresh: Object.freeze({ includeList: true }) }) });

/**
 * @param {object} dependencies
 * @param {{ createRuntimeWithoutSource: () => Promise<{ store: import("@local/vibe64-runtime/server/types").Vibe64SessionStore }> }} dependencies.project
 * @param {import("./problemReportHost.js").ProblemReportHost} dependencies.host
 * @param {(user: object | null | undefined) => object | null} dependencies.reporter who answers: the signed-in person,
 *   as Report a problem names them (ProblemReportFeature.js's createReporter)
 * @param {(sessionId: string, options: object) => Promise<unknown>} dependencies.publishSessionChanged
 * @param {() => number} [dependencies.now]
 */
function createProblemConsentsService({ project, host, reporter, publishSessionChanged, now = Date.now }) {
  // One change per session at a time: an ask, an allow and a dismiss never overwrite each other.
  const queues = new Map();
  function oneAtATime(sessionId, operation) {
    const previous = queues.get(sessionId) || Promise.resolve();
    const next = previous.catch(() => null).then(operation);
    const settled = next.catch(() => null);
    queues.set(sessionId, settled);
    settled.then(() => queues.get(sessionId) === settled && queues.delete(sessionId));
    return next;
  }

  /** The session's store, refused when the project has no such session. @param {string} sessionId */
  async function sessionStore(sessionId) {
    const { store } = await project.createRuntimeWithoutSource();
    await store.readSession(sessionId);
    return store;
  }

  async function write(store, sessionId, consents) {
    const document = JSON.stringify({ schema: PROBLEM_CONSENTS_SCHEMA, consents });
    if (!consents.length) await store.deleteMetadataValue(sessionId, PROBLEM_CONSENTS_METADATA);
    else await store.writeMetadataValue(sessionId, PROBLEM_CONSENTS_METADATA, document);
    await publishSessionChanged(sessionId, CHANGED).catch(() => null);
  }

  /** The person answering, or a refusal before anything is read. @param {unknown} actor */
  function requirePerson(actor) {
    const person = reporter(/** @type {any} */ (actor));
    if (!person || typeof person.username !== "string" || !person.username) {
      throw new AppError(401, "Sign in to answer the question.", { code: "vibe64_problem_report_person_required" });
    }
    return person;
  }

  /** The waiting card, or a refusal saying it is gone. */
  function waiting(consents, consentId) {
    const consent = consents.find((entry) => entry.id === consentId);
    if (!consent) {
      throw new AppError(404, "This question is already answered or put away.", { code: "vibe64_problem_consent_missing" });
    }
    return consent;
  }

  /**
   * Shows the host's question as the session's card; the same question again replaces it. Nothing when the host takes
   * no answers or the question is not one the card can show.
   * @param {string} sessionId
   * @param {{ id: unknown, question: unknown, reference?: unknown, link?: unknown }} consent
   */
  async function ask(sessionId, { id: rawId, question: rawQuestion, reference = "", link = "" }) {
    const id = problemConsentId(rawId);
    const question = problemConsentQuestion(rawQuestion);
    // readable-check: allow method-probe - optional operation: a host without answerConsent asks the person nothing
    if (typeof host.answerConsent !== "function" || !id || !question) return null;
    const store = await sessionStore(sessionId);
    const card = { id, question, reference: String(reference || ""), link: problemLink(link), askedAt: new Date(now()).toISOString() };
    await oneAtATime(sessionId, async () => {
      const consents = readProblemConsents(await store.readMetadataValue(sessionId, PROBLEM_CONSENTS_METADATA));
      await write(store, sessionId, [...consents.filter((entry) => entry.id !== id), card].slice(-PROBLEM_CONSENT_LIMITS.consents));
    });
    return card;
  }

  /**
   * The signed-in person allows what the card asks: the host is told, and its words come back. A refusal keeps the card.
   * @param {string} sessionId
   * @param {{ consentId: string, actor: unknown }} input
   */
  async function allow(sessionId, { consentId, actor }) {
    const person = requirePerson(actor);
    const store = await sessionStore(sessionId);
    const message = await oneAtATime(sessionId, async () => {
      const consents = readProblemConsents(await store.readMetadataValue(sessionId, PROBLEM_CONSENTS_METADATA));
      const consent = waiting(consents, consentId);
      // readable-check: allow method-probe - optional operation: a host without answerConsent asks the person nothing
      if (typeof host.answerConsent !== "function") {
        throw new AppError(409, "This editor's host takes no answers now: put the question away.", { code: "vibe64_problem_consent_unanswerable" });
      }
      const answer = await host.answerConsent({ consentId: consent.id, allow: true, actor: person });
      await write(store, sessionId, consents.filter((entry) => entry !== consent));
      return String(answer?.message || "");
    });
    return { ok: true, sessionId, consentId, message };
  }

  /**
   * The signed-in person puts the card away; the host is told nothing.
   * @param {string} sessionId
   * @param {{ consentId: string, actor: unknown }} input
   */
  async function dismiss(sessionId, { consentId, actor }) {
    requirePerson(actor);
    const store = await sessionStore(sessionId);
    await oneAtATime(sessionId, async () => {
      const consents = readProblemConsents(await store.readMetadataValue(sessionId, PROBLEM_CONSENTS_METADATA));
      const consent = waiting(consents, consentId);
      await write(store, sessionId, consents.filter((entry) => entry !== consent));
    });
    return { ok: true, sessionId, consentId };
  }

  return Object.freeze({
    allow,
    ask,
    dismiss
  });
}

export { createProblemConsentsService };
