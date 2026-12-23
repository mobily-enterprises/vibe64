import { AppError } from "@jskit-ai/kernel/server/runtime";
import { nativeConversationBindings } from "./nativeConversationRetirement.js";
import {
  PLAN_STATE_CHANGED, acceptDeepRunPartAsIs, manageWorkPlan, queueHead, readDeepRunStatus, readWorkPlan, readWorkPlanPage
} from "./assistantWorkPlan.js";
import { acceptanceByAnswer, answerAcceptsParts, answerMayAccept, titleList } from "./deepRunCoverage.js";
import { parseDeepRunPlan } from "./deepRunParts.js";
import { questionAnswered } from "./personActs.js";
import { fromAnotherSession, fromColleague } from "./assistantRoutingRequests.js";
import { createServiceWorkPlanQueue } from "./serviceWorkPlanQueue.js";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { personName } from "./assistantRoutingPlanQueue.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { deepRunSources } from "./deepRunSources.js";
import { sessionReadCoverage } from "./readCoverage/sessionReadCoverage.js";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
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
import { replaceNativeConversation, requireCompletedConversationRewind } from "./assistantChangeover.js";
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
// How often a person's acceptance reads the plan again when the AI changed it meanwhile (acceptPartsFromAnswer).
const ACCEPT_PLAN_TRIES = 3;
// Why a message that is not the person's own (Colleague's, another session's, a lesson's, Vibe64's) accepts no part.
const NOT_THE_PERSON = "only the person's own message, typed in the chat, accepts a part as it is, and this one is not theirs";

/**
 * The person's own answer to the AI's numbered question asking to accept deep run parts as they are, the question the
 * chat's answer fields offer, or their own message naming parts (acceptanceByAnswer), is the acceptance (the owner, 22
 * Dec 2026: no button in the plan view, and a person's act is never blocked by the AI being busy): recorded with their
 * name and their reason (acceptDeepRunPartAsIs), every part at once, before their message goes to the AI. It counts
 * however it arrives, a reply, a steer or the option picked in the composer while the AI works (personActs.js
 * questionAnswered). A message not the person's own (Colleague's, another session's, a lesson's, a plan action or Check
 * delivery) accepts nothing, nor can any assistant tool. What it accepted is the plan's notice, and what it answers
 * (personActs.js tells the AI); a yes that accepted no part, or an acceptance that failed, answers
 * `{ acceptedNoPart: <why> }`, which personActs.js puts to the AI as its own note, and the chat shows it too, where the
 * person reads it (23 Dec 2026, production: such a failure reached only the plan's notice, so the person never knew and
 * the AI kept ticking the part). The message goes on either way.
 * @param {{ assistantContext: object, deepRunHomes: object, publishAgentSessionChanged: Function }} owners
 * @param {string} sessionId
 * @param {{ message?: string, turnMetadata?: { source?: string }, reviewAction?: string, planAction?: string }} input
 * @param {{ vibe64User?: object }} [options]
 * @returns {Promise<(string | { acceptedNoPart: string })[]>} the acceptance's notice, or why it accepted no part
 */
async function acceptPartsFromAnswer({ assistantContext, deepRunHomes, publishAgentSessionChanged }, sessionId, input, options = {}) {
  // Continue and the plan's Resume and Pause send no answer of the person's.
  if (input.reviewAction || input.planAction || !answerMayAccept(input.message)) return [];
  const notThePerson = options.notThePerson === true || fromColleague(input) || fromAnotherSession(input) || Boolean(input.turnMetadata?.source);
  const context = await assistantContext.assistantSessionOptions(sessionId, options);
  const question = notThePerson && answerAcceptsParts("", input.message) ? "" : await questionAnswered(context.runtime.store, sessionId, input.message);
  const publish = (notice) => publishAgentSessionChanged(sessionId, { reason: "work-plan-changed", payload: { planNotice: notice } });
  // Vibe64's own entry in the chat, where the person reads it. One that can't be written leaves the plan's notice and
  // the AI's note, and the message goes on.
  const showInChat = async (notice, payload = {}) => {
    const turn = await Promise.resolve().then(() => context.runtime.store.writeConversationSystemMessage(sessionId, { text: notice }))
      .catch(() => null);
    if (!turn && !payload.planNotice) return;
    await publishAgentSessionChanged(sessionId, { reason: "work-plan-changed",
      payload: { ...payload, ...(turn ? { conversationLogPatch: { type: "upsert-turn", turn } } : {}) } });
  };
  // A message not the person's own accepts nothing, whatever it says: where it means to, the chat and the AI hear why.
  if (notThePerson) {
    if (!answerAcceptsParts(question, input.message)) return [];
    await showInChat(`This message accepted no part: ${NOT_THE_PERSON}.`);
    return [{ acceptedNoPart: NOT_THE_PERSON }];
  }
  // Why the answer accepted no part: the plan's notice, and the chat's.
  const acceptedNoPart = async (why) => {
    const notice = `Your answer accepted no part: ${why}.`;
    await showInChat(notice, { planNotice: notice });
    return [{ acceptedNoPart: why }];
  };
  const by = personName(currentProjectRequestContext()?.vibe64User || options.vibe64User);
  const sources = async () => deepRunSources(context.session, deepRunHomes, context.runtime.store.paths(sessionId));
  // The plan as it is when the acceptance takes its lock: the AI working beside the answer may change it first (a tick,
  // Progress), so a change between the read and the acceptance reads the plan again, a few times.
  for (let tries = 1; ; tries += 1) {
    const current = await readWorkPlan(context);
    const { accepted, unmatched, why } = acceptanceByAnswer(question, input.message, current?.status === "active" ? current.text : null);
    if (!accepted.length) return why ? acceptedNoPart(why) : [];
    let notice;
    try {
      const revisions = { expectedRevision: current.revision, expectedProgressRevision: current.progressRevision || "" };
      notice = (await acceptDeepRunPartAsIs(context, { parts: accepted, ...revisions }, by, sources)).notice;
    } catch (error) {
      if (error?.code === "vibe64_work_plan_changed" && tries < ACCEPT_PLAN_TRIES) continue;
      const { parts } = parseDeepRunPlan(current.text);
      const titles = titleList(accepted.map(({ item }) => parts.find((part) => part.item === item)?.title || `item ${item + 1}`));
      const failed = String(error?.message || error).replace(/\.+$/u, "");
      return acceptedNoPart(`${titles} ${accepted.length > 1 ? "were" : "was"} not accepted: ${failed}`);
    }
    if (unmatched.length) notice += ` No part of the plan is titled ${unmatched.map((title) => `“${title}”`).join(", ")}.`;
    await publish(notice);
    return [notice];
  }
}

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
  deepRunHomes = { claudeConfigRoot: () => "", codexHome: "" },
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
    const retire = async (session, archived, publishArtifacts) => {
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
      const currentBindings = archived ? [] : nativeConversationBindings(session).filter((entry) => !entry.retired);
      const currentIds = new Set(currentBindings.map((entry) => entry.conversationId));
      const result = await sessionAgent.retireConversationHistory(sessionId, binding, {
        ...options,
        runtime,
        session,
        beforeDelete: async (inventory) => {
          if (inventory.conversations.some((entry) => currentIds.has(entry.conversationId))) {
            throw new Error("Native deletion would include a current Vibe64 conversation.");
          }
          return options.beforeDelete({ ...inventory, session, archived, ...(publishArtifacts ? { publishArtifacts } : {}) });
        }
      });
      if (!archived && result?.ok === true) {
        const state = JSON.parse(await runtime.store.readMetadataValue(sessionId, "assistant_changeover"));
        // A predecessor retired before the next message reached its successor is not listed there yet.
        state.retiredConversations = (state.retiredConversations || []).filter((entry) =>
          entry.conversationId !== binding.conversationId || entry.assistantSelection.engineId !== binding.engineId);
        await runtime.store.writeMetadataValue(sessionId, "assistant_changeover", JSON.stringify(state));
      }
      return result;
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
    return sessionAccess.runMainAgentWrite(
      sessionId,
      { ...options, runtime },
      ({ session }) => retire(session, false),
      { operation: "retire-native-history" }
    );
  }

  // Replaces the native conversation inside the agent-write lock the caller holds; the lock is not reentrant, so
  // replace and zap each take it once and share this.
  async function replaceConversationInLock(sessionId, input, context) {
    const fail = (message) => {
      throw new AppError(409, message, { code: "vibe64_conversation_replacement_unavailable" });
    };
    if (context.session.status !== VIBE64_SESSION_STATUS.ACTIVE || sessionIsClosing(context.session) ||
        sessionHasActiveAgentRun(context.session) || workspaceSetup.isRunning(sessionId)) {
      fail("Native context can be replaced only in an idle, open session.");
    }
    await sessionAgent.requireAssistantAccess(sessionId, context);
    const conversations = await context.runtime.store.listSessionConversations(sessionId);
    for (const metadata of [context.session.metadata, ...conversations.map((record) => record.routingMetadata || {})]) {
      const routing = assistantRoutingRequestFromMetadata(metadata);
      if (unresolvedRouting(routing, metadata) || routing?.helper) fail("Finish pending routing and helper cleanup first.");
    }
    const saved = JSON.parse(context.session.metadata.assistant_changeover || "null");
    if (saved?.replacement?.status !== "preparing") {
      requireCompletedConversationRewind(context.session);
      const goal = await sessionAgent.readGoal(sessionId, context);
      if (!["available", "unsupported"].includes(goal?.status)) fail(`The goal couldn't be read: ${goal?.error || "its AI didn't say why. Try again."}`);
      if (goal.goal && !["complete", "completed", "cancelled"].includes(goal.goal.status)) {
        fail("Finish the native goal before replacing its conversation.");
      }
      // The pin follows the native goal first, so one that ended or was replaced does not refuse (support case #89).
      await settleGoal(sessionId, context, goal);
      const settled = await assistantContext.assistantSessionOptions(sessionId, { ...context, session: undefined });
      const pinnedGoal = assistantRoutingGoalFromMetadata(settled.session.metadata);
      if (pinnedGoal && !["complete", "completed", "cancelled"].includes(pinnedGoal.status)) fail("Finish the routed goal first.");
      const native = await sessionAgent.sessionState(sessionId, context);
      if (native?.ok === false || native?.turn?.active || native?.terminal?.status === "running") {
        fail("Stop native work and close its terminal before replacing context.");
      }
      const temporary = await sessionAgent.hasActiveTemporaryConversation(sessionId, {}, context);
      if (temporary?.ok === false || temporary?.active || await sessionHasActiveAiTask(context.runtime.store, sessionId)) {
        fail("Finish temporary assistant work before replacing native context.");
      }
    }
    const conversation = await mainConversations.open({ id: sessionId, context: { ...context, sessionId }, representation: "native" });
    const result = await replaceNativeConversation(sessionId, input, context, sessionAgent, conversation);
    await publishAgentSessionChanged(sessionId, { reason: "native-conversation-replaced" });
    return result;
  }

  function replaceAgentConversation(sessionId, input = {}, options = {}) {
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      replaceConversationInLock(sessionId, input, context)
    ), { operation: "replace-agent-conversation" });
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
    async function writeZapNotice(context, replacement) {
      const turn = await context.runtime.store.writeConversationSystemMessage(sessionId, {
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
    // The replacement's operation name, so the lock lets a zap's preparing replacement finish.
    return sessionAccess.runMainAgentWrite(sessionId, options, async (context) => {
      const { metadata } = context.session;
      const saved = JSON.parse(metadata.assistant_changeover || "null")?.replacement;
      const retry = saved?.operationId === operationId;
      if (retry && saved.status !== "preparing") {
        // A retry after a zap whose notice wasn't written writes it now.
        await writeZapNotice(context, saved);
        return { ok: true, zapped: true, replacement: saved };
      }
      // A zap whose next message hasn't gone yet already reset the context: zapping again changes nothing.
      if (saved?.status === "ready" && isZapHandover(saved.handover)) return { ok: true, zapped: true, replacement: saved };
      // A preparing retry passes its saved predecessor and handover, so it matches the operation exactly.
      const conversationId = retry ? saved.previous.conversationId : metadata.agent_identity_conversation_id || "";
      if (!conversationId) return { ok: true, zapped: false };
      const result = await replaceConversationInLock(sessionId, {
        operationId,
        expectedConversationId: conversationId,
        handover: retry ? saved.handover : zapHandover()
      }, context);
      await writeZapNotice(context, result.replacement);
      return { ...result, zapped: true };
    }, { operation: "replace-agent-conversation" });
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
      // The current deep run's counts, computed by Vibe64 from its agents' recorded reads.
      if (page.available && !input?.archiveId && !input?.summary && !(Number(input?.offset) > 0)) {
        page.deepRun = await readDeepRunStatus(
          context,
          async () => deepRunSources(context.session, deepRunHomes, sessionPaths(context))
        );
      }
      return { ok: true, sessionId, ...page };
    });
  }

  /**
   * The person accepts a deep run's part as it is, from the plan, with a reason the plan shows. Agents have no such
   * action: a part's tick is otherwise Vibe64's proof that its files were read in full.
   * @param {string} sessionId
   * @param {{ item: number, reason: string, expectedRevision: string, expectedProgressRevision: string }} input
   */
  /**
   * Read coverage for the editor: which files the session's agents read in full, partly or not at all, as they are at
   * a commit or in the working tree. Read only.
   * @param {string} sessionId
   * @param {{ files: string, at?: string, sinceMarker?: string, sinceTime?: string, sinceTurn?: string, brief?: string }} input
   */
  function readSessionReadCoverage(sessionId, input) {
    return vibe64Result(async () => {
      const windows = [["marker", input.sinceMarker], ["time", input.sinceTime], ["turn", input.sinceTurn]].filter(([, value]) => value);
      if (windows.length > 1) {
        throw new AppError(400, "Give one window: sinceMarker, sinceTime or sinceTurn.", { code: "vibe64_read_coverage_window_invalid" });
      }
      const context = await assistantContext.assistantSessionOptions(sessionId);
      const { sessionRoot } = sessionPaths(context);
      const coverage = sessionReadCoverage({ session: context.session, sessionRoot, homes: deepRunHomes });
      const result = await coverage.read({
        files: String(input.files).split("\n").map((line) => line.trim()).filter(Boolean),
        ...(input.at ? { at: input.at } : {}),
        ...(windows.length ? { since: Object.fromEntries(windows) } : {}),
        agents: input.brief ? { briefIncludes: input.brief } : {}
      });
      return { ok: true, sessionId, ...result };
    });
  }

  /** The session store's paths: its own state folder, where its read coverage keeps its index, and the project's. */
  function sessionPaths(context) {
    return context.runtime.store.paths(context.sessionId || context.session.sessionId);
  }

  /** The person's answer accepting a deep run's part as it is, read before their message goes on (acceptPartsFromAnswer). */
  function acceptAnswerParts(sessionId, input, options) {
    return acceptPartsFromAnswer({ assistantContext, deepRunHomes, publishAgentSessionChanged }, sessionId, input, options);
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

  /**
   * Whether AI is at work in a session: its main turn, its AI terminal or a
   * temporary AI task. A read that fails throws, so it never passes for idle.
   */
  async function sessionAiWorkRunning(sessionId, options = {}) {
    const context = await sessionAccess.sessionContext(sessionId, options);
    const [main, temporary] = await Promise.all([
      sessionAgent.sessionState(sessionId, context),
      sessionAgent.hasActiveTemporaryConversation(sessionId, {}, context)
    ]);
    if (main?.ok === false || temporary?.ok === false) {
      throw new Error(main?.error || temporary?.error || "This session's AI work could not be read.");
    }
    return main?.turn?.active === true || main?.terminal?.status === "running" || temporary?.active === true;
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

  function uploadAgentAttachment(sessionId, input = {}, options = {}) {
    return sessionAccess.runMainAgentWrite(sessionId, options, (context) => (
      sessionAgent.uploadAttachment(sessionId, input, context)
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
    sessionAiWorkRunning,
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
    acceptPartsFromAnswer: acceptAnswerParts,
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
