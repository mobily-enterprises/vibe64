import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { conversationTransportSchema } from "./conversationTransportSchema.js";
import { mainConversationRequestContext } from "./mainConversationAuthority.js";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { personTyped } from "@local/vibe64-core/server/actionContext";
import { ACTION_READ_CANONICAL_AGENT_GOAL, ACTION_UPDATE_CANONICAL_AGENT_GOAL } from "@local/vibe64-terminals/server/actions";
import {
  ACTION_INTERRUPT_AGENT_TURN,
  ACTION_READ_CONVERSATION_CONTEXT,
  ACTION_SEND_AGENT_MESSAGE,
  ACTION_UPDATE_ASSISTANT_SELECTION
} from "./sessionActions.js";
import { agentMessageActionInputValidator, assistantSelectionUpdateActionInputValidator } from "./inputSchemas.js";
import { mainConversationTarget, temporaryConversationTarget } from "../shared/conversationIdentity.js";

/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

function withoutFields(schema, excluded) {
  return Object.fromEntries(Object.entries(schema.getFieldDefinitions()).filter(([key]) => !excluded.includes(key)));
}

const messageFields = withoutFields(
  agentMessageActionInputValidator.schema,
  ["sessionId", "message", "messageId", "attachmentIds", "submissionKind"]
);
const selectionFields = withoutFields(assistantSelectionUpdateActionInputValidator.schema, ["sessionId"]);
const mainConversationDataSchema = createSchema(messageFields);
const mainConversationSelectionSchema = createSchema(selectionFields);

function unavailable(message = "This Main conversation is unavailable.", code = "conversation_forbidden", statusCode = 403) {
  return new AppError(statusCode, message, { code });
}

function pickFields(input, fields) {
  return Object.fromEntries(Object.keys(fields).filter(key => Object.hasOwn(input || {}, key)).map(key => [key, input[key]]));
}

/**
 * Main's original browser acknowledges the product operation. A native turn ID
 * is not an authored transcript receipt.
 */
function operationResult(result) {
  const fields = {
    delivered: "boolean",
    duplicate: "boolean",
    messageId: "string",
    deliveryMode: "string",
    code: "string",
    error: "string",
    status: "string",
    interrupted: "boolean",
    routingCancelled: "boolean",
    operationOutcome: "string",
    retryable: "boolean",
    refreshRecommended: "boolean",
    // A held message's answer names what its delivery waits for.
    waitingFor: "string"
  };
  return {
    ok: result?.ok !== false,
    ...Object.fromEntries(Object.entries(fields).filter(([key, type]) => typeof result?.[key] === type)
      .map(([key]) => [key, result[key]]))
  };
}

/**
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actions
 * @param {(sessionId: string, messageId: string) => object | null | Promise<object | null>} dependencies.inspectHeldMessage
 *   a held Main chat message's delivery check (null when no send of it is held or recorded), which never opens the
 *   native conversation; one only the session's records know is marked `recorded`
 * @param {TerminalsService} dependencies.terminals
 */
function createMainBrowserConversations({ actions, inspectHeldMessage, terminals }) {
  async function open({ id, context }) {
    const temporary = temporaryConversationTarget(id);
    const target = temporary || mainConversationTarget(id);
    if (!target) throw unavailable();
    const accessTarget = { projectSlug: target.projectSlug, sessionId: target.sessionId };
    // Never retain an action contributor's cached authority for a later read,
    // subscription publication or mutation.
    const requestContext = mainConversationRequestContext(context);
    // The person's own message typed in the tab goes on as their request (personTyped: channel api, never Colleague's
    // or an MCP client's), so the acts only they do read it (sessionMessages.js sendMainChatMessage, personActs.js).
    // 23 Dec 2026, production: the retained context's internal channel reached the send, so no message typed in the
    // tab (a reply, a held send, a steer) ever did one: the owner's yes to the AI's question for such an act (then a deep
    // run's accept question, an act gone since 24 Dec 2026), three times, did nothing and said nothing.
    const sendContext = personTyped(context) ? { ...requestContext, channel: "api" } : requestContext;
    const grant = await actions.execute({ actionId: ACTION_READ_CONVERSATION_CONTEXT, input: accessTarget, context: requestContext });
    const actorId = grant.actor.id;

    async function currentAccess() {
      const current = await actions.execute({ actionId: ACTION_READ_CONVERSATION_CONTEXT, input: accessTarget, context: requestContext });
      if (current.actor.id !== actorId) throw unavailable();
      return current;
    }

    async function withTerminals(operation) {
      const current = await currentAccess();
      return runWithProjectRequestContext({ ...current.project, vibe64User: current.user }, () => operation({
        vibe64User: current.user,
        browserAuthority: { ...target, actorId, requestContext }
      }));
    }

    function withConversation(operation) {
      return withTerminals(async options => operation(await (temporary
        ? terminals.openTemporaryBrowserConversation(target.sessionId, target.conversationId, options)
        : terminals.openBrowserConversation(target.sessionId, options))));
    }

    async function execute(actionId, input = {}, actionContext = requestContext) {
      await currentAccess();
      return actions.execute({ actionId, input: { ...input, ...target }, context: actionContext });
    }

    async function read(query = {}) {
      const options = { limit: "10", pageUnit: "messages" };
      for (const key of ["beforeTurnId", "limit"]) if (Object.hasOwn(query, key)) options[key] = query[key];
      const { configuration: _configuration, ...state } = await withConversation(conversation => conversation.read(options));
      return { ...state, id };
    }

    async function send(input) {
      if (temporary) return operationResult(await withConversation(conversation => conversation.send(input)));
      return operationResult(await execute(ACTION_SEND_AGENT_MESSAGE, {
        ...pickFields(input.data, messageFields),
        message: input.text,
        messageId: input.messageId,
        // The person's plain message has no turn expectation: Routing
        // steers it into a running turn or starts one. Only explicit
        // steering keeps its finished-turn rejection and fallback.
        ...(input.steer === true ? { submissionKind: "steer" } : {}),
        ...(Object.hasOwn(input, "attachmentIds") ? { attachmentIds: input.attachmentIds } : {})
      }, sendContext));
    }

    async function cancel() {
      return operationResult(temporary
        ? await withConversation(conversation => conversation.cancel())
        : await execute(ACTION_INTERRUPT_AGENT_TURN));
    }

    async function select(input) {
      if (temporary) return operationResult(await withConversation(conversation => conversation.select(input)));
      return operationResult(await execute(ACTION_UPDATE_ASSISTANT_SELECTION, pickFields(input, selectionFields)));
    }

    /**
     * A held message answers from its delivery, which may still wait for the workspace preparation, without opening
     * the native conversation. One whose delivery ended without saying whether it reached the assistant, and one
     * only the session's records know (the editor restarted since), are the conversation's to answer first: its
     * answer stands unless it knows nothing of the message.
     */
    async function inspectDelivery(input) {
      const held = temporary ? null : await withTerminals(() => inspectHeldMessage(target.sessionId, input.messageId));
      if (held && !held.recorded && held.status !== "unknown") return held;
      const inspected = await withConversation(conversation => conversation.inspectDelivery(input));
      if (!held || inspected?.status !== "unknown") return inspected;
      const { recorded: _recorded, ...receipt } = held;
      return receipt;
    }

    /**
     * Cancel of one message never opens the native conversation or waits for its lock.
     */
    async function cancelDelivery(input) {
      return withTerminals(options => temporary
        ? terminals.cancelTemporaryConversationMessage(target.sessionId, {
          conversationId: target.conversationId,
          messageId: input.messageId
        }, options)
        : terminals.cancelAgentMessage(target.sessionId, { messageId: input.messageId }, options));
    }

    async function readGoal() {
      return temporary
        ? withConversation(conversation => conversation.readGoal())
        : execute(ACTION_READ_CANONICAL_AGENT_GOAL);
    }

    async function updateGoal(input) {
      return temporary
        ? withConversation(conversation => conversation.updateGoal(input))
        : execute(ACTION_UPDATE_CANONICAL_AGENT_GOAL, input);
    }

    async function subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("A conversation listener is required.");
      return withConversation(conversation => conversation.subscribe(event => listener({ ...event, conversationId: id })));
    }

    return Object.freeze({
      cancel,
      cancelDelivery,
      inspectDelivery,
      read,
      readGoal,
      select,
      send,
      subscribe,
      updateGoal
    });
  }

  return Object.freeze({
    // Main and temporary conversations open through the terminals' Main conversation runtime: what its storage lacks.
    missingTurnLeaseMethods: terminals.mainConversationMissingTurnLeaseMethods,
    // Main and temporary conversations share one transport; each accepts its own envelope.
    conversationDataSchema: conversationTransportSchema([mainConversationDataSchema, terminals.temporaryConversationDataSchema]),
    conversationSelectionSchema: conversationTransportSchema([mainConversationSelectionSchema,
      terminals.temporaryConversationSelectionSchema]),
    open
  });
}

export { createMainBrowserConversations };
