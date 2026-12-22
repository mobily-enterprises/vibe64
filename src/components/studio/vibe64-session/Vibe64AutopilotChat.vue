<template>
  <Vibe64ConversationLog
    ref="conversationView"
    :voice-runtime="props.active && !props.sessionSelectionArchived ? props.conversationRuntime : null"
    :working="agentWorking"
    :integration-action-pending="props.conversationLog?.integrationActionPending"
    :integration-connections="props.conversationLog?.integrationConnections"
    :integration-action-error="props.conversationLog?.integrationActionError"
    :integration-requests-enabled="props.active && !props.sessionSelectionArchived"
    :session-id="sessionId"
    :assistant-label="conversationAssistantLabel"
    class="studio-autopilot__conversation"
    :error="props.conversationLog?.error"
    :error-reloadable="props.conversationLog?.errorReloadable"
    :follow-latest-key="conversationFollowLatestKey"
    :has-more-before="props.conversationLog?.hasMoreBefore"
    :loading="props.conversationLog?.loading"
    :loading-more="props.conversationLog?.loadingMore"
    :load-more-error="props.conversationLog?.loadMoreError"
    :reloading="chatReloading"
    :scroll-key="conversationScrollKey"
    :turns="chatTurnsWithPlan"
    :visible="conversationLogVisible && !chatCollapsed && !temporaryAiWorkspace?.visible"
    :welcome-message="emptyConversationWelcome"
    @cancel-turn="cancelOptimisticMessage"
    @edit-turn="editOptimisticMessage"
    @load-more="loadMoreChatTurns"
    @open-plan-history="workPlanViewer?.showPlan('history')"
    @retry-master-pass-record="retryMasterPassRecord"
    @open-integration="openIntegrationRequest"
    @open-page="showOpenedPage"
    @integration-action="runIntegrationRequest"
    @resend-turn="resendOptimisticMessage"
    @reload="reloadChatPane"
  >
    <template #hints-overlay>
      <!-- What the turn runs in the background, in a panel over the chat just above the message box and its voice
           controls, which the running figure icon beside the tests icon opens and closes; the working line keeps its
           one line. -->
      <Vibe64BackgroundTasksPanel :id="backgroundTasksPanelId" :state="backgroundItems" :button-id="backgroundTasksButtonId" />
    </template>
    <template #hints>
      <AssistantComposerSupport
        :activity="{ label: composerAssistantLabel, animated: composerActivityAnimated }"
        :loading="!composerAssistantLabel && promptHintsVisible && promptHintsLoading"
        :status-id="thinkingStatusId"
        :suggestions="!composerAssistantLabel && promptHintsVisible ? promptHintSuggestions : []"
        @dismiss="dismissPromptHintsAndFocus"
        @focusout="handlePromptHintsFocusOut"
        @preview="previewPromptHint"
        @select="selectPromptHint"
      >
        <template v-if="reasoningActive && composerAssistantLabel === 'Assistant is working...'" #activity>
          <v-icon icon="$circleFilled" size="7" color="primary" />
          <span>Assistant is working<span class="studio-autopilot__reasoning-dots" aria-hidden="true"><span class="studio-autopilot__reasoning-dot">.</span><span class="studio-autopilot__reasoning-dot">.</span><span class="studio-autopilot__reasoning-dot">.</span></span></span>
        </template>
      </AssistantComposerSupport>
    </template>
    <template #composer="{ composerBlocked, setVoiceFeedbackTarget }">
      <div
        class="studio-autopilot__composer"
        data-vibe64-guide="chat"
        @focusout="handleComposerRegionFocusOut"
      >
        <Vibe64MainChatApprovals
          ref="approvalsPanel"
          :approvals="mainChatApprovals"
          :phone="phoneLayout"
          @show-in-chat="showApprovedMessage"
        />
        <!-- A host's questions about the problems raised here, until the person answers them. -->
        <Vibe64ProblemConsents
          v-if="props.session?.sessionId && readRefOrGetterValue(props.sessionsApiPath) && !props.sessionSelectionArchived"
          :session="props.session"
          :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
          @changed="props.refreshSessionData()"
        />
        <!-- The private values the session's AI asks for, until the person gives or declines each. -->
        <Vibe64SecretQuestions
          v-if="props.session?.sessionId && readRefOrGetterValue(props.sessionsApiPath) && !props.sessionSelectionArchived"
          :session="props.session"
          :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
          @changed="props.refreshSessionData()"
        />
        <!-- A host's view of this session's running checks; public Vibe64 provides none. Its icon goes beside the plan
             line's actions while a next step shows, else in the message box's icon row, after the chat mode button. -->
        <component
          :is="sessionChecks"
          v-if="sessionChecks && props.session?.sessionId && !props.sessionSelectionArchived"
          :project-slug="projectSlug"
          :session-id="sessionId"
          :icon-target="'#' + (nextStep ? checksPlanHostId : checksComposerHostId)"
        />
        <Vibe64NextStep
          :step="nextStep"
          :checks-host-id="sessionChecks ? checksPlanHostId : ''"
          :request="routingRequest"
          :active="props.active && conversationLogVisible"
          :action-error="routingActionError"
          :stopping="nextStepStopping || interrupting"
          :pending-action="routingActionSending"
          @primary="sendRoutingAction"
          @secondary="pressNextStepSecondary"
        >
          <!-- Right of the host's tests icon on the plan line, in its place where there is none; its place is kept while
               the turn works, so the actions after it never slide. -->
          <template v-if="backgroundTasksPlaced" #background-tasks>
            <Vibe64BackgroundTasksButton :state="backgroundItems" :panel-id="backgroundTasksPanelId" :button-id="backgroundTasksButtonId" />
          </template>
        </Vibe64NextStep>
        <div v-if="composerHeldReason" :id="composerHeldReasonId" class="text-body-small mb-1 px-2" role="status" data-testid="vibe64-composer-held">{{ composerHeldReason }}</div>
        <Vibe64PassSuggestion v-if="passSuggestionVisible" :passes="passes" :pass="passes.recommendation.value" />
        <Vibe64AutopilotPromptTextarea
          ref="composerInput"
          :key="composerKey"
          :saved-attachments="composerAttachments"
          v-model="composerDraft"
          aria-label="Message AI assistant"
          :attachments-enabled="composerAttachmentsEnabled"
          :described-by="composerDescribedBy"
          :disabled="composerDisabled"
          density="compact"
          :placeholder="composerPromptHintPlaceholder"
          :placeholder-affects-height="!composerPromptHintPreview"
          :rows="1"
          :session-id="sessionId"
          :submit-enabled="composerCanSubmit && !composerBlocked"
          tab-to-submit
          @attachment-state-change="updateComposerAttachmentState"
          @attachments-change="updateComposerAttachments"
          @blur="handleComposerBlur"
          @escape="dismissPromptHints"
          @focus="focusPromptHints"
          @input-activity="noteTypingActivity"
          @submit="sendComposerMessage"
          @tab-to-submit="focusComposerSendButton"
        >
          <template #input-start>
            <AssistantQuestionInputs
              v-model:answers="questionAnswers" v-model:choice="selectedAnswerChoice"
              :questions="numberedQuestions" :select-items="numberedQuestionSelectItems" :choices="answerChoices"
              @dismiss="dismissNumberedQuestions"
            />
          </template>
          <template #footer="{ attachmentState }">
            <div class="studio-autopilot__composer-actions">
              <Vibe64ChatModeControls
                v-if="!props.sessionSelectionArchived" :session="props.session" :sessions-api-path="props.sessionsApiPath"
                :goal="readRefOrGetterValue(props.conversationRuntime?.goalState)?.goal" :purposes="assistantPurposes" :disabled="sourceOperationsSuspended" :active="agentActive" :can-configure="assistantCanConfigureRouting"
                :connecting="['initializing', 'reconciling'].includes(props.agentConnectionStatus)"
                :loading="assistantAccessLoading" :load-error="assistantAccessError" @reload="reloadAssistantAccess"
                @saved="reloadAssistantAccess"
                @custom="composerSettingsButton = $event; composerSettingsOpen = true"
              >
                <template #default>
                  <div
                    v-if="composerAccessHint"
                    class="studio-autopilot__settings-access"
                  >
                    <div class="text-body-small" role="status">{{ composerAccessHint }}</div>
                  </div>
                </template>
              </Vibe64ChatModeControls>
              <!-- Where the host's session-checks icon goes when no next step shows: after the chat mode button, before
                   Add to message. -->
              <span v-if="sessionChecks && !nextStep" :id="checksComposerHostId" class="studio-autopilot__composer-checks" />
              <!-- While the AI has background tasks: right of the tests icon, or in its place where there is none; its place
                   is kept while the turn works, so the icons after it never slide. -->
              <Vibe64BackgroundTasksButton
                v-if="!nextStep && backgroundTasksPlaced"
                :state="backgroundItems" :panel-id="backgroundTasksPanelId" :button-id="backgroundTasksButtonId"
              />
              <v-menu eager location="top start" :close-on-content-click="false">
                <template #activator="{ props: menuProps }">
                  <v-btn
                    v-bind="menuProps" aria-label="Add to message" title="Add to message"
                    icon="$add" size="small" variant="text" class="studio-autopilot__composer-action"
                  />
                </template>
                <v-card class="studio-autopilot__composer-menu pa-2" aria-label="Add to message">
                  <v-btn
                    v-if="composerAttachmentsSupported"
                    aria-label="Attach files"
                    class="studio-autopilot__composer-action justify-start"
                    :disabled="!composerAttachmentsEnabled || !attachmentState.canAddFiles"
                    prepend-icon="$attachFile"
                    size="small"
                    title="Attach files"
                    type="button"
                    variant="text"
                    @click="composerInput?.openFilePicker()"
                  >
                    Attach files
                  </v-btn>
                  <v-btn
                    v-if="composerAttachmentsSupported && previewAttachmentState.captureAvailable"
                    aria-label="Attach visible preview"
                    class="studio-autopilot__composer-action justify-start"
                    :aria-busy="previewAttachmentState.captureBusy ? 'true' : undefined"
                    :disabled="!composerAttachmentsEnabled || !attachmentState.canAddFiles || previewAttachmentState.captureBusy"
                    prepend-icon="$preview"
                    size="small"
                    title="Attach visible preview"
                    type="button"
                    variant="text"
                    @click="captureVisiblePreview"
                  >
                    Attach visible preview
                  </v-btn>
                  <v-btn
                    v-if="composerAttachmentsSupported && previewAttachmentState.diagnosticsAvailable"
                    aria-label="Attach console & network"
                    class="studio-autopilot__composer-action justify-start"
                    :aria-busy="previewAttachmentState.diagnosticsBusy ? 'true' : undefined"
                    :disabled="!composerAttachmentsEnabled || !attachmentState.canAddFiles || previewAttachmentState.diagnosticsBusy"
                    prepend-icon="$lan"
                    size="small"
                    title="Attach console and network diagnostics"
                    type="button"
                    variant="text"
                    @click="attachPreviewDiagnostics"
                  >
                    Attach console &amp; network
                  </v-btn>
                </v-card>
              </v-menu>
              <Vibe64StarredMenu :bookmarks="fileBookmarks" :project-slug="projectSlug" @open-file="openSourceEditorFile" @open-page="showOpenedPage" />
              <Vibe64PassesMenu
                v-if="passesAvailable" :passes="passes" :blocked-reason="passesBlockedReason"
              />
              <Vibe64AgentPlanUsage
                :active="props.active && !props.sessionSelectionArchived"
                :session="props.session"
                :conversation-runtime="props.conversationRuntime"
                :sessions-api-path="props.sessionsApiPath"
              />
              <Vibe64WorkPlan ref="workPlanViewer" :session="props.session" :sessions-api-path="props.sessionsApiPath" :active="props.active && conversationLogVisible" :busy="agentActive" :can-change-queue="mainChatApprovals.canChangeQueue" />
              <Vibe64SessionAssistantMenu
                v-model="composerSettingsOpen"
                :target="composerSettingsButton"
                :can-configure="assistantCanConfigureRouting"
                :changes-disabled="sourceOperationsSuspended"
                :session="props.session"
                :sessions-api-path="props.sessionsApiPath"
                @saved="props.refreshSessionData(); reloadAssistantAccess()"
              />
              <v-btn
                v-if="approvalMode" ref="composerSendButton"
                class="studio-autopilot__approval-send"
                color="primary" variant="flat" size="small"
                :aria-label="composerSubmitAriaLabel" :title="composerSubmitTitle"
                :disabled="!composerCanSubmit || composerBlocked"
                :loading="composerSubmitMode === 'approval-sending'"
                append-icon="$send"
                @click="sendComposerMessage"
              >
                Send for approval
              </v-btn>
              <Vibe64ComposerDelivery
                v-else ref="composerSendButton"
                :stop-visible="agentStopVisible" :stop-enabled="agentStopEnabled" :stopping="interrupting"
                :can-submit="composerCanSubmit && !composerBlocked && attachmentState.canSubmit"
                :sending="composerSending" :submit-mode="composerSubmitMode"
                :submit-aria-label="composerSubmitAriaLabel" :submit-title="composerSubmitTitle"
                @stop="requestAgentInterrupt" @submit="sendComposerMessage"
              />
            </div>
            <div :ref="setVoiceFeedbackTarget" class="studio-autopilot__voice-feedback" />
          </template>
        </Vibe64AutopilotPromptTextarea>
      </div>
    </template>
  </Vibe64ConversationLog>

  <Vibe64TemporaryAiWorkspace
    ref="temporaryAiWorkspace"
    :active="props.active && !chatCollapsed"
    :session-selected="props.active"
    :assistant-selection="props.session?.assistantSelection"
    :assistant-ready="Boolean(sessionId) && !props.sessionSelectionArchived"
    :connection-unavailable="connectionRecoveryVisible"
    :can-configure-routing="assistantCanConfigureRouting"
    :preview-attachment-state="previewAttachmentState"
    :project-slug="projectSlug"
    :session-id="sessionId"
    :main-has-messages="chatTurns.length > 0"
    :sessions-api-path="props.sessionsApiPath"
    :repository-busy="saveWorkOperationActive || saveWorkSending"
    :open-file="openWorkingFile"
    :send-lesson-message="sendLessonMessage"
    @select-main-chat="showMainChat"
  />
</template>

<script setup>
import { assistantGoalIsActive, assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantNextStep } from "@local/vibe64-terminals/shared/assistantNextStep";
import { workPlanBackgroundWork, workPlanStatusLine } from "@local/vibe64-terminals/shared/assistantWorkPlan";
import { vibe64AssistantSelectionLabel } from "@local/vibe64-runtime/shared";
import { computed, inject, nextTick, onScopeDispose, ref, useId, watch } from "vue";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import Vibe64AgentPlanUsage from "@/components/studio/vibe64-session/Vibe64AgentPlanUsage.vue";
import Vibe64BackgroundTasksButton from "./Vibe64BackgroundTasksButton.vue";
import Vibe64BackgroundTasksPanel from "./Vibe64BackgroundTasksPanel.vue";
import Vibe64NextStep from "./Vibe64NextStep.vue";
import Vibe64ProblemConsents from "./Vibe64ProblemConsents.vue";
import Vibe64SecretQuestions from "./Vibe64SecretQuestions.vue";
import Vibe64WorkPlan from "./Vibe64WorkPlan.vue";
import Vibe64ChatModeControls from "./Vibe64ChatModeControls.vue";
import Vibe64SessionAssistantMenu from "@/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue";
import Vibe64StarredMenu from "@/components/studio/vibe64-session/Vibe64StarredMenu.vue";
import Vibe64PassesMenu from "./Vibe64PassesMenu.vue";
import Vibe64PassSuggestion from "./Vibe64PassSuggestion.vue";
import Vibe64AutopilotPromptTextarea from "@/components/studio/vibe64-session/Vibe64AutopilotPromptTextarea.vue";
import { AssistantQuestionInputs, AssistantComposerSupport } from "@jskit-ai/assistant-core/client/conversation";
import Vibe64ConversationLog from "@/components/studio/vibe64-session/Vibe64ConversationLog.vue";
import Vibe64ComposerDelivery from "./Vibe64ComposerDelivery.vue";
import Vibe64MainChatApprovals from "./Vibe64MainChatApprovals.vue";
import Vibe64TemporaryAiWorkspace from "@/components/studio/vibe64-session/Vibe64TemporaryAiWorkspace.vue";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import { vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY } from "@/lib/vibe64SessionChecks.js";
import { chatTurnsWithPlanState } from "@/lib/vibe64ChatDelivery.js";
import { useVibe64MainChatPromptHints } from "@/composables/useVibe64MainChatPromptHints.js";
import { useVibe64Passes } from "@/composables/useVibe64Passes.js";
import { backgroundItemsOnWorkingLine, useVibe64BackgroundItems } from "@/composables/useVibe64BackgroundItems.js";
import {
  useVibe64SessionTypingPresence
} from "@/composables/useVibe64SessionTypingPresence.js";

// Main chat and its composer, with the temporary AI conversations that can
// take its place.
const { view } = defineProps({
  // The Autopilot view's state and actions. It is never replaced, so its
  // members are read once.
  view: { type: Object, required: true }
});
/** @type {import("@/composables/useVibe64AutopilotView.js").Vibe64AutopilotViewParts} */
const {
  agentActive, agentObservationLost, agentStopEnabled, agentStopVisible, agentWorking, answerChoices, composerHeldReason,
  approvalMode, assistantAccessError, assistantAccessLoading, assistantCanConfigureRouting, backgroundWork,
  assistantPurposes, assistantRestrictionMessage, attachPreviewDiagnostics, cancelOptimisticMessage,
  captureVisiblePreview, chatCollapsed, chatReloading, chatTurns, composerAttachments,
  composerAttachmentsEnabled, composerAttachmentsSupported, composerCanSubmit, composerDisabled,
  composerDraft, composerHint, composerInput, composerKey, composerSending, composerSubmitAriaLabel,
  composerSubmitMode, composerSubmitTitle, connectionRecoveryVisible, conversationFollowLatestKey,
  conversationLogVisible, conversationScrollKey, dismissNumberedQuestions, editOptimisticMessage,
  emptyConversationWelcome, fileBookmarks, interrupting, loadMoreChatTurns, mainChat, mainChatApprovals,
  numberedQuestions, numberedQuestionSelectItems, openIntegrationRequest, openSourceEditorFile,
  openWorkingFile, phoneLayout, previewAttachmentState, projectSlug, props, questionAnswers,
  reasoningActive, reloadAssistantAccess, reloadChatPane, requestAgentInterrupt, resendOptimisticMessage,
  routingRequest, runIntegrationRequest, saveWorkOperationActive, saveWorkSending, selectedAnswerChoice,
  sendLessonMessage, sessionId, showOpenedPage, sourceOperationsSuspended, submitComposerMessage: submitDraft,
  temporaryAiWorkspace, testApproval, thinkingAnimated, thinkingLabel, thinkingVisible, updateComposerAttachments
} = view;
/** @type {import("vue").Component} */
const providedSessionChecks = inject(VIBE64_SESSION_CHECKS_KEY, NO_SESSION_CHECKS);
// The host's running-checks component, or null where public Vibe64 runs alone.
const sessionChecks = providedSessionChecks === NO_SESSION_CHECKS ? null : providedSessionChecks;
const conversationView = ref(null);
const composerSendButton = ref(null);
const composerSettingsOpen = ref(false);
const composerSettingsButton = ref(null);
const workPlanViewer = ref(null);
const routingActionSending = ref("");
const nextStepStopping = ref(false);
// A refused workflow action is the person's own command refused: the shell's action feedback shows it in the snackbar,
// and the notice keeps it beside the control, until the person acts again or the saved request really moves on.
const routingFeedback = useUiFeedback({ source: "vibe64.chat.workflow-action", errorChannel: "snackbar", dedupeWindowMs: 0 });
const routingActionError = computed(() => routingFeedback.messageType.value === "error" ? routingFeedback.message.value : "");
// What holds the chat's workflow actions: the assistant's turn, the person's message being sent, or their spoken one.
const chatHold = computed(() => {
  if (agentActive.value) return "turn";
  if (composerSending.value) return "message";
  return conversationView.value?.composerBlocked ? "voice" : "";
});
const routingMode = computed(() => assistantRoutingFromMetadata(props.session?.metadata)?.mode || "");
const thinkingStatusId = `studio-autopilot-thinking-${useId()}`;
const composerHeldReasonId = `studio-autopilot-held-${useId()}`;
// Where the host's session-checks icon goes: beside the plan line's actions, or after the message box's chat mode button.
const checksPlanHostId = `studio-autopilot-checks-plan-${useId()}`;
const checksComposerHostId = `studio-autopilot-checks-composer-${useId()}`;
// The background tasks panel, and the icon that opens it, where focus goes back as the person closes it.
const backgroundTasksPanelId = `studio-autopilot-background-tasks-${useId()}`;
const backgroundTasksButtonId = `studio-autopilot-background-tasks-icon-${useId()}`;
const composerAttachmentState = ref({
  count: 0,
  hasUnresolved: false,
  uploading: false
});
const {
  blur: stopTypingOnBlur,
  noteInputActivity: noteTypingActivity,
  submit: stopTypingOnSubmit,
  typingLabel
} = useVibe64SessionTypingPresence({
  active: computed(() => props.active && !props.sessionSelectionArchived),
  projectSlug,
  sessionId,
  sessionsApiPath: computed(() => readRefOrGetterValue(props.sessionsApiPath))
});
const composerAccessHint = computed(() => assistantRestrictionMessage.value || composerHint.value);
// Passes run on the owner's Main chat; a team member's messages wait for approval, so they get none.
const passesAvailable = computed(() => props.active && !props.sessionSelectionArchived && !approvalMode.value);
const passesBlockedReason = computed(() => {
  if (agentActive.value || composerSending.value) return "A pass starts when the AI is idle. Wait for the current turn to finish, or stop it.";
  return assistantGoalIsActive(readRefOrGetterValue(props.conversationRuntime?.goalState)?.goal)
    ? "A pass can't start during a goal. Continue it above the message box, or cancel it in Goal, first." : "";
});
const passes = useVibe64Passes({
  session: () => props.session,
  sessionsApiPath: computed(() => readRefOrGetterValue(props.sessionsApiPath)),
  enabled: passesAvailable,
  idle: () => !agentActive.value,
  send: (input) => props.sendAgentMessage(input)
});
const chatGoal = computed(() => readRefOrGetterValue(props.conversationRuntime?.goalState)?.goal || null);
// The one next step above the message box: what waits or runs, and the one action that continues it (assistantNextStep).
// It reads the saved request, the open plan's step (with its state) and whether the person may pause, resume or
// implement the plan now (the owner's Main chat, a lesson's and Fix it with AI's too, with no goal holding it: 7 Dec
// 2026, a lesson's plan had no way on); the chat's goal; whether a turn runs or its progress was lost; what holds
// the chat; and the plan its queue starts next, which the plan's line names ("Next: <title>").
const nextStep = computed(() => {
  const step = workPlanViewer.value?.step || null;
  return assistantNextStep({
    request: routingRequest.value,
    step,
    planControls: passesAvailable.value && !assistantGoalIsActive(chatGoal.value),
    goal: chatGoal.value,
    goalNeedsRole: routingMode.value === "auto",
    running: agentActive.value,
    observationLost: agentObservationLost.value && !agentActive.value,
    questions: agentActive.value ? 0 : numberedQuestions.value.length,
    busy: chatHold.value,
    pendingAction: routingActionSending.value,
    mode: routingMode.value,
    selection: props.session?.assistantSelection,
    freshness: workPlanViewer.value?.freshness || null,
    next: workPlanViewer.value?.nextQueued || null
  });
});
// What the plan waits on in the background ("the full test suite, part 2 of 9"): the working line above the message box
// says so while it runs with no AI turn, in the one wording for background work (useVibe64AutopilotView).
watch(() => workPlanBackgroundWork(workPlanViewer.value?.step || null), (detail) => { backgroundWork.value = detail; }, { immediate: true });
onScopeDispose(() => { backgroundWork.value = ""; });
// The newest Workflow details say where a running, waiting or paused plan is now, in the plan bar's own words, and which
// queued plan starts next ("Next: <title>").
const chatTurnsWithPlan = computed(() => {
  const step = workPlanViewer.value?.step || null;
  return chatTurnsWithPlanState(chatTurns.value, workPlanStatusLine(step?.planState ? step : null,
    { request: routingRequest.value, next: workPlanViewer.value?.nextQueued || null }));
});
// A pass is suggested only while the chat is idle and empty: no turn, background work, goal or draft in the way.
const passSuggestionVisible = computed(() => passesAvailable.value && conversationLogVisible.value && !passesBlockedReason.value &&
  !backgroundWork.value && !composerDraft.value.trim() && Boolean(passes.recommendation.value));
const composerAssistantLabel = computed(() => {
  if (testApproval.value?.state === "waiting") return "Waiting for memory approval";
  if (!thinkingVisible.value) return typingLabel.value;
  if (props.conversationLog?.error) return "";
  return assistantRestrictionMessage.value || thinkingLabel.value;
});
// The label pulses only while work is in progress; waiting, approval, restriction, typing and status labels stay still.
const composerActivityAnimated = computed(() => testApproval.value?.state !== "waiting" && thinkingVisible.value &&
  !props.conversationLog?.error && !assistantRestrictionMessage.value && thinkingAnimated.value);
// What the turn runs in the background (public #64): the running-figure icon and its panel show while the working line
// speaks for the turn (no restriction, approval or error label in its place), each item with its own Stop beside the
// turn's.
const agentTurn = computed(() => props.session?.agentSession?.turn || {});
const backgroundItems = useVibe64BackgroundItems({
  active: () => backgroundItemsOnWorkingLine({ active: agentActive.value, observationLost: agentObservationLost.value,
    reconnecting: connectionRecoveryVisible.value, phase: agentTurn.value.phase }) &&
    composerAssistantLabel.value === thinkingLabel.value,
  items: () => agentTurn.value.backgroundItems,
  count: () => agentTurn.value.backgroundTasks,
  unknown: () => agentTurn.value.backgroundItemsUnknown === true,
  stop: (itemId) => props.conversationRuntime.stopBackgroundItem(itemId)
});
// The icon's place: kept, unseen, for the whole of a working turn, so it appears and goes without moving the icons
// after it; shown while the turn has background tasks.
const backgroundTasksPlaced = computed(() => backgroundItems.visible || agentActive.value);
function showApprovedMessage(entry) {
  mainChat.value?.querySelector(`.vibe64-conversation-log [data-approval-id="${CSS.escape(entry.id)}"]`)
    ?.scrollIntoView({ block: "center", behavior: "smooth" });
}
// Each part is compared on its own: every read of the session brings the saved request back as a new object, so the
// same request read again is no change (28 Nov 2026: a refused Continue implementation vanished as the read after it
// landed, when one getter returned a new array of the four each time).
watch([() => routingRequest.value?.messageId, () => routingRequest.value?.stage, () => routingRequest.value?.status,
  () => routingRequest.value?.delivery], () => routingFeedback.success());
/**
 * The next step's action: Implement plan, Check delivery, Continue (the goal's, or "Continue." after lost progress), or
 * the plan's Pause, Resume and Retry. A request never waits for a Continue of its own (10 Dec 2026); a plan waiting for
 * the person goes on with Retry, which is the server's Resume of a waiting plan (21 Dec 2026), or their next message.
 * @param {"implement" | "check" | "goal" | "lost" | "pause" | "resume" | "retry"} action
 */
async function sendRoutingAction(action) {
  const request = routingRequest.value;
  // Implement plan at a half-built plan with no request of its own reads the plan viewer's revision.
  const free = ["goal", "lost", "pause", "resume", "retry"].includes(action) || action === "implement" && workPlanViewer.value?.revision;
  if (routingActionSending.value || !request && !free) return;
  routingActionSending.value = action;
  routingFeedback.success();
  try {
    let result;
    if (action === "goal") {
      result = await props.conversationRuntime.changeGoal("resume");
      if (result === false) throw new Error(readRefOrGetterValue(props.conversationRuntime.goalState)?.error || "The goal did not continue.");
    } else if (["pause", "resume", "retry"].includes(action)) {
      // The plan's own actions, the person's flag: Pause holds it once what runs finishes; Resume turns it back on, and
      // on a waiting plan (Retry) goes on with its next step.
      if (!await (action === "pause" ? passes.planPause() : passes.planResume())) {
        throw new Error(passes.error.value || `The plan could not be ${{ pause: "paused", resume: "resumed", retry: "retried" }[action]}.`);
      }
    } else if (action === "lost") {
      await continueConversation();
    } else if (action === "implement") {
      // The current plan, as the plan viewer read it, else the one the request worked from: a reply since the plan was
      // made keeps none (7 Dec 2026: Implement plan threw reading a field the simple plan machine removed).
      result = await props.sendAgentMessage({ message: "Implement the saved plan. I authorize implementation within its agreed scope.",
        planRevision: workPlanViewer.value?.revision || request?.workPlan?.revision, submissionKind: "send" });
    } else {
      // Check delivery: the AI's receipt decides, so the step is never sent twice.
      result = await props.conversationRuntime.continueWorkflow(request);
    }
    if (result === false || result?.ok === false) {
      throw new Error(result?.error || "The workflow action did not start. Check the conversation and try again.");
    }
    return result;
  }
  catch (error) { routingFeedback.error(error, "The workflow action did not start."); return false; }
  finally { routingActionSending.value = ""; }
}
/** The next step's other action: Stop, View plan, or a waiting plan's Pause. */
async function pressNextStepSecondary(kind) {
  if (kind === "view-plan") workPlanViewer.value?.showPlan("current");
  else if (kind === "pause") await sendRoutingAction(kind);
  else await stopNextStep();
}
const STOP_REFUSED = "It did not stop. Try Stop again.";
/**
 * The chat's Retry on an ended Master pass whose record in its passes Genesis failed to make: the server records it
 * again and the chat says what was recorded; a refusal shows beside the chat.
 */
async function retryMasterPassRecord() {
  const path = vibe64SessionPath(readRefOrGetterValue(props.sessionsApiPath), sessionId.value, "/master-pass/record-retry");
  try {
    const result = await getHttpWebClient().request(path, { method: "POST", body: {} });
    if (result?.ok === false) throw new Error(result.error || "The Master pass could not be recorded.");
    routingFeedback.success();
  } catch (error) {
    routingFeedback.error(error, error.message);
  }
}
/**
 * The next step's Stop: while an answer runs, the composer's own Stop (requestAgentInterrupt), which stops it and what
 * would start after it; otherwise the stop the waiting work's Stop has always used. Both are the server's one Stop.
 * Refused, it says so beside the step, as the step's other refused actions do.
 */
async function stopNextStep() {
  if (nextStepStopping.value) return;
  const stoppingSession = sessionId.value;
  nextStepStopping.value = true;
  routingFeedback.success();
  try {
    const stopped = agentStopEnabled.value ? await requestAgentInterrupt() : await props.interruptAgentTurn({ reason: "skip-review" });
    if (stopped === false && sessionId.value === stoppingSession) routingFeedback.error(new Error(STOP_REFUSED), STOP_REFUSED);
  } finally {
    nextStepStopping.value = false;
  }
}
const conversationAssistantLabel = computed(() => props.session?.assistantSelection
  ? vibe64AssistantSelectionLabel(props.session.assistantSelection) : "Assistant");

const {
  blurPromptHints, composerPromptHintPlaceholder, composerPromptHintPreview, dismissPromptHints, focusPromptHints,
  previewPromptHint, promptHintSuggestions, promptHintsLoading, promptHintsVisible, selectPromptHint
} = useVibe64MainChatPromptHints(view, {
  composerAttachmentState, onSelect: applyPromptHint,
  // Hints wait while the next step asks for an action, so nothing comes between the conversation and that step.
  held: computed(() => Boolean(nextStep.value?.primary || nextStep.value?.secondary))
});
const composerSupportStatusVisible = computed(() => Boolean(
  composerAssistantLabel.value || promptHintsVisible.value
));
// The message box is described by the assistant's working status and, when Send can't take the draft, why.
const composerDescribedBy = computed(() => [composerSupportStatusVisible.value ? thinkingStatusId : "",
  composerHeldReason.value ? composerHeldReasonId : ""].filter(Boolean).join(" "));

async function sendComposerMessage() {
  if (conversationView.value?.composerBlocked || composerInput.value?.attachmentsCanSubmit() === false) {
    return false;
  }
  stopTypingOnSubmit();
  return submitDraft();
}

async function continueConversation() {
  composerInput.value?.focus();
  if (composerDraft.value.trim() || composerAttachments.value.length) return;
  composerDraft.value = "Continue.";
  await nextTick();
  if (composerCanSubmit.value) await sendComposerMessage();
}

// The send button is Vuetify's button while messages wait for approval, and the delivery footer otherwise.
function focusComposerSendButton() {
  if (approvalMode.value) {
    composerSendButton.value?.$el.focus();
    return;
  }
  composerSendButton.value?.focus();
}

function updateComposerAttachmentState(state) {
  composerAttachmentState.value = {
    count: Number(state.count || 0),
    hasUnresolved: state.hasUnresolved === true,
    uploading: state.uploading === true
  };
}

function focusTargetInside(target, selector) {
  return Boolean(target?.closest(selector));
}

function handleComposerBlur(event) {
  stopTypingOnBlur();
  if (focusTargetInside(
    event.relatedTarget,
    "[data-assistant-composer-support], .studio-autopilot__composer"
  )) {
    return;
  }
  blurPromptHints();
}

function handleComposerRegionFocusOut(event) {
  if (
    event.currentTarget.contains(event.relatedTarget) ||
    focusTargetInside(event.relatedTarget, "[data-assistant-composer-support]")
  ) {
    return;
  }
  blurPromptHints();
}

function handlePromptHintsFocusOut(event) {
  if (
    event.currentTarget.contains(event.relatedTarget) ||
    focusTargetInside(event.relatedTarget, ".studio-autopilot-prompt-textarea")
  ) {
    return;
  }
  blurPromptHints();
}

function dismissPromptHintsAndFocus() {
  composerInput.value?.focus({ preventScroll: true });
  dismissPromptHints();
}

function applyPromptHint(text = "") {
  const suggestion = String(text || "").trim();
  if (!suggestion) {
    return false;
  }
  if (composerDraft.value !== suggestion) {
    composerInput.value?.preserveHeightForNextModelValue();
    composerDraft.value = suggestion;
  }
  void nextTick(() => {
    composerInput.value?.focus({ preventScroll: true });
  });
  return true;
}

async function showMainChat() {
  temporaryAiWorkspace.value?.closeWorkspace();
  await nextTick();
  mainChat.value?.focus({ preventScroll: true });
}
</script>

<style scoped>
/* One, two, then three dots: the second and third appear in turn, each on a layer of its own, inside a small
   paint-contained wrapper. */
.studio-autopilot__reasoning-dots {
  contain: paint;
  display: inline-block;
}
.studio-autopilot__reasoning-dot {
  animation: reasoning-dot 1.5s step-end infinite;
  display: inline-block;
  opacity: 0;
  will-change: opacity;
}
.studio-autopilot__reasoning-dot:first-child { animation: none; opacity: 1; will-change: auto; }
.studio-autopilot__reasoning-dot:last-child { animation-name: reasoning-dot-last; }
@keyframes reasoning-dot {
  0% { opacity: 0; }
  33.333% { opacity: 1; }
}
@keyframes reasoning-dot-last {
  0% { opacity: 0; }
  66.666% { opacity: 1; }
}
/* JSKIT's assistant mark pulses its opacity and scale; it gets its own layer and keeps its paint to itself. */
:deep(.assistant-composer-support__assistant-mark) {
  contain: paint;
  will-change: opacity, transform;
}
@media (prefers-reduced-motion: reduce) {
  .studio-autopilot__reasoning-dot,
  .studio-autopilot__reasoning-dot:last-child { animation: none; opacity: 1; }
}
.studio-autopilot__conversation {
  grid-row: 3;
  min-height: 0;
  min-width: 0;
}

.studio-autopilot__composer {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  box-sizing: border-box;
  flex: 0 0 auto;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  padding: 4px;
  width: 100%;
}

.studio-autopilot__composer-actions {
  align-items: center;
  display: flex;
  gap: 0.25rem;
  min-width: 0;
}

.studio-autopilot__composer-actions {
  column-gap: clamp(0rem, calc(4% - 1.25rem), 0.5rem);
  width: 100%;
}

.studio-autopilot__composer-checks {
  align-items: center;
  display: inline-flex;
}

.studio-autopilot__approval-send {
  flex-shrink: 0;
  margin-inline-start: auto;
}

.studio-autopilot__settings-access {
  grid-column: 1 / -1;
}

.studio-autopilot__composer-action {
  flex-shrink: 0;
}

.studio-autopilot__assistant-button {
  position: relative;
  display: flex;
  align-items: center;
}

.studio-autopilot__assistant-button-label {
  position: absolute;
  z-index: 1;
  top: 100%;
  left: 50%;
  transform: translateX(max(-50%, -2.5rem));
  padding: 0 4px;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.25);
  border-radius: 3px;
  background: rgb(var(--v-theme-surface-light));
  color: rgb(var(--v-theme-on-surface));
  white-space: nowrap;
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0;
  line-height: 11px;
  text-transform: none;
}

@container studio-chat-pane (max-width: 32rem) {
  .studio-autopilot__composer-actions {
    gap: 0;
  }

  .studio-autopilot__composer-actions .studio-autopilot__composer-action {
    width: clamp(2rem, 10cqi, 2.5rem);
  }

  .studio-autopilot__composer-actions :deep(button) {
    flex-shrink: 1;
    min-width: min-content;
    padding-inline: 0.25rem;
  }
}

.studio-autopilot__composer-menu {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-width: calc(100vw - 24px);
}

.studio-autopilot__voice-feedback { flex: 1 1 100%; min-width: 0; }
</style>
