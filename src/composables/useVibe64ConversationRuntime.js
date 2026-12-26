import { computed, inject, onScopeDispose, proxyRefs, toValue } from "vue";
import { useVibe64Voice } from "@local/vibe64-voice/client/voiceHost";
import { useAssistantConversation } from "@jskit-ai/assistant-runtime/client";
import { mainConversationId, mainConversationTarget } from "@local/vibe64-sessions/shared/conversation";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { VIBE64_ACCOUNTS_CHANGED_EVENT } from "@local/vibe64-accounts/shared/accountEvents";
import { useVibe64MountedSessionData } from "./useVibe64MountedSessionData.js";
import { useVibe64ConversationLog } from "./useVibe64ConversationLog.js";
import { useVibe64AssistantAccess } from "./useVibe64AssistantAccess.js";
import { useVibe64AgentSettings } from "./useVibe64AgentSettings.js";
import { LOCAL_ASSISTANT_VIEWER, NO_UNSENT_CHATS, VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_UNSENT_CHATS_KEY } from "@/lib/vibe64AssistantHost.js";
import { vibe64AssistantConversationOptions } from "@/lib/vibe64AssistantConversation.js";
import { agentTurnControlPayloadFromContext, VIBE64_SESSION_CHANGED_EVENT, vibe64SessionEventMatchesScope, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { VIBE64_CONNECTIONS_CHANGED_EVENT } from "@/lib/studioGateApi.js";
import { vibe64ApiError } from "@/lib/vibe64ApiResponses.js";
import { isArchivedVibe64Session } from "@/lib/vibe64SessionViewModel.js";
import { conversationGoalRealtimeShouldRefresh } from "@/lib/vibe64MountedSessionState.js";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { followHeldMessage, messageAnswerHeld, messageAnswerLost, recoverRestoredMessages } from "@/lib/vibe64HeldMessage.js";
import { pageRandomUUID } from "@local/vibe64-core/shared/pageRandomUUID";

// The session action that stops one background item of the Main chat's turn (public #64), beside the turn's own Stop
// ("/agent-turn/interrupt"): POST { itemId }, answered { ok, stopped }, or { ok: false, code, error } when the AI did
// not confirm the stop. The server route is
// /sessions/:sessionId/agent-turn/background-items/stop (vibe64-sessions registerRoutes).
const BACKGROUND_ITEM_STOP_PATH = "/agent-turn/background-items/stop";

function browserDraftStorage(identity) {
  try {
    const storage = typeof window !== "undefined" ? window.sessionStorage : null;
    return storage ? { storage, key: `vibe64:chat-composer:v1:${JSON.stringify([
      identity.actorKey, identity.projectSlug, identity.sessionId
    ])}` } : null;
  } catch { return null; }
}

// Only application policy and mounted product data live here. The supplied
// binding owns retention, draft/receipt recovery, transport and subscriptions.
function createConversationApplication(conversation, { identity, viewer, summarySession, sendControl, untilHeld }) {
  const { active, current } = conversation;
  const mounted = useVibe64MountedSessionData({ ...identity, active,
    summarySession: computed(() => toValue(summarySession)?.sessionId === identity.sessionId ? toValue(summarySession) : null) });
  const conversationLog = proxyRefs(useVibe64ConversationLog({ ...identity, active, session: mounted.session, conversation }));
  const access = useVibe64AssistantAccess({ ...identity, viewer, active });
  const agentSettings = useVibe64AgentSettings(identity);
  const turn = computed(() => mounted.session.value?.agentSession?.turn || {});
  const steerable = computed(() => conversation.steerable.value && turn.value.active === true && turn.value.status !== "observation_lost" &&
    Boolean(turn.value.id) && turn.value.state === "active" && mounted.agentConnectionStatus.value === "connected");
  const available = computed(() => current.value && !isArchivedVibe64Session(mounted.session.value || {}) &&
    !mounted.detailState.value?.error && !access.accessError.value);
  // A goal can stay pinned to another native engine after a chat selection.
  // Product invalidations refresh the same binding; they own no goal cache.
  const refreshGoal = () => { if (!globalThis.document?.hidden) void conversation.refreshGoal(); };
  useRealtimeEvent({
    enabled: active, event: VIBE64_SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => vibe64SessionEventMatchesScope(payload, identity) &&
      conversationGoalRealtimeShouldRefresh({ payload }, identity),
    onEvent: refreshGoal
  });
  for (const event of [VIBE64_ACCOUNTS_CHANGED_EVENT, VIBE64_CONNECTIONS_CHANGED_EVENT]) {
    useRealtimeEvent({ enabled: active, event, matches: () => true, onEvent: refreshGoal });
  }

  // What anything the person sends needs: the conversation still there, and their access to its AI.
  function assertCanSend() {
    if (!available.value) throw new Error("This conversation is no longer available.");
    if (!access.canUseChat.value) throw new Error(access.restrictionMessage.value || "AI access is not ready.");
  }
  function prepareMessage(payload, { messageId, submissionKind = steerable.value ? "steer" : "send" } = {}) {
    assertCanSend();
    const queuedStartup = conversation.queueWhileSending.value && conversation.delivery.state.sending &&
      turn.value.state === "starting" && turn.value.status !== "observation_lost" && mounted.agentConnectionStatus.value === "connected";
    if (turn.value.active && conversation.steerable.value && !steerable.value && !queuedStartup) {
      throw new Error("Wait for this turn to finish or stop it before sending.");
    }
    const authored = conversation.delivery.find(messageId)?.payload || payload;
    if (authored.request) return authored;
    // Old browser drafts keep their original opaque payload. Only an explicit
    // send/retry maps that payload to the declared product data schema.
    const body = agentTurnControlPayloadFromContext(authored);
    const data = Object.fromEntries(["agentSettings", "displayMessage", "displayAttachments", "genesisTask",
      "passes", "passRun", "fullTestSuite", "passAction", "passId", "planRevision", "reviewAction", "originId", "messageSource"].filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]));
    return { ...authored, submissionKind, data, request: { text: String(authored.message || ""), data,
      ...(authored.attachmentIds?.length ? { attachmentIds: authored.attachmentIds } : {}),
      ...(submissionKind === "steer" ? { steer: true } : {}) } };
  }
  /**
   * The person's Pause or Resume of the chat's plan: a control, never a chat message, so it goes to the server at once,
   * on the conversation's own route but past its delivery. That delivery holds a message while a turn that can't be
   * steered runs (deferWhileWorking), and a Pause held there reached the server only once that turn had ended, too late
   * to keep the plan's next step from starting (15 Dec 2026). The server decides it before anything else (controlPlan);
   * a Resume that starts the plan's next step shows that step's own turn.
   * @param {{ message?: string, planAction: "pause" | "resume" }} payload
   * @param {{ messageId?: string }} options
   */
  async function controlPlan(payload, { messageId = pageRandomUUID() } = {}) {
    assertCanSend();
    try {
      const result = await sendControl({ messageId, text: String(payload.message || ""), data: { planAction: payload.planAction } });
      if (result?.ok === false) throw vibe64ApiError(result, "The plan did not change.");
      return result;
    } finally { void mounted.refresh({ reason: "agent-message-accepted" }).catch(() => {}); }
  }
  /**
   * Sends one message and answers once its delivery ends, or, with `resolveWhenHeld`, as soon as the server holds it
   * (its answer `{ ok: true, status: "queued" }`): the chat still shows it pending and follows its delivery to the end,
   * and a refusal the server answers at once still rejects. A pass's Run dialog closes on that answer, where it stayed
   * open about ten seconds while the assistant's turn started (26 Dec 2026).
   */
  async function send(payload, { resolveWhenHeld = false, ...options } = {}) {
    if (payload?.planAction) return controlPlan(payload, options);
    const messageId = options.messageId || (resolveWhenHeld ? pageRandomUUID() : undefined);
    const sending = { ...options, messageId };
    const prepared = prepareMessage(payload, sending);
    try {
      const delivered = conversation.send(prepared, sending);
      const result = await (resolveWhenHeld ? untilHeld(messageId, delivered) : delivered);
      if (result?.ok === false) throw vibe64ApiError(result, "Message could not be sent.");
      return result;
    } finally { void mounted.refresh({ reason: "agent-message-accepted" }).catch(() => {}); }
  }
  /**
   * The saved request's workflow action that sends no new message: Continue ("retry").
   */
  async function continueWorkflow(request, reviewAction = "retry") {
    if (!available.value) throw new Error("This conversation is no longer available.");
    const messageId = String(request?.messageId || "").trim();
    const message = String(request?.input?.message || "");
    if (!messageId || !message.trim()) throw new Error("Refresh the session before continuing this workflow.");
    try {
      const result = await getHttpWebClient().request(vibe64SessionPath(identity.sessionsApiPath, identity.sessionId, "/agent-message"), {
        body: { messageId, message, reviewAction }, method: "POST"
      });
      if (result?.ok === false) throw vibe64ApiError(result, "Workflow could not continue.");
      return result;
    } finally { void mounted.refresh({ reason: "agent-message-accepted" }).catch(() => {}); }
  }
  async function submitDraft(payload, options = {}) {
    const prepared = prepareMessage(payload, options);
    try {
      const result = await conversation.submitDraft(prepared, options);
      if (result?.ok === false) throw vibe64ApiError(result, "Message could not be sent.");
      return result;
    } finally { void mounted.refresh({ reason: "agent-message-accepted" }).catch(() => {}); }
  }
  /**
   * The person's Stop, whatever reason the page gives it: the supplied conversation's own Stop, which the server
   * answers by stopping the goal's next turn, the saved request and the running answer.
   */
  async function interrupt() {
    if (!current.value) return false;
    try {
      const result = await conversation.cancel();
      if (result?.ok === false) throw vibe64ApiError(result, "Assistant turn could not be interrupted.");
      return result;
    } finally {
      void mounted.refresh({ reason: "agent-turn-interrupted" }).catch(() => {});
    }
  }
  /**
   * Stops one background item the turn waits on (a command or a helper it started), leaving the turn and the others
   * running. Resolves the server's { ok, stopped }; a refused or unconfirmed stop rejects with its plain sentence.
   * @param {string} itemId
   */
  async function stopBackgroundItem(itemId) {
    if (!current.value) throw new Error("This conversation is no longer available.");
    try {
      const result = await getHttpWebClient().request(vibe64SessionPath(identity.sessionsApiPath, identity.sessionId, BACKGROUND_ITEM_STOP_PATH),
        { body: { itemId: String(itemId || "") }, method: "POST" });
      if (result?.ok === false) throw vibe64ApiError(result, "The background task did not stop.");
      return result;
    } finally {
      void mounted.refresh({ reason: "background-item-stopped" }).catch(() => {});
    }
  }
  return { identity, mounted, conversationLog, access, agentSettings, available, steerable,
    phase: computed(() => conversation.snapshot.value?.phase || ""),
    canSubmit: conversation.canSubmit, submitBlockedReason: conversation.submitBlockedReason, queueWhileSending: conversation.queueWhileSending,
    delivery: conversation.delivery, draft: conversation.draft, draftAttachments: conversation.draftAttachments,
    draftRetry: conversation.draftRetry, draftRetryMatches: conversation.draftRetryMatches,
    settleDraftRetry: conversation.settleDraftRetry, send, continueWorkflow, submitDraft, interrupt, stopBackgroundItem,
    goalState: conversation.goalState, goalView: conversation.goalView, goalLoadError: conversation.goalLoadError,
    changeGoal: conversation.changeGoal, refreshGoal: conversation.refreshGoal,
    sendAgentMessage: (input, { resolveWhenHeld = false } = {}) => send(input, { messageId: input.messageId,
      submissionKind: input.submissionKind, resolveWhenHeld }),
    cancelMessage: conversation.cancelMessage, inspectDelivery: conversation.inspectDelivery,
    retain() {
      const retained = conversation.retain();
      return { runtime: retained.runtime.application, release: retained.release };
    } };
}

/**
 * Main text and voice consume one supplied retained conversation.
 * @param {{
 *   sessionId: import("vue").MaybeRefOrGetter<string>,
 *   projectSlug: import("vue").MaybeRefOrGetter<string>,
 *   sessionsApiPath: import("vue").MaybeRefOrGetter<string>,
 *   active?: import("vue").MaybeRefOrGetter<boolean>,
 *   summarySession?: import("vue").MaybeRefOrGetter<{ sessionId?: string } | null>
 * }} options summarySession is the session list's entry, shown until the session's own read arrives.
 */
function useVibe64ConversationRuntime({ sessionId, projectSlug, sessionsApiPath, active = true, summarySession }) {
  /** @type {import("@/lib/vibe64AssistantHost.js").AssistantViewerSource} */
  const viewer = inject(VIBE64_ASSISTANT_VIEWER_KEY, LOCAL_ASSISTANT_VIEWER);
  // The retained factory runs outside this component's setup after selection.
  // Capture the voice owner while ancestor providers are current.
  const voice = useVibe64Voice();
  const identity = computed(() => {
    const target = { sessionId: String(toValue(sessionId) || ""), projectSlug: String(toValue(projectSlug) || ""),
      actorKey: toValue(viewer)?.actorKey || "",
      sessionsApiPath: scopedDevelopmentApiUrl(String(toValue(sessionsApiPath) || ""), String(toValue(projectSlug) || "")) };
    return Object.freeze(target);
  });
  const { api, ...assistantOptions } = vibe64AssistantConversationOptions();
  // Each conversation's own delivery, by id, for the held message it follows.
  const deliveries = new Map();
  // The sends that answer once the server holds their message, by message id: each one's answer.
  const heldAnswers = new Map();
  /** A delivery's own outcome, or the server's answer that it holds the message, whichever comes first. */
  function untilHeld(messageId, delivered) {
    const held = Promise.withResolvers();
    heldAnswers.set(messageId, held.resolve);
    return Promise.race([delivered, held.promise]).finally(() => {
      if (heldAnswers.get(messageId) === held.resolve) heldAnswers.delete(messageId);
    });
  }
  const binding = useAssistantConversation({
    ...assistantOptions,
    conversationId: () => {
      const target = identity.value;
      if (!target.sessionId || !target.actorKey || !target.projectSlug) return "";
      try { return mainConversationId(target); } catch { return ""; }
    },
    actorKey: () => identity.value.actorKey, active, goal: true, deferWhileWorking: true,
    draftStorage: () => browserDraftStorage(identity.value),
    api: { ...api, async sendConversationMessage(id, input, options = {}) {
      // As for Colleague, a new request from this page lifts speech silence left
      // by an interrupted or failed reply; history refreshes are not invitations.
      const state = voice.controller.state;
      if (state?.binding?.conversationId === id) state.session?.inviteSpeech(input.messageId);
      // A held message, or one whose answer was lost on the way, is followed
      // through its delivery check, as its request used to wait for it.
      const follow = (held, lost = false) => followHeldMessage(held, {
        inspect: signal => api.inspectConversationDelivery(id, input.messageId, { signal }),
        wait: label => deliveries.get(id)?.wait(input.messageId, label),
        pending: () => deliveries.get(id)?.find(input.messageId)?.status === "pending",
        signal: options.signal,
        lost
      });
      let answer;
      try {
        answer = await api.sendConversationMessage(id, input, options);
      } catch (error) {
        if (options.signal?.aborted || !messageAnswerLost(error)) throw error;
        return follow({ messageId: input.messageId }, true);
      }
      if (!messageAnswerHeld(answer)) return answer;
      if (heldAnswers.has(input.messageId)) heldAnswers.get(input.messageId)(answer);
      return follow({ messageId: input.messageId, waitingFor: answer.waitingFor });
    } },
    application(conversation) {
      const conversationId = conversation.identity.conversationId;
      deliveries.set(conversationId, conversation.delivery);
      // A reload restored any message still on its way as unconfirmed; the server may still hold it.
      const recovery = new AbortController();
      onScopeDispose(() => {
        recovery.abort();
        // A released conversation's delivery goes with it, unless the same id already has its next one.
        if (deliveries.get(conversationId) === conversation.delivery) deliveries.delete(conversationId);
      });
      void recoverRestoredMessages(conversation.delivery, {
        inspect: (messageId, signal) => api.inspectConversationDelivery(conversationId, messageId, { signal }),
        signal: recovery.signal
      });
      const target = mainConversationTarget(conversation.identity.conversationId);
      return createConversationApplication(conversation, { viewer, summarySession,
        sendControl: input => api.sendConversationMessage(conversationId, input), untilHeld,
        identity: Object.freeze({ ...identity.value, ...target, actorKey: conversation.identity.actorKey }) });
    }
  });
  const runtime = computed(() => binding.runtime.value?.application || null);
  /** @type {import("@/lib/vibe64AssistantHost.js").UnsentChats} */
  const unsentChats = inject(VIBE64_UNSENT_CHATS_KEY, NO_UNSENT_CHATS);
  const unsent = () => {
    const chat = runtime.value;
    return Boolean(chat && (chat.draft.value.trim() || chat.draftAttachments.value.length ||
      chat.delivery.state.messages.some(message => message.status !== "accepted")));
  };
  unsentChats.add(unsent);
  onScopeDispose(() => unsentChats.delete(unsent));
  return runtime;
}

export { BACKGROUND_ITEM_STOP_PATH, useVibe64ConversationRuntime };
