// Secure requests: what an asker (Colleague, or an MCP client by its name) asks the signed-in person for in Vibe64's own
// UI, so that no AI model ever sees a secret value and nothing consequential happens silently. A secret request names a
// value and where it goes; a confirmation names an action (for now Save of a session). The person answers on a card in
// Colleague's chat or on the request's one-time page; the asker is told only the outcome. This file holds the names the
// server, the pages and the asker share; the server owns the requests (server/secureRequests/).

const SECURE_REQUEST_KINDS = Object.freeze(["secret", "confirmation"]);
// Where a secret goes: the session AI's private file (secret questions), Development Env, Staging Env, or Production
// secrets at the host's provider. Each is written through that store's own write path and permission.
const SECURE_REQUEST_DESTINATIONS = Object.freeze(["session", "development", "staging", "production"]);
const SECURE_REQUEST_ACTIONS = Object.freeze(["save"]);
const SECURE_REQUEST_ASKERS = Object.freeze(["colleague", "mcp"]);
const SECURE_REQUEST_STATES = Object.freeze(["pending", "set", "declined", "confirmed", "failed", "refused", "expired"]);
const SECURE_REQUEST_LIMITS = Object.freeze({
  purposeCharacters: 200,
  askerNameCharacters: 80,
  // Pending at once for one person; an answered or expired one no longer counts.
  pendingPerPerson: 20,
  defaultTtlMs: 15 * 60 * 1000,
  maxTtlMs: 60 * 60 * 1000,
  // How long an answered or expired request stays readable, so its asker reads the outcome.
  keptAfterEndMs: 60 * 60 * 1000
});
const SECURE_REQUEST_CHANGED_EVENT = "vibe64.secure-request.changed";

const DESTINATION_LABELS = Object.freeze({
  session: "this session's AI (a private file)",
  development: "Development Env",
  staging: "Staging Env",
  production: "Production secrets"
});

/** The one-time page where the person answers request `id`, on the editor's own origin. @param {string} id */
function secureRequestPath(id) {
  return `/app/requests/${encodeURIComponent(id)}`;
}

/** Where a secret goes, in the person's words. @param {string} destination */
function secureRequestDestinationLabel(destination) {
  return DESTINATION_LABELS[destination] || destination;
}

/**
 * The refusal an assistant's tool gives when a secret value arrives as an argument: it names the value(s), never a
 * value, and the request flow the person answers instead. Nothing is done with the call.
 * @param {string[]} names
 */
function secretArgumentRefusal(names) {
  const named = names.filter(Boolean).join(", ") || "a secret";
  return {
    ok: false,
    code: "vibe64_secret_argument_refused",
    error: `A secret value is never taken as a tool argument, so nothing was done with ${named}. Make a secure request `
      + "for it instead (a secret request naming the value and its destination): the person types it into Vibe64's own "
      + "card or the request's page, and you are told only whether it was set."
  };
}

/**
 * @typedef {object} SecureRequestView what the person and the asker read of a request: never a value
 * @property {string} id
 * @property {"secret" | "confirmation"} kind
 * @property {string} projectSlug
 * @property {string} purpose
 * @property {{ kind: "colleague" | "mcp", name: string }} asker
 * @property {string} createdAt
 * @property {string} expiresAt
 * @property {{ name: string, destination: string, sessionId: string } | null} secret
 * @property {{ action: "save", sessionId: string, destination: string, changes: string } | null} confirmation
 * @property {"pending" | "set" | "declined" | "confirmed" | "failed" | "refused" | "expired"} state
 * @property {string} outcome one line for the asker, never a value
 * @property {string} answeredAt
 */

export {
  SECURE_REQUEST_ACTIONS,
  SECURE_REQUEST_ASKERS,
  SECURE_REQUEST_CHANGED_EVENT,
  SECURE_REQUEST_DESTINATIONS,
  SECURE_REQUEST_KINDS,
  SECURE_REQUEST_LIMITS,
  SECURE_REQUEST_STATES,
  secretArgumentRefusal,
  secureRequestDestinationLabel,
  secureRequestPath
};
