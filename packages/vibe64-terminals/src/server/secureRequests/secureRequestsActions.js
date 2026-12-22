import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { NOT_A_TOOL, PROJECT_OPERATION, WORKSPACE_OPERATION } from "@local/vibe64-core/server/actionContext";
import { VIBE64_COMMAND, VIBE64_QUERY } from "@local/vibe64-core/shared/actionFields";
import { SECRET_QUESTION_LIMITS } from "../../shared/secretQuestions.js";
import { SECURE_REQUEST_DESTINATIONS, SECURE_REQUEST_LIMITS } from "../../shared/secureRequests.js";
import { shortText as text } from "../secretQuestions/secretQuestionsActions.js";

// Secure requests' operations. Colleague asks for a secret with its one tool and reads the outcome; the person answers
// from the card or the request's page, never through a tool, so no assistant ever handles a value. The service checks every
// rule and says what is missing without repeating a value; the schemas only bound what arrives.

const ACTION_REQUEST_SECRET = "vibe64.secure-requests.secret.request";
const ACTION_READ_SECURE_REQUEST = "vibe64.secure-requests.read";
const ACTION_LIST_SECURE_REQUESTS = "vibe64.secure-requests.pending.list";
const ACTION_ANSWER_SECURE_REQUEST = "vibe64.secure-requests.answer";

const requestId = { type: "string", minLength: 1, maxLength: 128, required: true };
const sessionId = { type: "string", minLength: 1, maxLength: 256, required: false };
const purpose = { type: "string", noTrim: true, minLength: 1, maxLength: SECURE_REQUEST_LIMITS.purposeCharacters * 2, required: true };

const secretRequestInputValidator = deepFreeze({
  mode: "create",
  schema: createSchema({
    name: { type: "string", noTrim: true, minLength: 1, maxLength: SECRET_QUESTION_LIMITS.nameCharacters * 2, required: true },
    purpose,
    destination: { type: "string", enum: [...SECURE_REQUEST_DESTINATIONS], required: true },
    sessionId
  })
});
const requestReadInputValidator = deepFreeze({ mode: "create", schema: createSchema({ requestId }) });
const pendingListInputValidator = deepFreeze({
  mode: "create",
  schema: createSchema({
    asker: { type: "string", enum: ["colleague", "mcp"], required: false }
  })
});
const answerInputValidator = deepFreeze({
  mode: "create",
  schema: createSchema({
    requestId,
    decision: { type: "string", enum: ["give", "decline"], required: true },
    value: { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.valueBytes * 2, required: false }
  })
});
// The page's answer body: the value travels here only, never in the path.
const answerBodyValidator = deepFreeze({
  mode: "create",
  schema: createSchema({
    decision: { type: "string", enum: ["give", "decline"], required: true },
    value: { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.valueBytes * 2, required: false }
  })
});

// What a tool answers, which its catalogue offers only with an output schema: a request's view, never a value.
const requestOutput = {
  type: "object",
  required: false,
  schema: createSchema({
    id: text(128),
    kind: text(32),
    projectSlug: text(128),
    purpose: text(SECURE_REQUEST_LIMITS.purposeCharacters * 2),
    state: text(32),
    outcome: text(2048),
    createdAt: text(64),
    expiresAt: text(64),
    answeredAt: text(64),
    asker: { type: "object", required: false, schema: createSchema({ kind: text(32), name: text(SECURE_REQUEST_LIMITS.askerNameCharacters * 2) }) },
    secret: { type: "object", required: false, schema: createSchema({ name: text(256), destination: text(32), sessionId: text(256) }) }
  })
};
const toolOutput = Object.freeze({
  mode: "replace",
  schema: createSchema({
    ok: { type: "boolean", required: true },
    requestId: text(128),
    path: text(512),
    text: text(4096),
    request: requestOutput,
    code: text(128),
    error: text(4096)
  })
});

/**
 * @param {object} dependencies
 * @param {ReturnType<typeof import("./secureRequestTools.js").createSecureRequestTools>} dependencies.secureRequestTools
 */
function createSecureRequestsActions({ secureRequestTools }) {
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
      execute: (input, context) => secureRequestTools.requestSecret(input, { context })
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: ACTION_READ_SECURE_REQUEST,
      input: requestReadInputValidator,
      extensions: {
        assistant: {
          description: "Read one secure request you made, by requestId: its state (pending, set, declined, refused or "
            + "expired) and its outcome line. It never holds a value.",
          output: toolOutput
        },
        vibe64: WORKSPACE_OPERATION
      },
      execute: (input, context) => secureRequestTools.read(input, { context })
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: ACTION_LIST_SECURE_REQUESTS,
      input: pendingListInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: (input, context) => secureRequestTools.listPending(input, { context })
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_ANSWER_SECURE_REQUEST,
      input: answerInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input, context) => secureRequestTools.answer(input, { context })
    })
  ]);
}

export {
  ACTION_ANSWER_SECURE_REQUEST,
  ACTION_LIST_SECURE_REQUESTS,
  ACTION_READ_SECURE_REQUEST,
  ACTION_REQUEST_SECRET,
  answerBodyValidator,
  createSecureRequestsActions,
  pendingListInputValidator,
  requestReadInputValidator
};
