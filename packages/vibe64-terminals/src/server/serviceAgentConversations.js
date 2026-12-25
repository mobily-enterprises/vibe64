import { AppError } from "@jskit-ai/kernel/server/runtime";
import { nativeConversationBindings } from "./nativeConversationRetirement.js";
import { PLAN_STATE_CHANGED, manageWorkPlan, queueHead, readWorkPlanPage } from "./assistantWorkPlan.js";
import { createServiceWorkPlanQueue } from "./serviceWorkPlanQueue.js";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { personName } from "./assistantRoutingPlanQueue.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { sessionReadCoverage } from "./readCoverage/sessionReadCoverage.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { passFinishedNote } from "./assistantRoutingPlanFinish.js";
import { planChangesSinceMark } from "./planSourceChanges.js";
import {
  assistantRoutingGoalFromMetadata,
  assistantRoutingRequestFromMetadata,
  assistantRoutingRequestIsUnresolved
} from "@local/vibe64-runtime/shared/assistantRouting";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import {
  replaceNativeConversation,
  requireCompletedConversationRewind,
  requireCompletedNativeConversationReplacement
} from "./assistantChangeover.js";
import { throwIfAgentWriteBusy } from "@local/vibe64-runtime/server/agentWriteLock";
import { isZapHandover, zapHandover, zapHandoverTime, zapNotice } from "../shared/conversationZap.js";
import path from "node:path";
import { vibe64Result } from "./terminalShared.js";
import { assertProjectEffectAdmission } from "@local/vibe64-core/server/projectRequestContext";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { defineSessionRenewalHandoverText, sessionRenewalManualHandoverTemplate } from "./sessionRenewalHandover.js";
import { runSessionRenewalOperation } from "./serviceSessionAccess.js";
import { sessionHasActiveAgentRun } from "./serviceSessionRecords.js";
import { sessionHasActiveAiTask } from "./temporaryConversationRules.js";

// An upload holds its request while it waits for the session's write lock, which setup preparing the workspace, Save
// or Update hold for minutes; the hosted edge ends a request after about a minute. Thirty seconds leaves the upload
// time to store its file and answer with the holder's worded, retryable refusal, which the composer sends again.
const ATTACHMENT_UPLOAD_LOCK_WAIT_MS = 30_000;

/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").WorkspaceSetupRunner} WorkspaceSetupRunner */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").PublishAgentSessionChanged} PublishAgentSessionChanged */
/** @typedef {import("./types.js").ConversationRuntime} ConversationRuntime */
/** @typedef {import("./types.js").SessionAttachments} SessionAttachments */

// A routed request that holds its chat; one the next message would replace does not.
function unresolvedRouting(request, metadata) {
  return assistantRoutingRequestIsUnresolved(request, vibe64AssistantSelectionFromMetadata(metadata, { required: false }));
}

function ephemeralInput(input = {}) {
  return { ...input, ephemeral: input.persistent !== true };
}

function failReplacement(message) {
  throw new AppError(409, message, { code: "vibe64_conversation_replacement_unavailable" });
}

function savedReplacement(session) {
  return JSON.parse(session.metadata.assistant_changeover || "null")?.replacement || null;
}

// What a replacement's checks were made against: its saved replacement and the current native conversation. The
// switch goes on only while both are as they were checked.
function replacementBasis(session) {
  const saved = savedReplacement(session);
  return JSON.stringify([saved?.operationId || "", saved?.status || "", session.metadata.agent_identity_conversation_id || ""]);
}

async function requireNoPendingRouting(sessionId, context) {
  const conversations = await context.runtime.store.listSessionConversations(sessionId);
  for (const metadata of [context.session.metadata, ...conversations.map((record) => record.routingMetadata || {})]) {
    const routing = assistantRoutingRequestFromMetadata(metadata);
    if (unresolvedRouting(routing, metadata) || routing?.helper) failReplacement("Finish pending routing and helper cleanup first.");
  }
}

function requireEndedRoutedGoal(session) {
  const pinnedGoal = assistantRoutingGoalFromMetadata(session.metadata);
  if (pinnedGoal && !["complete", "completed", "cancelled"].includes(pinnedGoal.status)) failReplacement("Finish the routed goal first.");
}

// The ids of a session's current (not retired) native conversations, which a history retirement never deletes.
function currentIds(session) {
  return new Set(nativeConversationBindings(session).filter((entry) => !entry.retired).map((entry) => entry.conversationId));
}

function refuseCurrent(inventory, ids) {
  if (inventory.conversations.some((entry) => ids.has(entry.conversationId))) {
    throw new Error("Native deletion would include a current Vibe64 conversation.");
  }
}

/**
 * A session's stored and side conversations: native conversation storage and history retirement,
 * conversation replacement, ephemeral and detached chats, renewal handovers, attachments, the work
 * plan, and the renewal idle check.
 * @param {object} dependencies
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceAssistantContext} dependencies.assistantContext
 * @param {ConversationRuntime} dependencies.mainConversations
 * @param {ProjectService} dependencies.project
 * @param {PublishAgentSessionChanged} dependencies.publishAgentSessionChanged
 * @param {SessionAgentManager} dependencies.sessionAgent
 * @param {SessionAttachments} dependencies.sessionAttachments
 * @param {WorkspaceSetupRunner} dependencies.workspaceSetup
 * @param {(context: object) => Promise<void>} dependencies.planEnded Ends the request waiting at one of the
 *   archived plan's steps, under the lock the archive holds (assistantRoutingPlanPasses.js).
 * @param {(context: object, archivedPlan: object) => Promise<{ commit: string | null, error?: string } | null>}
 *   dependencies.finishPlanPass Declares finished the pass a completed plan the person archives ran, if it ran one
 *   (serviceSessionWork.js's finishArchivedPlan).
 * @param {(context: object) => Promise<object>} dependencies.retryMasterPassRecord records again in its passes what
 *   the session's ended Master pass did, after Genesis failed (assistantRoutingPlanFinish.js).
 * @param {(sessionId: string, context: object, result: object) => Promise<object>} dependencies.settleGoal Brings the
 *   session's routed goal pin to what a read of its native goal says (serviceGoals.js's applyAgentGoalReadResult).
 * @param {Parameters<typeof createServiceWorkPlanQueue>[0]["planQueue"]} dependencies.planQueue Main chat's plan queue
 *   at work (serviceWorkPlanQueue.js)
 * @param {import("./assistantRoutingPlanQueue.js").NoteSender} [dependencies.noteQueuedPlanSender] the note to the
 *   session a plan the person archives by hand was queued from (projectPlanQueue.js)
 */
function createServiceAgentConversations({
  transcriptHomes = { claudeConfigRoot: () => "", codexHome: "" },
  sessionAccess,
  assistantContext,
  mainConversations,
  project,
  publishAgentSessionChanged,
  sessionAgent,
  sessionAttachments,
  workspaceSetup,
  planEnded,
  retryMasterPassRecord,
  finishPlanPass,
  settleGoal,
  planQueue,
  noteQueuedPlanSender = doNothing
}) {
  const workPlanQueue = createServiceWorkPlanQueue({ assistantContext, publishAgentSessionChanged, planQueue });
  function changeSessionWorkPlan(sessionId, operation, input) {
    const restoring = operation === "restore";
    return vibe64Result(() => sessionAccess.runMainAgentWrite(sessionId, {}, async (context) => {
      const request = assistantRoutingRequestFromMetadata(context.session.metadata);
      if (sessionHasActiveAgentRun(context.session) || unresolvedRouting(request, context.session.metadata) ||
          requestInFlight(request) && request.workflow) {
        return {
          ok: false,
          error: restoring
            ? "Wait for the assistant and its review to finish before making a plan current."
            : "Wait for the assistant and its review to finish before archiving the plan."
        };
      }
      const { archivedPlan, ...result } = await manageWorkPlan(context, restoring
        ? { operation: "reopen", archiveId: input.archiveId }
        : {
            operation: "archive",
            expectedRevision: input.expectedRevision,
            expectedProgressRevision: input.expectedProgressRevision
          }, "user");
      // A completed plan the person closes is finished: the pass it ran, if any, is recorded in a commit of its own.
      if (!restoring) {
        result.notice += passFinishedNote(await finishPlanPass({ ...context, vibe64User: input.vibe64User || null }, archivedPlan));
        // Archiving by hand neither starts nor pauses the plan queue: the person starts its next plan deliberately. A
        // queue that can't be read names no next plan, and the archive stands.
        const { head: next } = await queueHead(context).catch(() => ({ head: null }));
        if (next) result.notice += ` Next queued: ${workPlanTitleInText(next.title)}. Resume queue starts it.`;
        // A plan another session queued tells that session who archived it.
        if (archivedPlan?.queuedOrigin) {
          const person = input.vibe64User || null;
          await noteQueuedPlanSender({ ...context, vibe64User: person }, archivedPlan.queuedOrigin, "archived", { by: personName(person) });
        }
      }
      if (restoring) {
        result.notice = "The archived plan is now current and active. Ask in chat to continue its work.";
        // A plan becoming current marks where its changes start, unless a base is recorded.
        await rememberAfterPlanBase(context.runtime.store, context.session, { onlyWhenUnset: true });
      }
      // A request waiting at one of the archived plan's steps, stopped or not, ends with it (its save announces it).
      if (!restoring) await planEnded(context);
      await publishAgentSessionChanged(sessionId, { reason: "work-plan-changed", payload: { planNotice: result.notice } });
      // The plan's state went with the plan it archived or replaced: the session list reads it again.
      await publishAgentSessionChanged(sessionId, { reason: PLAN_STATE_CHANGED });
      return { ok: true, sessionId, ...result };
    }, { operation: operation + "-work-plan" }));
  }

  async function listAgentConversationStorage(sessionId, options = {}) {
    const runtime = options.runtime || await project.createRuntimeWithoutSource();
    // A summary names an archived session's status without extracting it.
    const summary = await runtime.store.readSessionSummary(sessionId);
    if (summary.status === VIBE64_SESSION_STATUS.ARCHIVED) {
      return runtime.store.withArchivedSession(sessionId, (archived) => nativeConversationBindings(archived));
    }
    return sessionAccess.runMainAgentWrite(sessionId, { ...options, runtime }, ({ session }) =>
      nativeConversationBindings(session, { retiredOnly: true }), { operation: "inspect-native-storage" });
  }

  async function scanAgentConversationStorage(sessionId, options = {}) {
    const runtime = options.runtime || await project.createRuntimeWithoutSource();
    const session = options.session || await runtime.store.readSession(sessionId);
    const bindings = nativeConversationBindings(session);
    const scopes = new Map();
    for (const binding of bindings) {
      if (!path.isAbsolute(binding.workdir || "")) throw new Error("Native storage ownership has no saved absolute directory.");
      const scope = { engineId: binding.engineId, modelProviderId: binding.modelProviderId || "", workdir: binding.workdir };
      scopes.set(JSON.stringify(scope), scope);
    }
    const conversations = [];
    for (const scope of scopes.values()) {
      const rows = await sessionAgent.listNativeConversationStorage(sessionId, scope, { ...options, runtime, session });
      for (const row of rows) {
        const tracked = bindings.some((binding) => binding.engineId === row.engineId &&
          binding.conversationId === row.conversationId);
        conversations.push({ ...row, tracked, discoveredIn: scope });
      }
    }
    return { scopes: [...scopes.values()], conversations };
  }

  async function retireAgentConversationHistory(sessionId, input = {}, options = {}) {
    // readable-check: allow method-probe - input validation: retirement requires the caller's preservation callback
    if (typeof options.beforeDelete !== "function") throw new TypeError("Native retirement requires a host preservation callback.");
    const runtime = options.runtime || await project.createRuntimeWithoutSource();
    const retire = async (session, archived, publishArtifacts, recheck = doNothing) => {
      if (!archived && (session.status !== VIBE64_SESSION_STATUS.ACTIVE || sessionIsClosing(session) ||
          sessionHasActiveAgentRun(session) || workspaceSetup.isRunning(sessionId))) {
        throw new Error("Native history retirement requires an idle open session or a finalized archive.");
      }
      const bindings = nativeConversationBindings(session, { retiredOnly: !archived });
      let binding = bindings.find((candidate) =>
        candidate.engineId === input.engineId && candidate.conversationId === input.conversationId);
      // Native /new and forks may have no Vibe64 binding. Only a finalized
      // archive can nominate an additional native id in an exact saved scope.
      // The provider re-reads its real directory; the host must still prove
      // exclusivity against every live project/session and preserve its text.
      if (!binding && archived && input.discoveredIn) {
        const scope = bindings.find((entry) => entry.engineId === input.engineId &&
          entry.engineId === input.discoveredIn.engineId && entry.workdir === input.discoveredIn.workdir &&
          (entry.modelProviderId || "") === input.discoveredIn.modelProviderId);
        if (scope) binding = { ...scope, conversationId: input.conversationId, discovered: true };
      }
      if (!binding) throw new Error("The requested native conversation is not an archived binding or accepted predecessor.");
      const current = archived ? new Set() : currentIds(session);
      return sessionAgent.retireConversationHistory(sessionId, binding, {
        ...options,
        runtime,
        session,
        beforeDelete: async (inventory) => {
          refuseCurrent(inventory, current);
          const proof = await options.beforeDelete({ ...inventory, session, archived, ...(publishArtifacts ? { publishArtifacts } : {}) });
          await recheck(binding, inventory);
          return proof;
        }
      });
    };
    // A host already working in the finalized archive passes it in, so the
    // archive is extracted once for all of that host's work.
    if (options.archivedSession) {
      const { session, publishArtifacts } = options.archivedSession;
      if (session?.sessionId !== sessionId || session.status !== VIBE64_SESSION_STATUS.ARCHIVED ||
          typeof publishArtifacts !== "function") {
        throw new TypeError("Native retirement in an open archive requires that archived session and its publication.");
      }
      return retire(session, true, publishArtifacts);
    }
    // A summary names an archived session's status without extracting it.
    const summary = await runtime.store.readSessionSummary(sessionId);
    if (summary.status === VIBE64_SESSION_STATUS.ARCHIVED) {
      return runtime.store.withArchivedSession(sessionId, (archived, { publishArtifacts }) => retire(archived, true, publishArtifacts), {
        beforeWork: options.beforeArchiveWork
      });
    }
    // An open session's left-behind conversation: the provider's export, the host's backup and the deletion take
    // minutes on a large history, so they run outside the agent-write lock, which messages wait on. The left-behind
    // binding is never current and the host excludes its native writers; a changed history still refuses the deletion.
    // The lock is taken only to re-check, just before deletion, that the binding is still left behind and not current,
    // and to record its retirement. A failure or abort before deletion keeps the history for a later pass.
    const inLock = async (operation) => throwIfAgentWriteBusy(await sessionAccess.runMainAgentWrite(
      sessionId,
      { ...options, runtime },
      ({ session }) => operation(session),
      { operation: "retire-native-history" }
    ));
    const session = await runtime.getSessionWithoutSource(sessionId);
    requireCompletedNativeConversationReplacement(session);
    const result = await retire(session, false, undefined, (binding, inventory) => inLock((latest) => {
      options.signal?.throwIfAborted();
      if (latest.status !== VIBE64_SESSION_STATUS.ACTIVE || sessionIsClosing(latest) ||
          !nativeConversationBindings(latest, { retiredOnly: true }).some((entry) =>
            entry.engineId === binding.engineId && entry.conversationId === binding.conversationId)) {
        throw new Error("The native conversation is no longer left behind by an open session; its history is kept.");
      }
      refuseCurrent(inventory, currentIds(latest));
    }));
    if (result?.ok === true) {
      await inLock(async () => {
        const state = JSON.parse(await runtime.store.readMetadataValue(sessionId, "assistant_changeover"));
        // A predecessor retired before the next message reached its successor is not listed there yet.
        state.retiredConversations = (state.retiredConversations || []).filter((entry) =>
          entry.conversationId !== input.conversationId || entry.assistantSelection.engineId !== input.engineId);
        await runtime.store.writeMetadataValue(sessionId, "assistant_changeover", JSON.stringify(state));
      });
    }
    return result;
  }

  function requireOpenSessionAtRest(sessionId, session) {
    if (session.status !== VIBE64_SESSION_STATUS.ACTIVE || sessionIsClosing(session) || workspaceSetup.isRunning(sessionId)) {
      failReplacement("Native context can be replaced only in an idle, open session.");
    }
  }

  // The checks that ask the AI (access, its goal, its native work, its temporary chats), made before the assistant
  // lock: a goal read can take as long as its AI answers, and a message sent meanwhile goes through.
  async function requireReplaceableConversation(sessionId, context) {
    requireOpenSessionAtRest(sessionId, context.session);
    if (sessionHasActiveAgentRun(context.session)) failReplacement("Native context can be replaced only in an idle, open session.");
    await sessionAgent.requireAssistantAccess(sessionId, context);
    await requireNoPendingRouting(sessionId, context);
    // A replacement left preparing finishes as it was checked when it began.
    if (savedReplacement(context.session)?.status === "preparing") return;
    requireCompletedConversationRewind(context.session);
    const goal = await sessionAgent.readGoal(sessionId, context);
    if (!["available", "unsupported"].includes(goal?.status)) {
      failReplacement(`The goal couldn't be read: ${goal?.error || "its AI didn't say why. Try again."}`);
    }
    if (goal.goal && !["complete", "completed", "cancelled"].includes(goal.goal.status)) {
      failReplacement("Finish the native goal before replacing its conversation.");
    }
    // The pin follows the native goal first, so one that ended or was replaced does not refuse (support case #89).
    await settleGoal(sessionId, context, goal);
    const settled = await assistantContext.assistantSessionOptions(sessionId, { ...context, session: undefined });
    requireEndedRoutedGoal(settled.session);
    const native = await sessionAgent.sessionState(sessionId, context);
    if (native?.ok === false || native?.turn?.active || native?.terminal?.status === "running") {
      failReplacement("Stop native work and close its terminal before replacing context.");
    }
    const temporary = await sessionAgent.hasActiveTemporaryConversation(sessionId, {}, context);
    if (temporary?.ok === false || temporary?.active || await sessionHasActiveAiTask(context.runtime.store, sessionId)) {
      failReplacement("Finish temporary assistant work before replacing native context.");
    }
  }

  // Under the assistant lock, on the session as it is now: the conditions a message or a goal sent while the AI was
  // asked could have changed, none of which asks the AI.
  async function requireStillReplaceable(sessionId, context, basis) {
    const { session } = context;
    requireOpenSessionAtRest(sessionId, session);
    if (sessionHasActiveAgentRun(session)) failReplacement("Stop native work and close its terminal before replacing context.");
    if (replacementBasis(session) !== basis) {
      failReplacement("The conversation changed while its replacement was being checked. Try again.");
    }
    await requireNoPendingRouting(sessionId, context);
    if (savedReplacement(session)?.status === "preparing") return;
    requireCompletedConversationRewind(session);
    requireEndedRoutedGoal(session);
  }

  /**
   * Replaces the native conversation in two steps: the checks that ask the AI run before the assistant lock, which
   * the replacement then takes only for the switch (preparing, closing the AI's session, ready), after checking again
   * what could have changed meanwhile. `decide` reads a session and returns the replacement's input, or the answer
   * when there is nothing to replace; it decides before the checks, and again under the lock.
   * @param {string} sessionId
   * @param {object} options
   * @param {(session: object) => { input?: object, result?: object, notice?: object }} decide
   * @returns {Promise<{ result: object, runtime: object, replaced?: boolean, notice?: object }>}
   */
  async function replaceConversation(sessionId, options, decide) {
    const unlocked = await assistantContext.assistantSessionOptions(sessionId, { ...options, session: undefined });
    const { runtime } = unlocked;
    const planned = decide(unlocked.session);
    if (!planned.input) return { ...planned, runtime };
    await requireReplaceableConversation(sessionId, unlocked);
    const basis = replacementBasis(unlocked.session);
    let outcome = null;
    const refused = await sessionAccess.runMainAgentWrite(sessionId, options, async (context) => {
      const current = decide(context.session);
      if (!current.input) {
        outcome = current;
        return;
      }
      await requireStillReplaceable(sessionId, context, basis);
      const conversation = await mainConversations.open({ id: sessionId, context: { ...context, sessionId }, representation: "native" });
      const result = await replaceNativeConversation(sessionId, current.input, context, sessionAgent, conversation);
      outcome = { result, replaced: true };
    }, { operation: "replace-agent-conversation" });
    // A busy lock answers with its holder's refusal.
    if (!outcome) return { result: refused, runtime };
    if (outcome.replaced) await publishAgentSessionChanged(sessionId, { reason: "native-conversation-replaced" });
    return { ...outcome, runtime };
  }

  async function replaceAgentConversation(sessionId, input = {}, options = {}) {
    return (await replaceConversation(sessionId, options, () => ({ input }))).result;
  }

  /**
   * Zap context: the next message starts a fresh native conversation whose handover is one line, and the chat stays.
   * A retry with the same operation id finishes or returns that zap; a session with no native conversation has
   * nothing to zap.
   * @param {string} sessionId
   * @param {{ operationId: string }} input
   */
  async function zapAgentConversation(sessionId, input = {}, options = {}) {
    const operationId = input.operationId;
    if (typeof operationId !== "string" || !operationId || operationId.length > 200) {
      throw new AppError(400, "Zap requires an operation id of at most 200 characters.", { code: "vibe64_conversation_zap_invalid" });
    }
    // The chat's notice at the zap, written once per zap (its message id) and shown to its open chats, highlighted.
    async function writeZapNotice({ store }, replacement) {
      const turn = await store.writeConversationSystemMessage(sessionId, {
        messageId: `conversation-zap-${replacement.operationId}`,
        text: zapNotice(replacement.handover),
        // Its time as a field, so the chat highlights it on the viewer's own clock (vibe64ConversationPresentation.js).
        data: { vibe64ContextZap: { at: zapHandoverTime(replacement.handover) } }
      });
      if (turn) {
        await publishAgentSessionChanged(sessionId, {
          reason: "native-conversation-zapped",
          payload: { conversationLogPatch: { type: "upsert-turn", turn } }
        });
      }
    }
    const outcome = await replaceConversation(sessionId, options, (session) => {
      const saved = savedReplacement(session);
      const retry = saved?.operationId === operationId;
      // A retry after a zap whose notice wasn't written writes it now.
      if (retry && saved.status !== "preparing") return { result: { ok: true, zapped: true, replacement: saved }, notice: saved };
      // A zap whose next message hasn't gone yet already reset the context: zapping again changes nothing.
      if (saved?.status === "ready" && isZapHandover(saved.handover)) return { result: { ok: true, zapped: true, replacement: saved } };
      // A preparing retry passes its saved predecessor and handover, so it matches the operation exactly.
      const conversationId = retry ? saved.previous.conversationId : session.metadata.agent_identity_conversation_id || "";
      if (!conversationId) return { result: { ok: true, zapped: false } };
      return { input: { operationId, expectedConversationId: conversationId, handover: retry ? saved.handover : zapHandover() } };
    });
    if (outcome.replaced) {
      await writeZapNotice(outcome.runtime, outcome.result.replacement);
      return { ...outcome.result, zapped: true };
    }
    if (outcome.notice) await writeZapNotice(outcome.runtime, outcome.notice);
    return outcome.result;
  }

  function createEphemeralAgentConversation(scope = {}, input = {}, options = {}) {
    return sessionAgent.createEphemeralConversation(scope, ephemeralInput(input), options);
  }

  function resolveEphemeralAgentExecutionProfile(scope = {}, input = {}, options = {}) {
    return sessionAgent.resolveEphemeralExecutionProfile(scope, input, options);
  }

  function runEphemeralAgentChatTurn(scope = {}, input = {}, options = {}) {
    return sessionAgent.runEphemeralChatTurn(scope, input, options);
  }

  function deleteEphemeralAgentConversation(scope = {}, input = {}, options = {}) {
    return sessionAgent.deleteEphemeralConversation(scope, ephemeralInput(input), options);
  }

  async function runDetachedAgentChatTurn(sessionId, input = {}, options = {}) {
    assertProjectEffectAdmission();
    if (input.executionProfile) {
      return sessionAgent.runDetachedChatTurn(
        sessionId,
        input,
        await assistantContext.assistantSessionOptions(sessionId, options)
      );
    }
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      sessionAgent.runDetachedChatTurn(sessionId, input, context)
    ), { operation: "run-temporary-chat" });
  }

  async function streamDetachedAgentChatTurn(sessionId, input = {}, options = {}) {
    assertProjectEffectAdmission();
    if (input.executionProfile) {
      return sessionAgent.streamDetachedChatTurn(
        sessionId,
        input,
        await assistantContext.assistantSessionOptions(sessionId, options)
      );
    }
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      sessionAgent.streamDetachedChatTurn(sessionId, input, context)
    ), { operation: "stream-temporary-chat" });
  }

  function deleteDetachedAgentChatThread(sessionId, input = {}, options = {}) {
    return sessionAgent.deleteDetachedChatThread(sessionId, input, options);
  }

  function generateSessionRenewalHandover(sessionId, input = {}, options = {}) {
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      runSessionRenewalOperation(
        input,
        options,
        context,
        (trustedInput, trustedContext) => sessionAgent.generateSessionRenewalHandover(
          sessionId,
          trustedInput,
          trustedContext
        ),
        () => context.runtime.getSessionWithoutSource(sessionId)
      )
    ), { operation: "generate-renewal-handover" });
  }

  function createSessionRenewalManualHandoverTemplate(input = {}) {
    return sessionRenewalManualHandoverTemplate(input);
  }

  function seedSessionRenewalHandover(sessionId, input = {}, options = {}) {
    return sessionAccess.runHiddenSessionRenewalAgentWrite(
      sessionId,
      input,
      options,
      (trustedInput, context) => sessionAgent.seedSessionRenewalHandover(
        sessionId,
        trustedInput,
        context
      )
    );
  }

  function validateSessionRenewalHandover(handover = "", options = {}) {
    const {
      source = null
    } = options;
    return defineSessionRenewalHandoverText(handover, {
      requireStructure: true,
      source
    });
  }

  function interruptDetachedAgentChatTurn(sessionId, input = {}, options = {}) {
    return sessionAgent.interruptDetachedChatTurn(sessionId, input, options);
  }

  /**
   * A page of the session's plan. Its summary of an active current plan says how many of the session's files
   * changed since the AI last brought the plan up to date (changedSince), so a plan behind its work never looks current.
   */
  function readSessionWorkPlan(sessionId, input) {
    return vibe64Result(async () => {
      const context = await assistantContext.assistantSessionOptions(sessionId);
      const page = await readWorkPlanPage(context, input);
      if (page.current?.status === "active" && !(Number(input?.offset) > 0)) {
        page.current.changedSince = await planChangesSinceMark(context).catch(() => null);
      }
      return { ok: true, sessionId, ...page };
    });
  }

  /**
   * Read coverage for the editor: which files the session's agents read in full, partly or not at all, as they are at
   * a commit or in the working tree. Read only.
   * @param {string} sessionId
   * @param {{ files: string, at?: string, sinceMarker?: string, sinceTime?: string, sinceTurn?: string }} input
   */
  function readSessionReadCoverage(sessionId, input) {
    return vibe64Result(async () => {
      const windows = [["marker", input.sinceMarker], ["time", input.sinceTime], ["turn", input.sinceTurn]].filter(([, value]) => value);
      if (windows.length > 1) {
        throw new AppError(400, "Give one window: sinceMarker, sinceTime or sinceTurn.", { code: "vibe64_read_coverage_window_invalid" });
      }
      const context = await assistantContext.assistantSessionOptions(sessionId);
      const { sessionRoot } = sessionPaths(context);
      const coverage = sessionReadCoverage({ session: context.session, sessionRoot, homes: transcriptHomes });
      const result = await coverage.read({
        files: String(input.files).split("\n").map((line) => line.trim()).filter(Boolean),
        ...(input.at ? { at: input.at } : {}),
        ...(windows.length ? { since: Object.fromEntries(windows) } : {})
      });
      return { ok: true, sessionId, ...result };
    });
  }

  /** The session store's paths: its own state folder, where its read coverage keeps its index, and the project's. */
  function sessionPaths(context) {
    return context.runtime.store.paths(context.sessionId || context.session.sessionId);
  }

  /** The person's Retry of an ended Master pass's record in its passes, which Genesis failed to make. */
  function retrySessionMasterPassRecord(sessionId) {
    return vibe64Result(async () => {
      const context = await assistantContext.assistantSessionOptions(sessionId);
      const finish = await retryMasterPassRecord(context);
      return { ok: true, sessionId, recorded: finish.recorded, commit: finish.commit, note: finish.note };
    });
  }

  function archiveSessionWorkPlan(sessionId, input) {
    return changeSessionWorkPlan(sessionId, "archive", input);
  }

  function restoreSessionWorkPlan(sessionId, input) {
    return changeSessionWorkPlan(sessionId, "restore", input);
  }

  async function assertSessionRenewalIdle(sessionId, options = {}) {
    const { runtime, session } = await sessionAccess.sessionContext(sessionId, options);
    const records = await runtime.store.listSessionConversations(sessionId);
    const holds = [session.metadata, ...records.map((record) => record.routingMetadata || {})].some((metadata) => {
      const request = assistantRoutingRequestFromMetadata(metadata);
      return unresolvedRouting(request, metadata) || request?.helper;
    });
    if (holds) {
      throw Object.assign(new AppError(409, "Finish or cancel pending chat routing and reviews before renewing this session.", {
        code: "vibe64_assistant_routing_pending",
        messageCode: "vibe64_session_renewal_routing_pending"
      }), { retryable: true });
    }
    const conversation = await sessionAgent.hasActiveTemporaryConversation(
      sessionId,
      {},
      {
        ...options,
        runtime,
        session
      }
    );
    if (conversation?.active === true || records.some(record => record.task?.active === true)) {
      throw Object.assign(new AppError(409, "Wait for the temporary assistant task to finish before renewing this session.", {
        code: "vibe64_session_renewal_temporary_ai_active"
      }), { retryable: true });
    }
    return {
      idle: true,
      ok: true
    };
  }

  function readEphemeralAgentConversation(scope = {}, input = {}, options = {}) {
    return sessionAgent.readEphemeralConversation(scope, ephemeralInput(input), options);
  }

  function startEphemeralAgentConversationTurn(scope = {}, input = {}, options = {}) {
    return sessionAgent.startEphemeralConversationTurn(scope, ephemeralInput(input), options);
  }

  function stopEphemeralAgentConversation(scope = {}, input = {}, options = {}) {
    return sessionAgent.stopEphemeralConversation(scope, ephemeralInput(input), options);
  }

  /**
   * Stores an upload for the session. `options.person` is who uploads it, the upload action's signed-in person, which
   * goes with the upload's input to its storage (codexAttachments.js) for the person's limit; never the request's input.
   */
  function uploadAgentAttachment(sessionId, input = {}, options = {}) {
    const { person = "", ...accessOptions } = options;
    const upload = { ...input, attachmentPerson: String(person ?? "") };
    return sessionAccess.runMainAgentWrite(sessionId, accessOptions, (context) => (
      sessionAgent.uploadAttachment(sessionId, upload, context)
    ), { operation: "upload-agent-attachment", waitMs: ATTACHMENT_UPLOAD_LOCK_WAIT_MS });
  }

  /**
   * Renews unsent uploads still in the composer, so they outlive the upload expiry: { ok, renewed, missing }. Each
   * upload is renewed under its own lock (renewCodexAttachments), never the session's write lock, so a renewal never
   * waits on a turn.
   */
  function renewAgentAttachments(sessionId, input = {}) {
    return sessionAttachments.renewAttachments({ sessionId }, input);
  }

  function readAgentAttachment(sessionId, attachmentId) {
    return sessionAttachments.readAttachment({ sessionId }, attachmentId);
  }

  function deleteAgentAttachment(sessionId, input = {}, options = {}) {
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      sessionAgent.deleteAttachment(sessionId, input, context)
    ), { operation: "delete-agent-attachment" });
  }

  function waitForEphemeralAgentConversationTurn(scope = {}, input = {}, options = {}) {
    return sessionAgent.waitForEphemeralConversationTurn(scope, ephemeralInput(input), options);
  }

  return Object.freeze({
    archiveSessionWorkPlan,
    assertSessionRenewalIdle,
    createEphemeralAgentConversation,
    createSessionRenewalManualHandoverTemplate,
    deleteAgentAttachment,
    deleteDetachedAgentChatThread,
    deleteEphemeralAgentConversation,
    generateSessionRenewalHandover,
    interruptDetachedAgentChatTurn,
    listAgentConversationStorage,
    readAgentAttachment,
    readEphemeralAgentConversation,
    renewAgentAttachments,
    readSessionWorkPlan,
    readSessionWorkPlanQueue: workPlanQueue.readSessionWorkPlanQueue,
    moveSessionQueuedPlan: workPlanQueue.moveSessionQueuedPlan,
    removeSessionQueuedPlan: workPlanQueue.removeSessionQueuedPlan,
    resumeSessionWorkPlanQueue: workPlanQueue.resumeSessionWorkPlanQueue,
    replaceAgentConversation,
    resolveEphemeralAgentExecutionProfile,
    restoreSessionWorkPlan,
    retrySessionMasterPassRecord,
    readSessionReadCoverage,
    retireAgentConversationHistory,
    runDetachedAgentChatTurn,
    runEphemeralAgentChatTurn,
    scanAgentConversationStorage,
    seedSessionRenewalHandover,
    startEphemeralAgentConversationTurn,
    stopEphemeralAgentConversation,
    streamDetachedAgentChatTurn,
    uploadAgentAttachment,
    validateSessionRenewalHandover,
    waitForEphemeralAgentConversationTurn,
    zapAgentConversation
  });
}

export {
  createServiceAgentConversations
};
