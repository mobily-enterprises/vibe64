import { randomUUID } from "node:crypto";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { normalizeProjectSlug } from "@local/vibe64-core/server/studioProjectContext";
import { timelineActor } from "@local/vibe64-core/server/sessionTimeline";
import {
  SECURE_REQUEST_ASKERS,
  SECURE_REQUEST_CHANGED_EVENT,
  SECURE_REQUEST_DESTINATIONS,
  SECURE_REQUEST_KINDS,
  SECURE_REQUEST_LIMITS,
  secureRequestDestinationLabel,
  secureRequestPath
} from "../../shared/secureRequests.js";
import { questionName, questionValue } from "../secretQuestions/secretQuestionsService.js";

// Secure requests' owner (shared/secureRequests.js holds the names): an asker (Colleague, or an MCP client) asks the
// person it acts for for a secret value; the person answers in Vibe64's own UI, and the asker reads only the outcome. A
// secret goes from the person's answer straight to its destination's own write (envScopes.js, or the session's secret
// questions) and is kept nowhere: not in the request, an event, a log or an answer. Requests live in this process for
// minutes (an editor restart ends every one, as an expiry does) and are answered once, by their own person.

/** @typedef {import("../../shared/secureRequests.js").SecureRequestView} SecureRequestView */
// A destination's refusal of the person (a host's owner-only Env) ends the request; any other failure leaves it
// waiting, so the person can try again or decline.
const PERSON_REFUSALS = new Set(["vibe64_owner_required", "vibe64_operation_owner_required"]);
// A session that no longer takes answers (closed, archived or gone) has no card left to decline, and a decline writes
// nothing: the person's decline still ends its request.
const SESSION_GONE = new Set(["vibe64_secret_question_session_closed", "vibe64_session_not_found"]);

/** Who a request is for: the key the answer must match, and the name the outcome and the timeline say. */
function personOf(actor) {
  return { key: String(actor?.uid ?? actor?.id ?? actor?.username ?? ""), name: timelineActor(actor) };
}

function oneLine(value, limit, what) {
  const text = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  if (!text) throw vibe64Error(`Say ${what}.`, "vibe64_secure_request_invalid", { status: 400 });
  if (text.length > limit) {
    throw vibe64Error(`Keep ${what} to ${limit} characters: it has ${text.length}.`, "vibe64_secure_request_invalid", { status: 400 });
  }
  return text;
}

function oneOf(value, allowed, what) {
  if (!allowed.includes(value)) {
    throw vibe64Error(`${what} is one of ${allowed.join(", ")}.`, "vibe64_secure_request_invalid", { status: 400 });
  }
  return value;
}

function sessionIdOf(value, why) {
  const sessionId = typeof value === "string" ? value.trim() : "";
  if (!sessionId) throw vibe64Error(`Name the session: ${why}.`, "vibe64_secure_request_session_required", { status: 400 });
  return sessionId;
}

const unknownRequest = () => vibe64Error(
  "There is no such request here: it was never made, it ended more than an hour ago, or the editor restarted since. Ask for it again.",
  "vibe64_secure_request_not_found",
  { status: 404 }
);

/**
 * @param {object} dependencies
 * @param {{ environmentForScope: (scope: string) => any }} dependencies.envScopes the project's Envs (envScopes.js)
 * @param {{ ask: Function, give: Function, decline: Function, list: Function }} dependencies.secretQuestions
 * @param {(event: object) => Promise<unknown>} dependencies.publish the runtime's events.publish
 * @param {(projectSlug: string, operation: () => Promise<any>) => Promise<any>} dependencies.inProject runs a read of
 *   the session's secret questions in its project
 * @param {() => number} [dependencies.now]
 * @param {() => string} [dependencies.newId]
 */
function createSecureRequestsService({
  envScopes,
  secretQuestions,
  publish,
  inProject,
  now = Date.now,
  newId = randomUUID
}) {
  /** @type {Map<string, any>} */
  const requests = new Map();
  /** Each pending request's expiry timer and the asker's waits for its outcome. */
  const timers = new Map();
  const waiters = new Map();
  const at = () => new Date(now()).toISOString();

  /** @returns {SecureRequestView} */
  function view(record) {
    return {
      id: record.id,
      kind: record.kind,
      projectSlug: record.projectSlug,
      purpose: record.purpose,
      asker: { ...record.asker },
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      secret: { ...record.secret },
      state: record.state,
      outcome: record.outcome,
      answeredAt: record.answeredAt
    };
  }

  function announce(record) {
    const actorId = record.person.key;
    const payload = { actorId, requestId: record.id, projectSlug: record.projectSlug, state: record.state };
    // Realtime goes only to the request's person; an editor without accounts has one person, so all its clients.
    void Promise.resolve().then(() => publish({
      type: "entity.changed",
      source: "vibe64",
      entity: "secure-request",
      operation: "updated",
      entityId: record.projectSlug,
      ...(actorId ? { actorId, scope: { kind: "user", id: actorId } } : { scope: { kind: "global", id: null } }),
      occurredAt: at(),
      realtime: { audience: actorId ? "actor_user" : "all_clients", event: SECURE_REQUEST_CHANGED_EVENT, payload }
    })).catch(() => null);
    if (record.state !== "pending") {
      clearTimeout(timers.get(record.id));
      timers.delete(record.id);
      for (const resolve of waiters.get(record.id) || []) resolve(view(record));
      waiters.delete(record.id);
    }
  }

  function end(record, state, outcome) {
    record.state = state;
    record.outcome = outcome;
    record.answeredAt = at();
    record.endedAt = now();
    announce(record);
  }

  /** Ends a pending request whose time ran out. */
  function settle(record) {
    if (record.state === "pending" && now() >= Date.parse(record.expiresAt) && !record.answering) {
      end(record, "expired", "Nobody answered in time, so nothing happened.");
    }
    return record;
  }

  /** Settles every request, and drops each ended one kept long enough for its asker to read. */
  function sweep() {
    for (const record of requests.values()) {
      settle(record);
      if (record.state !== "pending" && now() - record.endedAt > SECURE_REQUEST_LIMITS.keptAfterEndMs) requests.delete(record.id);
    }
  }

  /** The request, for its own person only. */
  function personsRequest(id, actor) {
    sweep();
    const record = requests.get(String(id || ""));
    if (!record) throw unknownRequest();
    if (record.person.key !== personOf(actor).key) {
      throw vibe64Error(
        "This request is for another person: only the person it asks can open or answer it.",
        "vibe64_secure_request_other_person",
        { status: 403 }
      );
    }
    return settle(record);
  }

  async function secretTarget({ name: rawName, destination: rawDestination, sessionId: rawSessionId = "" } = {}) {
    const name = questionName(rawName);
    const destination = oneOf(rawDestination, SECURE_REQUEST_DESTINATIONS, "A secret's destination");
    const sessionId = destination === "session"
      ? sessionIdOf(rawSessionId, "a private value for a session's AI goes to that session")
      : (typeof rawSessionId === "string" ? rawSessionId.trim() : "");
    if (destination !== "session" && !envScopes.environmentForScope(destination)) {
      throw vibe64Error(
        `This Vibe64 has no ${secureRequestDestinationLabel(destination)}, so nothing can be set there.`,
        "vibe64_secure_request_destination_unavailable",
        { status: 409 }
      );
    }
    return { name, destination, sessionId };
  }

  /**
   * Asks the person `actor` for a secret. The person sees it on Colleague's card (an asker Colleague) and on the page
   * `path`; a secret for a session's AI shows on that session's card too.
   * @param {object} input
   * @param {{ actor: object | null }} options
   * @returns {Promise<{ ok: true, request: SecureRequestView, path: string }>}
   */
  async function create(input = {}, { actor = null } = {}) {
    const kind = oneOf(input.kind, SECURE_REQUEST_KINDS, "A request's kind");
    let projectSlug;
    try {
      projectSlug = normalizeProjectSlug(input.projectSlug);
    } catch {
      throw vibe64Error("Name the request's project by its slug.", "vibe64_secure_request_invalid", { status: 400 });
    }
    const purpose = oneLine(input.purpose, SECURE_REQUEST_LIMITS.purposeCharacters, "what the request is for");
    const askerKind = oneOf(input.asker?.kind, SECURE_REQUEST_ASKERS, "The asker");
    const askerName = oneLine(
      input.asker?.name || (askerKind === "colleague" ? "Colleague" : ""),
      SECURE_REQUEST_LIMITS.askerNameCharacters,
      "who asks (the client's name)"
    );
    const ttlMs = Math.min(Math.max(Number(input.ttlMs) || SECURE_REQUEST_LIMITS.defaultTtlMs, 60 * 1000), SECURE_REQUEST_LIMITS.maxTtlMs);
    const person = personOf(actor);
    sweep();
    const pending = [...requests.values()].filter((record) => record.person.key === person.key && record.state === "pending");
    if (pending.length >= SECURE_REQUEST_LIMITS.pendingPerPerson) {
      throw vibe64Error(
        `${pending.length} requests already wait for this person: let them answer or decline one first.`,
        "vibe64_secure_request_limit",
        { status: 409 }
      );
    }
    const secret = await secretTarget(input.secret);
    if (secret.destination === "session") {
      // The session's own card, as vibe64-helper secret ask shows it: either card answers it.
      await inProject(projectSlug, () => secretQuestions.ask(secret.sessionId, { name: secret.name, label: purpose, from: "colleague", actor }));
    }
    const id = newId();
    const record = {
      id,
      kind,
      projectSlug,
      purpose,
      person,
      asker: { kind: askerKind, name: askerName },
      createdAt: at(),
      expiresAt: new Date(now() + ttlMs).toISOString(),
      secret,
      state: "pending",
      outcome: "Waiting for the person.",
      answeredAt: "",
      endedAt: 0,
      answering: false
    };
    requests.set(id, record);
    // Node's timer, which a pending request never keeps the server alive for.
    const timer = setTimeout(() => settle(record), ttlMs + 10);
    timer.unref();
    timers.set(id, timer);
    announce(record);
    return { ok: true, request: view(record), path: secureRequestPath(id) };
  }

  /** The request, for its own person: never a value. @param {string} id @param {{ actor: object | null }} options */
  async function read(id, { actor = null } = {}) {
    const record = personsRequest(id, actor);
    await followSessionCard(record);
    return { ok: true, request: view(record) };
  }

  /** The person's requests still waiting, oldest first, optionally only one asker's. */
  async function listPending({ actor = null, askerKind = "" } = {}) {
    sweep();
    const person = personOf(actor);
    const records = [...requests.values()].filter((record) => record.person.key === person.key && record.state === "pending"
      && (!askerKind || record.asker.kind === askerKind));
    for (const record of records) await followSessionCard(record);
    return { ok: true, requests: records.filter((record) => record.state === "pending").map(view) };
  }

  /**
   * Resolves with the request once it is no longer pending (answered, declined or expired), or when `signal` aborts.
   * @param {string} id @param {{ actor: object | null, signal?: AbortSignal }} options
   */
  async function waitForOutcome(id, { actor = null, signal } = {}) {
    const record = personsRequest(id, actor);
    await followSessionCard(record);
    // A signal aborted already fires no abort event: the request as it is, now.
    if (record.state !== "pending" || signal?.aborted) return { ok: true, request: view(record) };
    const request = await new Promise((resolve) => {
      const ended = (value) => {
        signal?.removeEventListener("abort", aborted);
        resolve(value);
      };
      // An aborted wait leaves the request's waiters, so nothing holds it until the request ends.
      function aborted() {
        const rest = (waiters.get(record.id) || []).filter((waiter) => waiter !== ended);
        if (rest.length) waiters.set(record.id, rest);
        else waiters.delete(record.id);
        resolve(view(record));
      }
      waiters.set(record.id, [...(waiters.get(record.id) || []), ended]);
      signal?.addEventListener("abort", aborted, { once: true });
    });
    return { ok: true, request };
  }

  /** A session secret the person answered on the session's own card: the request ends as that card's answer did. */
  async function followSessionCard(record) {
    if (record.state !== "pending" || record.secret.destination !== "session" || record.answering) return;
    const listed = await inProject(record.projectSlug, () => secretQuestions.list(record.secret.sessionId)).catch(() => null);
    // A session that can't be read now leaves the request as it is; its answer reads it again.
    if (!Array.isArray(listed?.questions) || record.state !== "pending" || record.answering) return;
    const question = listed.questions.find((entry) => entry.name === record.secret.name);
    if (question?.state === "given") end(record, "set", `${record.secret.name} is given to the session's AI as a private file.`);
    else if (question?.state === "declined") end(record, "declined", `The person declined ${record.secret.name}.`);
    else if (!question) end(record, "declined", `${record.secret.name} is no longer asked in that session.`);
  }

  /** A change of session `sessionId`: each request waiting on its card reads the card again. @param {string} sessionId */
  function followSession(sessionId) {
    const waiting = [...requests.values()].filter((record) => record.state === "pending"
      && record.secret.destination === "session" && record.secret.sessionId === sessionId);
    return Promise.all(waiting.map(followSessionCard));
  }

  async function writeSecret(record, value, actor) {
    const { name, destination, sessionId } = record.secret;
    if (destination === "session") {
      await secretQuestions.give(sessionId, { name, value, actor });
      return `${name} is given to the session's AI as a private file.`;
    }
    const environment = envScopes.environmentForScope(destination);
    // Each store's own write and permission: Development Env the project's, Staging Env the host's, and Production's
    // secrets the host's Production card's own write, as the person who set it.
    if (destination === "production") await environment.savePersonSecret({ actor, key: name, projectSlug: record.projectSlug, value });
    else await environment.setVariable({ actor, key: name, projectSlug: record.projectSlug, secret: true, sessionId, value });
    return `${name} is set in ${secureRequestDestinationLabel(destination)}.`;
  }

  /**
   * The person's answer: give a secret's value, or decline. Once only, by the request's own person, in its own project;
   * the value goes to its destination and nowhere else.
   * @param {string} id
   * @param {{ decision: "give" | "decline", value?: string }} answer
   * @param {{ actor: object | null, projectSlug: string }} options
   */
  async function answer(id, { decision, value } = {}, { actor = null, projectSlug = "" } = {}) {
    const record = personsRequest(id, actor);
    if (projectSlug !== record.projectSlug) throw unknownRequest();
    await followSessionCard(record);
    if (record.state === "expired") {
      throw vibe64Error("This request expired, so nothing happened: ask for it again.", "vibe64_secure_request_expired", { status: 410 });
    }
    if (record.state !== "pending" || record.answering) {
      throw vibe64Error("This request is already answered: each is answered once.", "vibe64_secure_request_used", { status: 409 });
    }
    oneOf(decision, ["give", "decline"], "The answer");
    const secretValue = decision === "give" ? questionValue(value) : "";
    record.answering = true;
    try {
      if (decision === "decline") {
        if (record.secret.destination === "session") {
          await secretQuestions.decline(record.secret.sessionId, { name: record.secret.name, actor }).catch((error) => {
            if (!SESSION_GONE.has(error?.code)) throw error;
          });
        }
        end(record, "declined", `The person declined ${record.secret.name}.`);
      } else {
        try {
          end(record, "set", await writeSecret(record, secretValue, actor));
        } catch (error) {
          if (!PERSON_REFUSALS.has(error?.code)) throw error;
          end(record, "refused", String(error.message || "The destination refused this person."));
        }
      }
    } finally {
      record.answering = false;
      // An answer in flight held back the expiry; one that failed after the request's time ran out ends it now, as its
      // timer, which fired meanwhile, could not.
      settle(record);
    }
    return { ok: true, request: view(record) };
  }

  function close() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const [id, list] of waiters) {
      const record = requests.get(id);
      for (const resolve of list) resolve(view(record));
    }
    waiters.clear();
  }

  return Object.freeze({
    answer,
    close,
    create,
    followSession,
    listPending,
    read,
    waitForOutcome
  });
}

export { createSecureRequestsService, personOf };
