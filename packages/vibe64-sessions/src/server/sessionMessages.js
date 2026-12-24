import { personTyped } from "@local/vibe64-core/server/actionContext";
import crypto from "node:crypto";
import { createHeldWork } from "@local/vibe64-core/server/heldWork";
import { currentProjectScopeKey, currentRequestIsPracticeProject } from "@local/vibe64-core/server/projectRequestContext";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { isAssistantRoutingOwner } from "@local/vibe64-runtime/shared/assistantRouting";
import { createConversationSizeGate } from "./conversationSize.js";
import { createHeldMessageRecords, HELD_MESSAGE_RESTARTED } from "./heldMessageRecords.js";
import { createHeldMessages } from "./heldMessages.js";
import { createMainChatApprovals } from "./mainChatApprovals.js";
import { sessionResult } from "./sessionResults.js";
import { trustedAssistantUser } from "./trustedAssistantUser.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-project/server/types").PublishProjectChanged} PublishProjectChanged */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("@local/vibe64-source-editor/server/types").SourceEditorService} SourceEditorService */
/** @typedef {import("./types.js").WorkspaceSetupRunner} WorkspaceSetupRunner */
/** @typedef {ReturnType<typeof import("./mainConversationAuthority.js").createMainConversationAuthority>["mainBrowserAuthority"]} MainBrowserAuthority */

function messageText(input) {
  return normalizeText(input.message);
}

/** The refusal of a held message that the server's shutdown stopped before it reached its assistant. */
function shutdownRefusal() {
  return Object.assign(new Error(HELD_MESSAGE_RESTARTED.error), { code: HELD_MESSAGE_RESTARTED.code, delivery: "not-sent" });
}

/**
 * Waits for the session's running workspace preparation, if one runs; a shutdown (`signal`) ends the wait with the
 * message unsent.
 * @param {Promise<unknown> | null} running
 * @param {AbortSignal | null} signal
 */
async function untilPrepared(running, signal) {
  if (!running) return;
  if (signal?.aborted) throw shutdownRefusal();
  const stopped = Promise.withResolvers();
  const stop = () => stopped.reject(shutdownRefusal());
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([running, stopped.promise]);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * What people send a session's assistant: a message, sent now or held for
 * the workspace owner's approval, an interrupted turn, and the integration
 * setup a turn asked for.
 * @param {object} dependencies
 * @param {number} [dependencies.answerMs] the held answer window of a Main chat send and an integration continuation
 *   (`createHeldWork`), by default two seconds
 * @param {import("./types.js").ConversationSizeMeasure} dependencies.conversationSize the host's measure of
 *   a session's AI conversation: past its limits a message is warned of, or waits for Zap context (conversationSize.js)
 * @param {number} [dependencies.conversationSizeCheckMs] how often a message waiting at the limit checks again
 *   (CONVERSATION_FULL_CHECK_MS unless given)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {MainBrowserAuthority} dependencies.mainBrowserAuthority
 * @param {ProjectService} dependencies.project
 * @param {PublishProjectChanged} dependencies.publishProjectChanged
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {WorkspaceSetupRunner} dependencies.setupRunner
 * @param {SourceEditorService} dependencies.sourceEditor
 * @param {TerminalsService} dependencies.terminals
 */
function createSessionMessages({
  answerMs,
  conversationSize,
  conversationSizeCheckMs,
  logger,
  mainBrowserAuthority,
  project,
  publishProjectChanged,
  publishSessionChanged,
  setupRunner,
  sourceEditor,
  terminals
}) {
  const mainChatApprovals = createMainChatApprovals({
    project,
    terminals,
    publishSessionChanged,
    publishProjectChanged,
    deliver: sendAgentMessage
  });
  const heldMessages = createHeldMessages({ answerMs, logger, records: createHeldMessageRecords(project) });
  const conversationSizeGate = createConversationSizeGate({
    measure: conversationSize,
    publishSessionChanged,
    checkMs: conversationSizeCheckMs
  });
  const heldContinuations = createHeldWork({ answerMs, component: "vibe64.integration_continuation_resume", logger });

  /**
   * Delivers a message to the session's assistant once the project is open and its workspace prepared.
   * `options.stage` hears what the message waits for next, `options.signal` (the server's shutdown) refuses it,
   * unsent, while it still waits for the preparation.
   * @param {string} sessionId
   * @param {object} input
   * @param {{
   *   browserAuthority?: object,
   *   orchestrator?: { client: string, forPerson: string } | null,
   *   personContext?: object | null,
   *   stage?: (name: string) => void,
   *   signal?: AbortSignal | null
   * }} [options] `orchestrator`: an outside agent sent it for the person, through Colleague's MCP door; `personContext`:
   *   the person's own typed message's action context (personTyped), with which their answer does the acts only the
   *   person does (personActs.js)
   */
  async function sendAgentMessage(sessionId, input, options = {}) {
    const stage = options.stage || doNothing;
    const request = messageText(input);
    if (!request) {
      return {
        code: "vibe64_agent_message_input_required",
        error: "Assistant messages require text.",
        ok: false
      };
    }
    // A team member's main-chat message waits for the owner's approval,
    // except in their own lesson, which runs on the team setup.
    const vibe64User = trustedAssistantUser(input);
    if (vibe64User && !isAssistantRoutingOwner(vibe64User) && !currentRequestIsPracticeProject()) {
      return {
        ...await mainChatApprovals.enqueue(sessionId, {
          message: request,
          messageId: normalizeText(input.messageId),
          attachmentIds: input.attachmentIds || []
        }, { vibe64User }),
        sessionId
      };
    }
    const startedAt = Date.now();
    const messageId = normalizeText(input.messageId) || crypto.randomUUID();
    // A message sent while idle cleanup closes the project, or after it closed
    // it, waits for that Close and opens the project again before delivery. A
    // project that cannot open leaves the message visibly unsent.
    stage("project-open");
    try {
      await terminals.openProjectRuntime({ reason: "chat-message" });
    } catch (error) {
      return {
        code: error?.code || "vibe64_project_open_failed",
        error: `The project could not open, so the message was not sent. ${error?.message || ""}`.trim(),
        messageId,
        ok: false,
        sessionId
      };
    }
    const preparing = setupRunner.wait(sessionId);
    if (preparing) stage("workspace-preparation");
    await untilPrepared(preparing, options.signal || null);
    const runtime = await project.createRuntimeWithoutSource();
    // A conversation at its size limit holds the message until Zap context starts a fresh one.
    await conversationSizeGate.admit(sessionId, runtime, { stage, signal: options.signal || null, refusal: shutdownRefusal });
    stage("assistant");
    vibe64SessionDebugLog("server.sessions.sendAgentMessage.dispatching", {
      durationMs: Date.now() - startedAt,
      messageId,
      sessionId
    });
    const { messageSource, ...message } = input;
    try {
      const result = await terminals.sendAgentMessage(sessionId, {
        ...message,
        ...(messageSource === "lesson" ? { turnMetadata: { source: "lesson" } } : {}),
        ...(options.orchestrator ? { turnMetadata: { source: "orchestrator", orchestrator: options.orchestrator } } : {}),
        messageId,
        message: request
      }, {
        ...(options.browserAuthority ? { browserAuthority: options.browserAuthority } : {}),
        ...(options.personContext ? { personContext: options.personContext } : {}),
        runtime,
        vibe64User
      });
      const accepted = result?.ok !== false;
      await publishSessionChanged(sessionId, {
        originId: normalizeText(input.originId),
        reason: accepted
          ? "session-agent-message-accepted"
          : "session-agent-message-failed",
        session: await runtime.getSessionChange(sessionId)
      });
      return {
        ...result,
        messageId,
        ok: accepted,
        sessionId
      };
    } catch (error) {
      vibe64SessionDebugLog("server.sessions.sendAgentMessage.error", {
        error: vibe64SessionDebugError(error),
        sessionId
      });
      throw error;
    }
  }

  function readMainChatApprovals(sessionId, input) {
    return mainChatApprovals.read(sessionId, { vibe64User: trustedAssistantUser(input) });
  }

  function editMainChatApproval(sessionId, approvalId, input) {
    return mainChatApprovals.edit(sessionId, approvalId, input, { vibe64User: trustedAssistantUser(input) });
  }

  function withdrawMainChatApproval(sessionId, approvalId, input) {
    return mainChatApprovals.withdraw(sessionId, approvalId, input, { vibe64User: trustedAssistantUser(input) });
  }

  function declineMainChatApproval(sessionId, approvalId, input) {
    return mainChatApprovals.decline(sessionId, approvalId, input, { vibe64User: trustedAssistantUser(input) });
  }

  /**
   * The approved message's delivery is held like the owner's own send: an approval while the workspace is prepared
   * answers that the message is sending, and records its outcome once its delivery ends.
   */
  function approveMainChatApproval(sessionId, approvalId, input, options) {
    return mainChatApprovals.approve(sessionId, approvalId, input, {
      vibe64User: trustedAssistantUser(input),
      browserAuthority: options.browserAuthority || null,
      hold: (messageId, run) => heldMessages.send(normalizeText(sessionId), messageId, run)
    });
  }

  async function interruptAgentTurn(sessionId, input) {
    return sessionResult(async () => {
      const result = await terminals.interruptAgentTurn(sessionId, input, {
        runtime: await project.createRuntimeWithoutSource()
      });
      if (result?.ok !== false) {
        await publishSessionChanged(sessionId, {
          originId: normalizeText(input.originId),
          reason: "session-agent-turn-interrupted"
        });
      }
      return result;
    }, "Vibe64 could not interrupt the assistant.");
  }

  /**
   * Stop of one background item of Main's turn (`POST .../agent-turn/background-items/stop`); the turn goes on.
   * @param {string} sessionId
   * @param {{ itemId: string, originId?: string }} input
   */
  async function stopAgentBackgroundItem(sessionId, input) {
    return sessionResult(async () => terminals.stopAgentBackgroundItem(sessionId, { itemId: input.itemId }, {
      runtime: await project.createRuntimeWithoutSource()
    }), "Vibe64 could not stop this background item.");
  }

  /**
   * Zap context: the next message starts a fresh AI conversation, and the session keeps its chat and source.
   * vibe64-terminals checks the session is idle and the person's AI access, and announces the replacement.
   * @param {string} sessionId
   * @param {{ operationId: string, vibe64User?: object | null }} input
   */
  async function zapSessionConversation(sessionId, input) {
    return sessionResult(async () => terminals.zapAgentConversation(sessionId, { operationId: input.operationId }, {
      runtime: await project.createRuntimeWithoutSource(),
      vibe64User: trustedAssistantUser(input)
    }), "Vibe64 could not start a fresh AI conversation.");
  }

  /**
   * Continue in chat after an integration setup (`POST .../integration-setup/resume`) waits for the session's
   * workspace setup and then sends the continuation, which can outlast the hosted edge's minute: it answers with its
   * outcome within two seconds, or `{ ok: true, resuming: true, sessionId, turnId, waitingFor }` while it goes on. A
   * repeat for the same request joins it, or runs it again once it has ended, which only reads a continuation
   * already sent (its message id is the saved request's).
   * @param {string} sessionId
   * @param {{ turnId: string, requestId: string }} input
   */
  async function resumeIntegrationContinuation(sessionId, input) {
    const key = [currentProjectScopeKey(), normalizeText(sessionId), normalizeText(input.turnId), normalizeText(input.requestId)]
      .join("\0");
    const answer = await heldContinuations.run(key, ({ stage }) => continueAfterIntegrationSetup(sessionId, input, stage));
    if (answer.settled) return answer.result;
    return { ok: true, resuming: true, sessionId, turnId: input.turnId, waitingFor: answer.waitingFor };
  }

  async function continueAfterIntegrationSetup(sessionId, input, stage) {
    return sessionResult(async () => {
      stage("workspace-setup");
      await setupRunner.wait(sessionId);
      stage("continuing");
      const runtime = await project.createRuntimeWithoutSource();
      const result = await terminals.resumeIntegrationContinuation(sessionId, {
        turnId: input.turnId,
        requestId: input.requestId
      }, {
        runtime,
        vibe64User: trustedAssistantUser(input),
        readIntegrationConfiguration: () => sourceEditor.readIntegrations({ sessionId })
      });
      await publishSessionChanged(sessionId, {
        reason: "integration-setup-completed",
        session: null
      });
      return { ...result, sessionId, turnId: input.turnId };
    });
  }

  async function skipIntegrationSetupRequest(sessionId, input) {
    return sessionResult(async () => {
      const runtime = await project.createRuntimeWithoutSource();
      const integrationSetup = await runtime.store.skipIntegrationSetupRequest(sessionId, {
        turnId: input.turnId,
        requestId: input.requestId
      });
      await publishSessionChanged(sessionId, {
        reason: "integration-setup-skipped",
        session: null
      });
      return { ok: true, sessionId, turnId: input.turnId, integrationSetup };
    });
  }

  /**
   * A person's Main chat send. The message is the input without the session
   * it is sent to; it carries the person's browser conversation authority.
   * @param {{ sessionId: string }} input
   * @param {object} context
   */
  function sendMainChatMessage({ sessionId, ...message }, context) {
    const browserAuthority = mainBrowserAuthority(sessionId, context);
    // Only server code sets the context's orchestrator (Colleague's MCP door); transport input cannot.
    const orchestrator = context?.orchestrator ? {
      client: normalizeText(context.orchestrator.client).slice(0, 100),
      forPerson: normalizeText(context.orchestrator.forPerson).slice(0, 100)
    } : null;
    // The person's own typed message, never Colleague's or an automation's: its answer may do an act only they do.
    const personContext = personTyped(context) ? context : null;
    const messageId = normalizeText(message.messageId);
    if (!messageId) return sendAgentMessage(sessionId, message, { browserAuthority, orchestrator, personContext });
    // Answers at once with the message held when its delivery waits (for the workspace preparation, the project or
    // the assistant's start), and the delivery goes on.
    return heldMessages.send(normalizeText(sessionId), messageId, ({ stage, signal }) =>
      sendAgentMessage(sessionId, message, { browserAuthority, orchestrator, personContext, stage, signal }));
  }

  /**
   * A held message's delivery check, or null when none of its sends is held here.
   * @param {string} sessionId
   * @param {string} messageId
   */
  function inspectHeldMessage(sessionId, messageId) {
    return heldMessages.inspectRecorded(normalizeText(sessionId), normalizeText(messageId));
  }

  /**
   * At shutdown: held messages still waiting are refused, unsent, and this resolves once every one, and every held
   * integration continuation, has ended.
   */
  async function closeHeldMessages() {
    await Promise.all([heldMessages.close(), heldContinuations.close()]);
  }

  /**
   * An approved message is the owner's own Main chat send.
   * @param {{ sessionId: string, approvalId: string }} input
   * @param {object} context
   */
  function approveMainChatMessage(input, context) {
    return approveMainChatApproval(
      input.sessionId,
      input.approvalId,
      input,
      { browserAuthority: mainBrowserAuthority(input.sessionId, context) }
    );
  }

  return Object.freeze({
    approveMainChatApproval,
    approveMainChatMessage,
    closeHeldMessages,
    declineMainChatApproval,
    editMainChatApproval,
    inspectHeldMessage,
    interruptAgentTurn,
    stopAgentBackgroundItem,
    readMainChatApprovals,
    resumeIntegrationContinuation,
    sendAgentMessage,
    sendMainChatMessage,
    skipIntegrationSetupRequest,
    withdrawMainChatApproval,
    zapSessionConversation
  });
}

export { createSessionMessages };
