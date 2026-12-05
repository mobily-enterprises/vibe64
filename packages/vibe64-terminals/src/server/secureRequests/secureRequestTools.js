import { authenticatedVibe64User } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { secureRequestDestinationLabel } from "../../shared/secureRequests.js";

// What Colleague's secure request tools do and answer: an ask as the person whose turn it is, in the project of the
// call, answered with where the person answers and how Colleague hears the outcome; a read of one it made. Never a
// value: a request holds none.

const WATCH_HINT = "You are told only the outcome: start a watch (source secure-request, input { projectSlug, requestId }, "
  + "condition answered) to hear it, or read it with secure-requests.read.";

/** A view without its empty half (a secret's confirmation, a confirmation's secret), as a tool's output holds it. */
function compactView(request) {
  return Object.fromEntries(Object.entries(request).filter(([, value]) => value !== null));
}

/**
 * Where the person answers an ask and how Colleague hears the outcome.
 * @param {{ request: import("../../shared/secureRequests.js").SecureRequestView, path: string }} created
 */
function askedText({ request, path }) {
  const what = request.kind === "secret"
    ? `a card asking for ${request.secret.name} (for ${secureRequestDestinationLabel(request.secret.destination)})`
    : `a card asking them to confirm Save of this session's work to ${request.confirmation.destination}`;
  return `The person now sees ${what} in your chat, and can open it at ${path}. It expires at ${request.expiresAt}. ${WATCH_HINT} `
    + "Never ask for a secret value in the chat, and never repeat one.";
}

/**
 * @param {ReturnType<typeof import("./secureRequestsService.js").createSecureRequestsService>} secureRequests
 */
function createSecureRequestTools(secureRequests) {
  async function asked(input, context) {
    const created = await secureRequests.create({
      ...input,
      projectSlug: String(currentProjectRequestContext()?.slug || ""),
      asker: { kind: "colleague" }
    }, { actor: authenticatedVibe64User(context), context });
    return {
      ok: true,
      requestId: created.request.id,
      path: created.path,
      request: compactView(created.request),
      text: askedText(created)
    };
  }

  /** @param {{ name: string, purpose: string, destination: string, sessionId?: string }} input @param {{ context: object }} options */
  function requestSecret({ name, purpose, destination, sessionId = "" }, { context }) {
    return asked({ kind: "secret", purpose, secret: { name, destination, sessionId } }, context);
  }

  /** @param {{ action: string, purpose: string, sessionId: string }} input @param {{ context: object }} options */
  function requestConfirmation({ action, purpose, sessionId }, { context }) {
    return asked({ kind: "confirmation", purpose, confirmation: { action, sessionId } }, context);
  }

  /** @param {{ requestId: string }} input @param {{ context: object }} options */
  async function read({ requestId }, { context }) {
    const { request } = await secureRequests.read(requestId, { actor: authenticatedVibe64User(context) });
    return { ok: true, requestId: request.id, request: compactView(request) };
  }

  /** The person's own: their pending requests, and their answer. */
  function listPending({ asker = "" }, { context }) {
    return secureRequests.listPending({ actor: authenticatedVibe64User(context), askerKind: asker });
  }

  function answer({ requestId, decision, value }, { context }) {
    return secureRequests.answer(requestId, { decision, value }, {
      actor: authenticatedVibe64User(context),
      projectSlug: String(currentProjectRequestContext()?.slug || ""),
      context
    });
  }

  return Object.freeze({
    answer,
    listPending,
    read,
    requestConfirmation,
    requestSecret
  });
}

export { createSecureRequestTools };
