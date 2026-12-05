import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import {
  NOT_A_TOOL,
  PROJECT_OPERATION,
  WORKSPACE_OPERATION,
  authenticatedVibe64User
} from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { VIBE64_COMMAND, VIBE64_QUERY } from "@local/vibe64-core/shared/actionFields";
import { SECRET_QUESTION_LIMITS } from "../../shared/secretQuestions.js";
import {
  SECURE_REQUEST_ACTIONS,
  SECURE_REQUEST_DESTINATIONS,
  SECURE_REQUEST_LIMITS,
  secureRequestDestinationLabel
} from "../../shared/secureRequests.js";

// Secure requests' operations. Colleague asks with its two tools and reads the outcome; the person answers from the
// card or the request's page, never through a tool, so no assistant ever handles a value. The service checks every
// rule and says what is missing without repeating a value; the schemas only bound what arrives.

const ACTION_REQUEST_SECRET = "vibe64.secure-requests.secret.request";
const ACTION_REQUEST_CONFIRMATION = "vibe64.secure-requests.confirmation.request";
const ACTION_READ_SECURE_REQUEST = "vibe64.secure-requests.read";
const ACTION_LIST_SECURE_REQUESTS = "vibe64.secure-requests.pending.list";
const ACTION_ANSWER_SECURE_REQUEST = "vibe64.secure-requests.answer";

const requestId = { type: "string", minLength: 1, maxLength: 128, required: true };
const sessionId = { type: "string", minLength: 1, maxLength: 256, required: false };
const purpose = { type: "string", noTrim: true, minLength: 1, maxLength: SECURE_REQUEST_LIMITS.purposeCharacters * 2, required: true };

const secretRequestInputValidator = deepFreeze({ mode: "create", schema: createSchema({
  name: { type: "string", noTrim: true, minLength: 1, maxLength: SECRET_QUESTION_LIMITS.nameCharacters * 2, required: true },
  purpose,
  destination: { type: "string", enum: [...SECURE_REQUEST_DESTINATIONS], required: true },
  sessionId
}) });
const confirmationRequestInputValidator = deepFreeze({ mode: "create", schema: createSchema({
  action: { type: "string", enum: [...SECURE_REQUEST_ACTIONS], required: true },
  purpose,
  sessionId: { ...sessionId, required: true }
}) });
const requestReadInputValidator = deepFreeze({ mode: "create", schema: createSchema({ requestId }) });
const pendingListInputValidator = deepFreeze({ mode: "create", schema: createSchema({
  asker: { type: "string", enum: ["colleague", "mcp"], required: false }
}) });
const answerInputValidator = deepFreeze({ mode: "create", schema: createSchema({
  requestId,
  decision: { type: "string", enum: ["give", "confirm", "decline"], required: true },
  value: { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.valueBytes * 2, required: false }
}) });
// The page's answer body: the value travels here only, never in the path.
const answerBodyValidator = deepFreeze({ mode: "create", schema: createSchema({
  decision: { type: "string", enum: ["give", "confirm", "decline"], required: true },
  value: { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.valueBytes * 2, required: false }
}) });

const projectSlugOf = () => String(currentProjectRequestContext()?.slug || "");

// What a tool answers, which its catalogue offers only with an output schema: a request's view, never a value.
const text = (maxLength) => ({ type: "string", noTrim: true, maxLength, required: false });
const requestOutput = {
  type: "object",
  required: false,
  schema: createSchema({
    id: text(128), kind: text(32), projectSlug: text(128), purpose: text(SECURE_REQUEST_LIMITS.purposeCharacters * 2),
    state: text(32), outcome: text(2048), createdAt: text(64), expiresAt: text(64), answeredAt: text(64),
    asker: { type: "object", required: false, schema: createSchema({ kind: text(32), name: text(SECURE_REQUEST_LIMITS.askerNameCharacters * 2) }) },
    secret: { type: "object", required: false, schema: createSchema({ name: text(256), destination: text(32), sessionId: text(256) }) },
    confirmation: { type: "object", required: false,
      schema: createSchema({ action: text(32), sessionId: text(256), destination: text(4096), changes: text(1024) }) }
  })
};
const toolOutput = Object.freeze({
  mode: "replace",
  schema: createSchema({
    ok: { type: "boolean", required: true },
    requestId: text(128), path: text(512), text: text(4096), request: requestOutput, code: text(128), error: text(4096)
  })
});

/** A view without its empty half (a secret's confirmation, a confirmation's secret), as a tool's output holds it. */
function compactView(request) {
  return Object.fromEntries(Object.entries(request).filter(([, value]) => value !== null));
}

const WATCH_HINT = "You are told only the outcome: start a watch (source secure-request, input { projectSlug, requestId }, "
  + "condition answered) to hear it, or read it with secure-requests.read.";

/**
 * What Colleague reads back from an ask: where the person answers and how it hears the outcome, never a value.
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
 * @param {object} dependencies
 * @param {ReturnType<typeof import("./secureRequestsService.js").createSecureRequestsService>} dependencies.secureRequests
 */
function createSecureRequestsActions({ secureRequests }) {
  return Object.freeze([
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_REQUEST_SECRET,
      input: secretRequestInputValidator,
      extensions: {
        assistant: {
          description: "Ask the person, on a secure card in your chat (and its one-time page), for a secret value: an API "
            + "key, token or password. name is the value's name as Env names it; purpose says what it is for; destination "
            + "is where it goes: development (Development Env), staging (Staging Env), production (Production secrets at "
            + "the host's provider), or session (the private file of the exact session's coding AI; pass sessionId). The "
            + "value goes from the person's masked field straight to that store: you never see it, and you are told only "
            + "whether it was set or declined. Use this whenever a value is secret; never ask for one in the chat, and "
            + "never take one pasted there: tell the person to use the card instead.",
          output: toolOutput
        },
        vibe64: PROJECT_OPERATION
      },
      async execute(input, context) {
        const created = await secureRequests.create({
          kind: "secret",
          projectSlug: projectSlugOf(),
          purpose: input.purpose,
          asker: { kind: "colleague" },
          secret: { name: input.name, destination: input.destination, sessionId: input.sessionId || "" }
        }, { actor: authenticatedVibe64User(context), context });
        return { ok: true, requestId: created.request.id, path: created.path, request: compactView(created.request), text: askedText(created) };
      }
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_REQUEST_CONFIRMATION,
      input: confirmationRequestInputValidator,
      extensions: {
        assistant: {
          description: "Ask the person to confirm a consequential action on a card in your chat (and its one-time page). "
            + "action save: Save the exact session's work (sessionId), to the destination the card shows. Nothing happens "
            + "until they press Confirm; Decline or expiry does nothing. purpose says why, in a line. You are told the "
            + "outcome: saved (with Save's result), failed, declined or expired. This is the only way you save a session.",
          output: toolOutput
        },
        vibe64: PROJECT_OPERATION
      },
      async execute(input, context) {
        const created = await secureRequests.create({
          kind: "confirmation",
          projectSlug: projectSlugOf(),
          purpose: input.purpose,
          asker: { kind: "colleague" },
          confirmation: { action: input.action, sessionId: input.sessionId }
        }, { actor: authenticatedVibe64User(context), context });
        return { ok: true, requestId: created.request.id, path: created.path, request: compactView(created.request), text: askedText(created) };
      }
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: ACTION_READ_SECURE_REQUEST,
      input: requestReadInputValidator,
      extensions: {
        assistant: {
          description: "Read one secure request you made, by requestId: its state (pending, set, declined, confirmed, "
            + "failed, refused or expired) and its outcome line. It never holds a value.",
          output: toolOutput
        },
        vibe64: WORKSPACE_OPERATION
      },
      async execute(input, context) {
        const { request } = await secureRequests.read(input.requestId, { actor: authenticatedVibe64User(context) });
        return { ok: true, requestId: request.id, request: compactView(request) };
      }
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: ACTION_LIST_SECURE_REQUESTS,
      input: pendingListInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: (input, context) => secureRequests.listPending({ actor: authenticatedVibe64User(context), askerKind: input.asker || "" })
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_ANSWER_SECURE_REQUEST,
      input: answerInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input, context) => secureRequests.answer(input.requestId, { decision: input.decision, value: input.value },
        { actor: authenticatedVibe64User(context), projectSlug: projectSlugOf(), context })
    })
  ]);
}

export {
  ACTION_ANSWER_SECURE_REQUEST,
  ACTION_LIST_SECURE_REQUESTS,
  ACTION_READ_SECURE_REQUEST,
  ACTION_REQUEST_CONFIRMATION,
  ACTION_REQUEST_SECRET,
  answerBodyValidator,
  createSecureRequestsActions,
  pendingListInputValidator,
  requestReadInputValidator
};
