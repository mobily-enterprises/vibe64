import { defineFeature } from "@jskit-ai/kernel/server/features";
import { authenticatedVibe64User } from "@local/vibe64-core/server/actionContext";

/** @typedef {import("./types.js").ColleagueService} ColleagueService */

/**
 * What Colleague watches of a secure request it made: only its outcome (set, declined, confirmed, failed, refused or
 * expired), read as the watching person, never a value.
 * @param {{ read: (id: string, options: { actor: object | null }) => Promise<{ request: any }> }} secureRequests
 */
function secureRequestWatchSource(secureRequests) {
  async function read({ requestId }, context) {
    let request;
    try {
      ({ request } = await secureRequests.read(requestId, { actor: authenticatedVibe64User(context) }));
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
const Vibe64ColleagueSecureRequestsFeature = defineFeature({
  id: "vibe64.colleague.secure-requests",
  requires: {
    colleague: "vibe64.colleague",
    secureRequests: "vibe64.secure-requests"
  },
  provides: {
    secureRequestWatch: "vibe64.colleague.secure-request-watch"
  },
  /**
   * @param {{ colleague: ColleagueService, secureRequests: any }} capabilities
   */
  setup({ colleague, secureRequests }) {
    const source = secureRequestWatchSource(secureRequests);
    colleague.registerWatchSource(source);
    return { secureRequestWatch: source };
  }
});

export { Vibe64ColleagueSecureRequestsFeature, secureRequestWatchSource };
