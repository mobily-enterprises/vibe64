import { defineFeature } from "@jskit-ai/kernel/server/features";

const ACTION_READ_SECURE_REQUEST = "vibe64.secure-requests.read";

/** @typedef {import("./types.js").ColleagueService} ColleagueService */

/**
 * What a watcher (Colleague, or an agent through its MCP door) watches of a secure request it made: only its outcome
 * (set, declined, confirmed, failed, refused or expired), read through the request's own read operation as the
 * watching person, whose context the host resolves (a person's request, or an agent's person resolved afresh), never
 * a value.
 * @param {{ actions: import("@jskit-ai/kernel/server/types").ActionCatalogue }} dependencies
 */
function secureRequestWatchSource({ actions }) {
  async function read({ requestId }, context) {
    let request;
    try {
      ({ request } = await actions.execute({ actionId: ACTION_READ_SECURE_REQUEST, input: { requestId }, context }));
    } catch (error) {
      // Colleague reports a refused reading (ok false) with its own reason.
      return { ok: false, code: String(error?.code || "vibe64_secure_request_unreadable"), error: String(error?.message || "") };
    }
    return {
      fingerprint: request.state,
      summary: request.state === "pending" ? "Waiting for the person." : request.outcome,
      conditionsMet: request.state === "pending" ? [] : ["answered"]
    };
  }

  return Object.freeze({
    id: "secure-request",
    label: "Secure request",
    description: "A secret or a confirmation you asked the person for with secure-requests: whether they answered, and "
      + "its outcome (never a value).",
    input: { projectSlug: "The exact project slug.", requestId: "The requestId the request returned." },
    conditions: { answered: "The person set, declined or confirmed it, or it expired (reported at once if it already did)." },
    entity: "secure-request",
    read
  });
}

// Colleague hears a secure request's outcome as any of its watches: the watch source is registered once both exist.
// It reads through the secure request read operation, so it requires the runtime's catalogue, which a feature's context
// gives only a feature that declares actions.
const Vibe64ColleagueSecureRequestsFeature = defineFeature({
  id: "vibe64.colleague.secure-requests",
  requires: {
    actions: "runtime.actions",
    colleague: "vibe64.colleague",
    secureRequests: "vibe64.secure-requests"
  },
  provides: {
    secureRequestWatch: "vibe64.colleague.secure-request-watch"
  },
  /**
   * @param {{ actions: import("@jskit-ai/kernel/server/types").ActionCatalogue, colleague: ColleagueService }} capabilities
   */
  setup({ actions, colleague }) {
    const source = secureRequestWatchSource({ actions });
    colleague.registerWatchSource(source);
    return { secureRequestWatch: source };
  }
});

export { Vibe64ColleagueSecureRequestsFeature, secureRequestWatchSource };
