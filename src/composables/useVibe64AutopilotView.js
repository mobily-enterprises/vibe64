import { assistantRoutingRequestForDisplay, assistantRoutingRequestIsUnresolved } from "@local/vibe64-runtime/shared/assistantRouting";
import { computed, inject, ref, unref, watch } from "vue";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { vibe64AssistantSelectionLabel } from "@local/vibe64-runtime/shared";
import { useRouter } from "vue-router";
import {
  useVibe64ProjectSlug
} from "@/composables/useVibe64ProjectScope.js";
import { LOCAL_ASSISTANT_VIEWER, VIBE64_ASSISTANT_VIEWER_KEY } from "@/lib/vibe64AssistantHost.js";
import { usePageActivity } from "@/lib/vibe64PageActivity.js";
import { useAssistantQuestions } from "@jskit-ai/assistant-core/client/conversation-questions";
import {
  latestAssistantQuestionsAwaitingUserReply
} from "@local/vibe64-runtime/shared/conversationQuestions";
import {
  projectAppPath
} from "@/lib/vibe64ProjectScope.js";
import {
  sessionGithubCommandActor
} from "@/lib/vibe64GitCommandActor.js";
import {
  defineVibe64AsyncComponent
} from "@/lib/vibe64AsyncComponent.js";
import {
  useVibe64Accounts
} from "@local/vibe64-accounts/client";
import {
  VIBE64_WELCOME_NAME_KEY
} from "@/lib/vibe64WelcomeName.js";
import { useVibe64AgentTurnState } from "@/composables/useVibe64AgentTurnState.js";
import { emptyConversationWelcomeText, useVibe64AutopilotChatPane } from "@/composables/useVibe64AutopilotChatPane.js";
import { backgroundTaskCount } from "@/composables/useVibe64BackgroundItems.js";
import { useVibe64MainChatDelivery } from "@/composables/useVibe64MainChatDelivery.js";
import { useVibe64PreviewAttachmentState } from "@/composables/useVibe64PreviewAttachmentState.js";
import { useVibe64SessionSaveWork } from "@/composables/useVibe64SessionSaveWork.js";
import { useVibe64SessionToolPane } from "@/composables/useVibe64SessionToolPane.js";
import { useVibe64ShortActionDismissals } from "@/composables/useVibe64ShortActionDismissals.js";
import { useVibe64WorkspaceSetupActivity } from "@/composables/useVibe64WorkspaceSetupActivity.js";
import { backgroundTasksLabel, backgroundWorkLabel } from "@/lib/vibe64BackgroundWorkLabel.js";

const NUMBERED_QUESTION_UNSURE_VALUE = "I am not sure";
const NUMBERED_QUESTION_UNSURE_CHOICE = Object.freeze({
  label: NUMBERED_QUESTION_UNSURE_VALUE,
  recommended: false,
  selectLabel: NUMBERED_QUESTION_UNSURE_VALUE,
  value: NUMBERED_QUESTION_UNSURE_VALUE
});

/** The AI's list of background tasks is known and empty, and it counts none either: the last one has ended. */
function backgroundTasksAllEnded(turn) {
  return Array.isArray(turn?.backgroundItems) && turn.backgroundItems.length === 0 && !Number(turn?.backgroundTasks);
}

function agentConnectionThinkingLabel({
  active = false,
  status = "connected"
} = {}) {
  if (!active || ["connected", "failed", "restricted"].includes(status)) {
    return "";
  }
  if (status === "initializing") {
    return "Loading assistant…";
  }
  // The server never stops a turn because a browser lost its connection: only Stop,
  // Cancel, closing the chat or a server restart end one. Reconnecting shows it again.
  if (["disconnected", "reconnecting"].includes(status)) {
    return "Connection lost. Reconnecting — this does not stop the assistant.";
  }
  return status === "reconciling"
    ? "Checking assistant status..."
    : "Assistant status could not be verified.";
}

// Whether the thinking label is work in progress, which pulses: the agent working, a message being sent, or a lost
// connection reconnecting. A lost observation, a connection that could not be verified and every other status stays still.
function thinkingLabelAnimated({ connectionActive, connectionStatus, observationLost, sending, visible, working }) {
  if (!visible || observationLost) return false;
  if (agentConnectionThinkingLabel({ active: connectionActive, status: connectionStatus })) {
    return ["disconnected", "reconnecting"].includes(connectionStatus);
  }
  return working || sending;
}

// What the composer's submit button tells a screen reader in each submit mode.
function composerSubmitAriaLabelFor(mode, approvalOwner) {
  return ({
    approval: `Send to ${approvalOwner} for approval`,
    "approval-sending": `Sending to ${approvalOwner} for approval`,
    routing: "Preparing the message recipient",
    failed: "Assistant unavailable",
    unavailable: "Connect your AI account to send messages",
    initializing: "Waiting for the assistant to load",
    reconnecting: "Waiting for the connection to recover",
    retry: "Retry guidance to assistant",
    sending: "Sending message",
    steer: "Steer assistant",
    steering: "Sending guidance to assistant",
    waiting: "Waiting for the assistant to accept guidance"
  })[mode] || "Send message";
}

// The composer's submit button title in each submit mode.
function composerSubmitTitleFor(mode, approvalOwnerSentence) {
  return ({
    approval: `${approvalOwnerSentence} approves each message before it reaches main chat`,
    "approval-sending": "Keep typing while this message is sent for approval",
    routing: "Keep typing while this request is routed",
    failed: "Resolve the assistant startup error, then retry. Your draft is kept.",
    unavailable: "Go to AI Accounts to connect your assistant. Your draft is kept.",
    initializing: "Keep typing while the assistant loads",
    reconnecting: "Your draft is kept while the connection recovers",
    retry: "Retry the same guidance without duplicating it",
    sending: "Keep typing while this message is sent",
    steer: "Send this guidance to the active assistant turn",
    steering: "Keep typing while this guidance is sent",
    waiting: "Keep typing while the assistant becomes ready"
  })[mode] || "Send message";
}

// Why the send arrow can't take a typed draft, said beside the composer and not only in the arrow's title: Stop being
// confirmed, Save or Update running, or the assistant's turn (not started yet, ending, or unable to take a message with
// files). A disabled composer, a message being sent, and connection, recovery and routing states have their own labels.
function composerHeldReasonFor({ interrupting, repositoryOperationActive, connected, turn, observationLost, ready, steerable, attachments }) {
  if (interrupting) return "Send is available once Stop is confirmed.";
  if (repositoryOperationActive) return "Send is available once Save or Update finishes.";
  if (turn.active !== true || !connected || observationLost) return "";
  if (!ready) {
    return ["", "starting"].includes(normalizeText(turn.state)) || !normalizeText(turn.id)
      ? "Send is available once the assistant's turn has started." : "Send is available when this answer ends.";
  }
  return !steerable && attachments ? "A message with files can be sent when this answer ends." : "";
}

/**
 * The Autopilot view's state and actions: the composer, delivery, questions, Save and Update, workspace
 * preparation and the project side's tools.
 * @param {Record<string, any>} props The Autopilot view's props.
 * @param {(event: string, ...args: any[]) => void} emit The Autopilot view's emit.
 * @param {{
 *   assistantAccessLoading?: import("vue").Ref<boolean> | null,
 *   assistantCanUseAi?: import("vue").Ref<boolean> | null,
 *   assistantCanRouteChat?: import("vue").Ref<boolean> | null,
 *   assistantCanUseFix?: import("vue").Ref<boolean> | null,
 *   assistantCanUseNative?: import("vue").Ref<boolean> | null,
 *   assistantProgressLabel?: import("vue").Ref<string> | null,
 *   mainChatApprovals?: import("@/types.js").Vibe64MainChatApprovals | null,
 *   backgroundWork?: import("vue").Ref<string>
 * }} [options] Without access readers every assistant action is allowed; without approvals the chat sends directly.
 *   `backgroundWork` is what the session waits on in the background with no AI turn ("the full test suite, part 2 of
 *   9"), "" when nothing: the working line says so. Main chat sets it from its plan (Vibe64AutopilotChat.vue); every
 *   other chat leaves it "".
 */
// Whether a message's delivery is still unconfirmed. Once no turn runs, Send settles each by the AI's receipt before it
// sends (useVibe64MainChatDelivery.js), so such a message never greys Send out (forking-lift, 20 Dec 2026: the composer
// held the unconfirmed message's words, the runtime refused them, and only Cancel on that message freed Send).
const hasUnconfirmed = (delivery) => (delivery?.state.messages || []).some((message) => message.status === "uncertain");
// Whether the composer may submit as far as the runtime goes: it allows it, or only an unconfirmed message holds it while no turn
// runs, which Send settles first; why it then held one back is the delivery's unconfirmedReason, made below in the view and
// read only once it renders.
const runtimeTakesSend = (runtime, turnActive, delivery) => Boolean(runtime?.canSubmit.value ||
  runtime?.available.value && !turnActive && hasUnconfirmed(delivery));

function useVibe64AutopilotView(props, emit, {
  assistantAccessLoading = null,
  assistantCanUseAi = null,
  assistantCanRouteChat = null,
  assistantCanUseFix = null,
  assistantCanUseNative = null,
  assistantProgressLabel = null,
  mainChatApprovals = null,
  backgroundWork = ref("")
} = {}) {
  const router = useRouter();
  const projectSlug = useVibe64ProjectSlug();
  const Vibe64OutputControls = defineVibe64AsyncComponent({
    label: "Launch controls",
    loader: () => import("@/components/studio/Vibe64OutputControls.vue"),
    minHeight: "10rem"
  });
  const agentSettings = computed(() => props.conversationRuntime?.agentSettings);
  /** @type {import("vue").Ref<string | undefined>} */
  const preferredName = inject(VIBE64_WELCOME_NAME_KEY, () => {
    const accounts = useVibe64Accounts();
    return computed(() => accounts.status.value?.personalProfile?.preferredName);
  }, true);
  const requestAgentSettings = computed(() => agentSettings.value?.requestSettings.value || null);
  const sessionId = computed(() => normalizeText(props.session?.sessionId));
  /** @type {import("@/lib/vibe64AssistantHost.js").AssistantViewerSource} */
  const viewer = inject(VIBE64_ASSISTANT_VIEWER_KEY, LOCAL_ASSISTANT_VIEWER);
  // What the person did here, for a lesson's do beats.
  const reportActivity = usePageActivity();
  const actorKey = computed(() => unref(viewer)?.actorKey || "");
  const assistantAccessConfigured = assistantCanUseAi !== null;
  const assistantAccessPending = computed(() => (
    assistantAccessConfigured && unref(assistantAccessLoading) === true
  ));
  const assistantDirectAllowed = computed(() => (
    !assistantAccessConfigured || unref(assistantCanUseAi) === true
  ));
  // Fix it with AI runs on its own model.
  const assistantFixAllowed = computed(() => assistantCanUseFix === null
    ? assistantDirectAllowed.value : unref(assistantCanUseFix) === true);
  const sessionGithubActor = computed(() => sessionGithubCommandActor(props.session || {}));
  const sessionGithubActorHeaderVisible = computed(() => Boolean(
    props.active &&
    sessionGithubActor.value.available &&
    String(props.githubActorTeleportTarget || "").trim()
  ));
  const sessionSourceRoot = computed(() => String(props.session?.sourcePath || ""));
  const {
    activeAgentTurn,
    agentActive,
    agentNativeTurnReady,
    agentObservationLost,
    agentSteerable,
    agentWorking,
    assistantAccountMessage,
    assistantAccountUnavailable,
    assistantConnectionReady,
    composerConnectionStatus,
    reasoningActive
  } = useVibe64AgentTurnState(props, { assistantCanRouteChat, projectSlug, reportActivity, sessionId });
  const chatCollapsed = computed(() => Boolean(props.chatCollapsed));
  const sessionToolbarVisible = computed(() => Boolean(
    Array.isArray(props.sessionToolbar?.sessions) && props.sessionToolbar.sessions.length
  ));

  // A team member's main-chat messages go to the owner for approval.
  const approvalMode = computed(() => mainChatApprovals?.memberMode === true);
  const approvalOwner = computed(() => mainChatApprovals?.ownerName || "the owner");
  const approvalOwnerSentence = computed(() => approvalOwner.value.charAt(0).toUpperCase() + approvalOwner.value.slice(1));
  // A team member's lesson runs on a team AI, never the owner's personal plan.
  const lessonTeamAiLabel = computed(() => mainChatApprovals?.lessonTeamAi === true && props.session?.assistantSelection
    ? vibe64AssistantSelectionLabel(props.session.assistantSelection) : "");

  const composerKey = computed(() => JSON.stringify([actorKey.value, projectSlug.value, sessionId.value]));
  const composerDraft = computed({
    get: () => props.conversationRuntime?.draft.value || "",
    set: value => { if (props.conversationRuntime) props.conversationRuntime.draft.value = value; }
  });
  const composerAttachments = computed({
    get: () => props.conversationRuntime?.draftAttachments.value || [],
    set: value => { if (props.conversationRuntime) props.conversationRuntime.draftAttachments.value = value; }
  });
  const composerRetrySubmission = computed(() => props.conversationRuntime?.draftRetry.value || null);
  const messageDelivery = computed(() => props.conversationRuntime?.delivery || null);
  const composerSending = computed(() => messageDelivery.value?.state.sending === true);
  const composerQueueing = computed(() => props.conversationRuntime?.queueWhileSending.value === true);
  const composerStartupQueueing = computed(() => composerQueueing.value && composerSending.value &&
    activeAgentTurn.value.state === "starting" && !agentObservationLost.value);
  const composerSubmissionKind = ref("");
  const routingRequest = computed(() => assistantRoutingRequestForDisplay(props.session?.metadata));
  const routingBusy = computed(() => assistantRoutingRequestIsUnresolved(routingRequest.value, props.session?.assistantSelection));
  const composerRoutingQueueing = computed(() => composerQueueing.value && composerSending.value &&
    Boolean(routingRequest.value?.messageId) &&
    messageDelivery.value?.find(routingRequest.value.messageId)?.status === "pending");
  const interrupting = ref(false);
  const {
    attachPreviewDiagnostics, captureVisiblePreview, previewAttachmentState, updatePreviewAttachmentState
  } = useVibe64PreviewAttachmentState();

  const dismissals = useVibe64ShortActionDismissals(projectSlug, sessionId);

  const checkpointTask = computed(() => (props.session?.backgroundTasks || [])
    .find((task) => task.id === "codex_turn_checkpoint" && task.status === "failed"));
  const checkpointFailure = computed(() => checkpointTask.value?.error || "");
  const checkpointFailureKey = computed(() => checkpointFailure.value ? JSON.stringify([
    checkpointTask.value.checkpointTurnId, checkpointTask.value.updatedAt, checkpointFailure.value
  ]) : "");
  const checkpointFailureVisible = computed(() => Boolean(checkpointFailure.value &&
    dismissals.state.value.checkpoint !== checkpointFailureKey.value));
  const checkpointFailureReason = computed(() => /\bSIG(?:TERM|KILL|INT)\b/u.test(checkpointFailure.value)
    ? "The snapshot command was interrupted."
    : "Vibe64 could not create a recovery snapshot for an assistant turn.");

  function dismissCheckpointFailure() {
    return dismissals.dismiss("checkpoint", checkpointFailureKey.value);
  }

  const questionState = useAssistantQuestions({
    message: () => latestAssistantQuestionsAwaitingUserReply(props.conversationLog),
    extraChoice: NUMBERED_QUESTION_UNSURE_CHOICE
  });
  const {
    answers: questionAnswers,
    choice: selectedAnswerChoice,
    questions: numberedQuestions,
    selectItems: numberedQuestionSelectItems,
    choices: answerChoices,
    active: structuredQuestionActive,
    dismiss: dismissNumberedQuestions
  } = questionState;

  const repositoryOperationActive = computed(() => [
    props.workState?.operation,
    props.workState?.updateOperation
  ].some((operation) => ["queued", "running", "starting"].includes(
    String(operation?.status || "").trim().toLowerCase()
  )));

  const sessionInteractionDisabled = computed(() => Boolean(
    !props.active ||
    !sessionId.value ||
    props.sessionSelectionArchived
  ));
  const composerDisabled = computed(() => Boolean(
    sessionInteractionDisabled.value ||
    !approvalMode.value && !assistantDirectAllowed.value
  ));
  // Messages for approval are text only.
  const composerAttachmentsSupported = computed(() => !approvalMode.value);
  const composerAttachmentsEnabled = computed(() => Boolean(
    composerAttachmentsSupported.value &&
    !composerDisabled.value &&
    !composerSending.value &&
    !interrupting.value &&
    (!agentActive.value || agentSteerable.value) &&
    !repositoryOperationActive.value
  ));
  const composerRetryMatchesDraft = computed(() => props.conversationRuntime?.draftRetryMatches.value === true);
  const composerSubmitMode = computed(() => {
    if (approvalMode.value) return mainChatApprovals.sending ? "approval-sending" : "approval";
    if (assistantAccountUnavailable.value) {
      return "unavailable";
    }
    if (composerConnectionStatus.value === "initializing") {
      return "initializing";
    }
    if (composerConnectionStatus.value === "failed") {
      return "failed";
    }
    if (composerConnectionStatus.value !== "connected") {
      return "reconnecting";
    }
    if (routingBusy.value && !agentActive.value && !composerRoutingQueueing.value) return "routing";
    if (agentActive.value && (!agentNativeTurnReady.value && !composerStartupQueueing.value || !agentSteerable.value && !composerQueueing.value)) {
      return "waiting";
    }
    if (composerSending.value && !composerQueueing.value) {
      return composerSubmissionKind.value === "steer" ? "steering" : "sending";
    }
    if (agentSteerable.value) {
      return composerRetryMatchesDraft.value ? "retry" : "steer";
    }
    return composerRetryMatchesDraft.value ? "retry" : "send";
  });
  const composerSubmitAriaLabel = computed(() => composerSubmitAriaLabelFor(composerSubmitMode.value, approvalOwner.value));
  const composerSubmitTitle = computed(() => composerSubmitTitleFor(composerSubmitMode.value, approvalOwnerSentence.value));
  const composerCanSubmit = computed(() => {
    if (approvalMode.value) return !composerDisabled.value && !mainChatApprovals.sending && Boolean(composerDraft.value.trim());
    if (!runtimeTakesSend(props.conversationRuntime, agentActive.value, messageDelivery.value) || composerDisabled.value ||
        routingBusy.value && !agentSteerable.value && !composerRoutingQueueing.value) return false;
    if (
      composerConnectionStatus.value !== "connected" ||
      (composerSending.value && !composerQueueing.value) ||
      interrupting.value ||
      repositoryOperationActive.value ||
      (agentActive.value && (!agentNativeTurnReady.value && !composerStartupQueueing.value ||
        !agentSteerable.value && (!composerQueueing.value || composerAttachments.value.length > 0)))
    ) {
      return false;
    }
    if (numberedQuestions.value.length) {
      return numberedQuestions.value.every((question) => String(questionAnswers.value[question.name] || "").trim());
    }
    return Boolean(
      (answerChoices.value.length && selectedAnswerChoice.value) || composerDraft.value.trim()
    );
  });
  const composerHeldReason = computed(() => delivery.unconfirmedReason.value && hasUnconfirmed(messageDelivery.value) ? delivery.unconfirmedReason.value
    : !approvalMode.value && !composerCanSubmit.value && !composerDisabled.value &&
    props.conversationRuntime?.canSubmit.value === true && composerDraft.value.trim() && !(composerSending.value && !composerQueueing.value)
    ? composerHeldReasonFor({ interrupting: interrupting.value, repositoryOperationActive: repositoryOperationActive.value,
      connected: composerConnectionStatus.value === "connected", turn: activeAgentTurn.value, observationLost: agentObservationLost.value,
      ready: agentNativeTurnReady.value || composerStartupQueueing.value, steerable: agentSteerable.value,
      attachments: composerAttachments.value.length }) : "");
  const agentStopVisible = computed(() => agentActive.value || routingBusy.value);
  const agentStopEnabled = computed(() => Boolean(
    agentStopVisible.value &&
    !interrupting.value &&
    (!composerSending.value || routingBusy.value || !agentSteerable.value && composerQueueing.value)
  ));
  const connectionRecoveryVisible = computed(() => (
    !sessionInteractionDisabled.value &&
    ["disconnected", "reconnecting", "unknown", "reconciling", "unavailable", "failed"].includes(composerConnectionStatus.value)
  ));
  const thinkingVisible = computed(() => Boolean(
    !assistantAccountUnavailable.value && (
      agentActive.value || composerSending.value || backgroundWork.value ||
      (!assistantConnectionReady.value && !["failed", "restricted"].includes(composerConnectionStatus.value) && !sessionInteractionDisabled.value)
    )
  ));
  const thinkingLabel = computed(() => (
    (agentObservationLost.value && agentActive.value ? "Assistant stop not yet confirmed" : "") ||
    agentConnectionThinkingLabel({
      active: !sessionInteractionDisabled.value,
      status: composerConnectionStatus.value
    }) ||
    (agentActive.value && activeAgentTurn.value.phase === "compacting" ? "Compacting conversation context…" : "") ||
    (agentActive.value && activeAgentTurn.value.phase === "background" && !backgroundTasksAllEnded(activeAgentTurn.value)
      ? backgroundTasksLabel(backgroundTaskCount(activeAgentTurn.value)) : "") ||
    (unref(props.conversationRuntime?.phase) === "compacting" ? "Summarising the assistant's memory before sending…" : "") ||
    (agentActive.value ? unref(assistantProgressLabel) : "") ||
    (agentActive.value ? "Assistant is working..." : "") ||
    (composerSending.value ? "Sending to assistant..." : "") || (backgroundWork.value ? backgroundWorkLabel(0, backgroundWork.value) : "")
  ));
  const thinkingAnimated = computed(() => thinkingLabelAnimated({
    connectionActive: !sessionInteractionDisabled.value, connectionStatus: composerConnectionStatus.value,
    observationLost: agentObservationLost.value && agentActive.value, sending: composerSending.value,
    visible: thinkingVisible.value, working: agentWorking.value || Boolean(backgroundWork.value)
  }));
  const composerHint = computed(() => approvalMode.value
    ? `Main chat runs on ${approvalOwner.value}'s AI. ${approvalOwnerSentence.value} approves each message.` : (
    lessonTeamAiLabel.value ? `This lesson runs on the team AI: ${lessonTeamAiLabel.value}. Only you see this chat.` :
    agentObservationLost.value
      ? agentActive.value
        ? "The stop is not yet confirmed. Your draft is kept; you can retry Stop."
        : "The assistant stopped because its progress could not be tracked. Send a message to continue."
      : structuredQuestionActive.value
      ? "Answer the assistant, then send one combined reply."
      : ""
  ));
  const composerPlaceholder = computed(() => approvalMode.value
    ? `Message main chat — ${approvalOwner.value} approves before it's sent` : (
    lessonTeamAiLabel.value ? `Message your lesson's AI — ${lessonTeamAiLabel.value} (team AI)` :
    numberedQuestions.value.length
      ? "Optional additional context…"
      : answerChoices.value.length
        ? "Choose an answer above, or type another answer…"
        : ""
  ));

  const saveWork = useVibe64SessionSaveWork(props, {
    actorKey,
    composerSending,
    dismissals,
    projectSlug,
    reportActivity,
    repositoryOperationActive,
    sessionId,
    sessionInteractionDisabled
  });
  const workspaceSetupActivity = useVibe64WorkspaceSetupActivity(props, {
    actorKey,
    dismissals,
    projectSlug,
    retryBlocked: computed(() => Boolean(
      repositoryOperationActive.value ||
      saveWork.saveWorkSending.value ||
      saveWork.saveWorkOperationActive.value ||
      agentActive.value
    )),
    sessionId
  });

  function updateComposerAttachments(attachments = []) {
    composerAttachments.value = Array.isArray(attachments) ? attachments : [];
  }

  async function requestAgentInterrupt() {
    if (!agentStopEnabled.value) {
      return false;
    }
    const stoppingSessionId = sessionId.value;
    const stoppingProjectSlug = projectSlug.value;
    const stoppingTurnId = normalizeText(activeAgentTurn.value.id);
    interrupting.value = true;
    let acknowledgeStop;
    const receipt = new Promise((resolve) => { acknowledgeStop = resolve; });
    const stopWatchingReceipt = watch(
      [sessionId, projectSlug, () => activeAgentTurn.value.id, () => activeAgentTurn.value.active],
      ([currentSessionId, currentProjectSlug, turnId, active]) => {
        if (currentSessionId !== stoppingSessionId || currentProjectSlug !== stoppingProjectSlug) {
          acknowledgeStop(false);
        } else if (stoppingTurnId && normalizeText(turnId) === stoppingTurnId && active === false) {
          acknowledgeStop(true);
        }
      }
    );
    try {
      return await Promise.race([
        props.interruptAgentTurn({ reason: "user_interrupt" }),
        receipt
      ]) !== false;
    } finally {
      stopWatchingReceipt();
      if (sessionId.value === stoppingSessionId && projectSlug.value === stoppingProjectSlug) {
        interrupting.value = false;
      }
    }
  }

  const chatPane = useVibe64AutopilotChatPane(props, {
    agentWorking,
    composerSending,
    messageDelivery,
    preferredName,
    routingRequest,
    sessionId,
    workspaceSetupStatus: workspaceSetupActivity.workspaceSetupStatus
  });

  const sessionToolPane = useVibe64SessionToolPane(props, emit, {
    actorKey,
    assistantAccessPending,
    assistantCanUseNative,
    assistantDirectAllowed,
    projectSlug,
    requestSaveWork: saveWork.requestSaveWork,
    sessionId,
    sessionSourceRoot
  });

  // A conversation's integration request acts only in the active, selected session.
  function integrationRequestAllowed(request) {
    return Boolean(props.active && !props.sessionSelectionArchived && request.sessionId === sessionId.value);
  }

  function runIntegrationRequest({ action, ...request }) {
    if (!integrationRequestAllowed(request)) return false;
    const log = props.conversationLog;
    switch (action) {
      case "connect": return log.connectIntegrationRequest(request);
      case "check": return log.checkIntegrationRequest(request);
      case "cancel": return log.cancelIntegrationRequest(request);
      case "skip": return log.skipIntegrationRequest(request);
      case "resume": return log.resumeIntegrationRequest(request);
      default: return false;
    }
  }

  function openIntegrationRequest(request) {
    if (!integrationRequestAllowed(request)) return;
    void router.push({
      path: projectAppPath(projectSlug.value, "/dashboard/integrations"),
      query: { integration: request.integrationId, integrationSession: sessionId.value, integrationTurn: request.turnId, integrationRequest: request.requestId }
    });
    emit("project-attention");
  }

  // A page opened from the chat shows beside it; on a phone the project side comes forward.
  function showOpenedPage() {
    emit("project-attention");
  }

  const assistantDraftAvailable = computed(() => Boolean(
    props.active &&
    sessionId.value &&
    !props.sessionSelectionArchived &&
    assistantDirectAllowed.value
  ));

  function prefillComposer(text = "", { append = false } = {}) {
    const prompt = normalizeText(text);
    if (!prompt || !assistantDraftAvailable.value) {
      return false;
    }
    composerDraft.value = append && composerDraft.value.trim()
      ? `${composerDraft.value}\n\n${prompt}` : prompt;
    emit(append ? "chat-attention" : "project-attention");
    return true;
  }

  function askAssistantAboutFile(path = "") {
    const normalizedPath = normalizeText(path);
    return normalizedPath
      ? prefillComposer(`Please look at \`${normalizedPath}\` and help me with this file.`)
      : false;
  }

  watch([sessionId, projectSlug, actorKey], () => {
    composerSubmissionKind.value = "";
    interrupting.value = false;
    questionState.reset();
  });

  const delivery = useVibe64MainChatDelivery(props, emit, {
    actorKey, agentActive, agentSteerable,
    approvalMode,
    composerAttachments,
    composerCanSubmit,
    composerDraft,
    composerQueueing,
    composerRetryMatchesDraft,
    composerRetrySubmission,
    composerSending,
    composerSubmissionKind,
    mainChatApprovals,
    messageDelivery,
    projectSlug,
    questionState,
    reportActivity,
    requestAgentSettings,
    routingRequest,
    sessionId
  });


  // The session tab pulses only while the agent really works: never for a message
  // still being sent, a stop, a Save, or a turn whose observation was lost.
  watch(() => agentWorking.value, (busy) => {
    emit("busy-change", busy);
  }, { immediate: true });

  return {
    // Save and Update
    applyResolvedUpdate: saveWork.applyResolvedUpdate,
    cancelSaveWork: saveWork.cancelSaveWork,
    confirmSaveWork: saveWork.confirmSaveWork,
    dismissSaveWorkActivity: saveWork.dismissSaveWorkActivity,
    requestSaveWork: saveWork.requestSaveWork,
    resolvedUpdateReview: saveWork.resolvedUpdateReview,
    retrySaveWork: saveWork.retrySaveWork,
    reviewResolvedUpdate: saveWork.reviewResolvedUpdate,
    saveWorkActivityDismissed: saveWork.saveWorkActivityDismissed,
    saveWorkActivityIsUpdate: saveWork.saveWorkActivityIsUpdate,
    saveWorkActivityKey: saveWork.saveWorkActivityKey,
    saveWorkActivityLabel: saveWork.saveWorkActivityLabel,
    saveWorkCanResolveWithAi: saveWork.saveWorkCanResolveWithAi,
    saveWorkConfirmOpen: saveWork.saveWorkConfirmOpen,
    saveWorkConflictFailure: saveWork.saveWorkConflictFailure,
    saveWorkConnectedResults: saveWork.saveWorkConnectedResults,
    saveWorkNote: saveWork.saveWorkNote,
    saveWorkDisabled: saveWork.saveWorkDisabled,
    saveWorkError: saveWork.saveWorkError,
    saveWorkFailure: saveWork.saveWorkFailure,
    saveWorkHeaderAriaLabel: saveWork.saveWorkHeaderAriaLabel,
    saveWorkHeaderVisible: saveWork.saveWorkHeaderVisible,
    saveWorkOperation: saveWork.saveWorkOperation,
    saveWorkOperationActive: saveWork.saveWorkOperationActive,
    saveWorkOutput: saveWork.saveWorkOutput,
    saveWorkRequiresUpdate: saveWork.saveWorkRequiresUpdate,
    saveWorkRetryable: saveWork.saveWorkRetryable,
    saveWorkReview: saveWork.saveWorkReview,
    saveWorkSending: saveWork.saveWorkSending,
    saveWorkStage: saveWork.saveWorkStage,
    saveWorkStandInIdentity: saveWork.saveWorkStandInIdentity,
    saveWorkStatus: saveWork.saveWorkStatus,
    saveWorkTitle: saveWork.saveWorkTitle,
    saveWorkUnsaved: saveWork.saveWorkUnsaved,
    showSaveWorkActivity: saveWork.showSaveWorkActivity,
    updateBeforeSave: saveWork.updateBeforeSave,
    updateConflictRecovery: saveWork.updateConflictRecovery,
    updateWorkDisabled: saveWork.updateWorkDisabled,
    // Workspace preparation
    dismissWorkspaceSetupActivity: workspaceSetupActivity.dismissWorkspaceSetupActivity,
    retryWorkspaceSetup: workspaceSetupActivity.retryWorkspaceSetup,
    workspaceSetup: workspaceSetupActivity.workspaceSetup,
    workspaceSetupActionVisible: workspaceSetupActivity.workspaceSetupActionVisible,
    workspaceSetupActivityKey: workspaceSetupActivity.workspaceSetupActivityKey,
    workspaceSetupCurrentLabel: workspaceSetupActivity.workspaceSetupCurrentLabel,
    workspaceSetupDiagnostic: workspaceSetupActivity.workspaceSetupDiagnostic,
    workspaceSetupDismissed: workspaceSetupActivity.workspaceSetupDismissed,
    workspaceSetupError: workspaceSetupActivity.workspaceSetupError,
    workspaceSetupNeedsAttention: workspaceSetupActivity.workspaceSetupNeedsAttention,
    workspaceSetupOutput: workspaceSetupActivity.workspaceSetupOutput,
    workspaceSetupRetryDisabled: workspaceSetupActivity.workspaceSetupRetryDisabled,
    workspaceSetupRetrying: workspaceSetupActivity.workspaceSetupRetrying,
    workspaceSetupRunning: workspaceSetupActivity.workspaceSetupRunning,
    workspaceSetupStatus: workspaceSetupActivity.workspaceSetupStatus,
    workspaceSetupTitle: workspaceSetupActivity.workspaceSetupTitle,
    // The project side's tools
    dashboardRouteVisible: sessionToolPane.dashboardRouteVisible,
    dashboardSessionContext: sessionToolPane.dashboardSessionContext,
    dashboardShellVisible: sessionToolPane.dashboardShellVisible,
    databaseOpenRequest: sessionToolPane.databaseOpenRequest,
    openArchitecture: sessionToolPane.openArchitecture,
    openDashboard: sessionToolPane.openDashboard,
    openedFromArchitecture: sessionToolPane.openedFromArchitecture,
    openSourceEditorFile: sessionToolPane.openSourceEditorFile,
    openSubsystemTable: sessionToolPane.openSubsystemTable,
    rightPaneTab: sessionToolPane.rightPaneTab,
    rightPaneTabMounted: sessionToolPane.rightPaneTabMounted,
    selectSessionTool: sessionToolPane.selectSessionTool,
    sourceEditorOpenRequest: sessionToolPane.sourceEditorOpenRequest,
    sourceToolLoading: sessionToolPane.sourceToolLoading,
    systemRestoreRequest: sessionToolPane.systemRestoreRequest,
    // The chat transcript pane
    chatReloading: chatPane.chatReloading,
    chatTurns: chatPane.chatTurns,
    conversationLogVisible: chatPane.conversationLogVisible,
    conversationScrollKey: chatPane.conversationScrollKey,
    emptyConversationWelcome: chatPane.emptyConversationWelcome,
    loadMoreChatTurns: chatPane.loadMoreChatTurns,
    reloadChatPane: chatPane.reloadChatPane,
    // Message delivery
    cancelOptimisticMessage: delivery.cancelOptimisticMessage,
    contextFullFailure: delivery.contextFullFailure,
    conversationFollowLatestKey: delivery.conversationFollowLatestKey,
    editOptimisticMessage: delivery.editOptimisticMessage,
    resendOptimisticMessage: delivery.resendOptimisticMessage,
    retryContextFull: delivery.retryContextFull,
    sendLessonMessage: delivery.sendLessonMessage,
    submitComposerMessage: delivery.submitComposerMessage,
    // This view's own state and actions
    Vibe64OutputControls,
    assistantDirectAllowed,
    assistantFixAllowed,
    agentActive,
    reasoningActive,
    agentObservationLost,
    agentStopEnabled,
    agentStopVisible,
    answerChoices,
    composerHeldReason,
    prefillComposer,
    askAssistantAboutFile,
    attachPreviewDiagnostics,
    captureVisiblePreview,
    chatCollapsed,
    checkpointFailure,
    checkpointFailureReason,
    checkpointFailureVisible,
    dismissCheckpointFailure,
    approvalMode,
    composerKey,
    composerAttachments,
    composerAttachmentsEnabled,
    composerAttachmentsSupported,
    composerCanSubmit,
    composerDisabled,
    composerDraft,
    composerHint,
    composerPlaceholder,
    composerSending,
    routingRequest,
    routingBusy,
    composerSubmitAriaLabel,
    composerSubmitMode,
    composerSubmitTitle,
    dismissNumberedQuestions,
    interrupting,
    numberedQuestionSelectItems,
    numberedQuestions,
    openIntegrationRequest,
    runIntegrationRequest,
    showOpenedPage,
    previewAttachmentState,
    projectSlug,
    questionAnswers,
    repositoryOperationActive,
    requestAgentInterrupt,
    sessionId,
    sessionGithubActor,
    sessionGithubActorHeaderVisible,
    sessionSourceRoot,
    sessionToolbarVisible,
    selectedAnswerChoice,
    assistantDraftAvailable,
    structuredQuestionActive,
    backgroundWork,
    thinkingAnimated,
    thinkingLabel,
    thinkingVisible,
    agentWorking,
    assistantAccountMessage,
    assistantAccountUnavailable,
    connectionRecoveryVisible,
    updateComposerAttachments,
    updatePreviewAttachmentState
  };
}

/**
 * The `view` each part of Vibe64AutopilotView.vue receives: this composable's
 * state and actions, with the chat-wide members the component adds where it
 * builds the bag (its template refs, assistant access and own actions).
 * @typedef {ReturnType<typeof useVibe64AutopilotView> & Record<string, any>} Vibe64AutopilotViewParts
 */

export {
  emptyConversationWelcomeText,
  agentConnectionThinkingLabel,
  useVibe64AutopilotView
};
