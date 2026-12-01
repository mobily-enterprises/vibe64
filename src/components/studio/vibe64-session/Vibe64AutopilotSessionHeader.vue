<template>
  <header ref="sessionHeader" class="studio-autopilot__session-header">
    <Vibe64SessionToolbar
      v-if="sessionToolbarVisible"
      :active="props.active"
      :archive="props.sessionArchive"
      compact
      :create-visible="props.sessionToolbar.createSessionVisible === true"
      :create-teleport-target="props.createSessionTeleportTarget"
      :max-visible-sessions="3"
      :selected-session-id="sessionId"
      :selection-archived="sessionArchiveDisabled"
      :show-repository-problem="showRepositoryProblem"
      :toolbar="props.sessionToolbar"
    />

    <v-tooltip
      v-if="saveWorkHeaderVisible"
      :model-value="saveWorkChecking || saveWorkReasonShown"
      location="bottom"
      max-width="min(20rem, calc(100vw - 2rem))"
      :open-on-click="false"
      :open-on-focus="false"
      :open-on-hover="false"
      @update:model-value="(open) => { if (!open) saveWorkReasonShown = false; }"
    >
      <template #activator="{ props: checkingProps }">
        <v-btn
          v-bind="checkingProps"
          :aria-busy="saveWorkSending || saveWorkChecking ? 'true' : undefined"
          :aria-label="saveWorkChecking ? 'Checking repository status' : saveWorkCheckAvailable ? 'Check for updates' : saveWorkHeaderAriaLabel"
          :aria-disabled="saveWorkPress === 'explain' ? 'true' : undefined"
          class="studio-autopilot__save-work"
          :class="{
            'studio-autopilot__save-work--check': saveWorkCheckAvailable,
            'studio-autopilot__save-work--unavailable': saveWorkPress === 'explain'
          }"
          data-vibe64-guide="save"
          :color="saveWorkRequiresUpdate ? 'warning' : (saveWorkUnsaved ? 'error' : undefined)"
          :disabled="saveWorkChecking"
          icon
          :title="saveWorkHeaderHint"
          type="button"
          variant="text"
          @click="requestSessionSaveWork"
        >
          <v-icon v-if="saveWorkRequiresUpdate" icon="$commit" />
          <span v-else-if="props.workState?.destination?.mode === 'github'" class="studio-autopilot__save-symbol" aria-hidden="true">
            <v-icon icon="$save" size="18" class="studio-autopilot__save-symbol-disk" />
            <v-icon icon="$commit" size="16" class="studio-autopilot__save-symbol-commit" />
          </span>
          <v-icon v-else icon="$save" />
        </v-btn>
      </template>
      <span role="status">{{ saveWorkChecking ? "Checking…" : saveWorkTitle }}</span>
    </v-tooltip>
    <!-- The session's status chips: each keeps its place while it fits whole, and waits in Session actions while it
         does not (still measured there, out of sight). -->
    <v-chip
      v-if="mainChatApprovals.isOwner && mainChatApprovals.waitingCount"
      class="studio-autopilot__approvals-chip studio-autopilot__header-fixed"
      :class="{ 'studio-autopilot__header-fixed--away': headerStatus.overflow.includes('approvals') }"
      color="secondary"
      variant="tonal"
      size="small"
      prepend-icon="$schedule"
      :aria-label="approvalsLabel"
      :title="approvalsLabel"
      data-vibe64-header-status="approvals"
      @click="revealApprovals"
    >
      <span class="studio-autopilot__status-label">{{ mainChatApprovals.waitingCount }} waiting</span>
    </v-chip>
    <!-- The session's Need help, until it's cleared: it says when nobody has answered for a while. -->
    <v-chip
      v-if="needHelp"
      class="studio-autopilot__need-help-chip studio-autopilot__header-fixed"
      :class="{ 'studio-autopilot__header-fixed--away': headerStatus.overflow.includes('need-help') }"
      :color="needHelp.color"
      variant="tonal"
      size="small"
      prepend-icon="$support"
      :aria-label="`${needHelp.label}. ${needHelp.title}`"
      :title="needHelp.title"
      data-vibe64-need-help
      data-vibe64-header-status="need-help"
      @click="needHelpOpen = true"
    >
      <span class="studio-autopilot__status-label">{{ needHelp.label }}</span>
    </v-chip>
    <Vibe64NeedHelpDialog
      v-if="needHelpOpen && props.session?.sessionId && readRefOrGetterValue(props.sessionsApiPath)"
      :session="props.session"
      :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
      @close="needHelpOpen = false"
      @changed="props.refreshSessionData()"
    />
    <!-- The private values the session's AI asks for, until each is given or declined. -->
    <v-chip
      v-if="secretQuestions"
      class="studio-autopilot__secret-questions-chip studio-autopilot__header-fixed"
      :class="{ 'studio-autopilot__header-fixed--away': headerStatus.overflow.includes('secret-questions') }"
      color="warning"
      variant="tonal"
      size="small"
      prepend-icon="$passkey"
      :aria-label="`${secretQuestions.label}. ${secretQuestions.title}`"
      :title="secretQuestions.title"
      data-vibe64-secret-questions
      data-vibe64-header-status="secret-questions"
      @click="secretQuestionsOpen = true"
    >
      <span class="studio-autopilot__status-label">{{ secretQuestions.label }}</span>
    </v-chip>
    <Vibe64SecretQuestionDialog
      v-if="secretQuestionsOpen && props.session?.sessionId && readRefOrGetterValue(props.sessionsApiPath)"
      :session="props.session"
      :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
      @close="secretQuestionsOpen = false"
      @changed="props.refreshSessionData()"
    />
    <!-- After Save, actions keep the header in priority order; the lowest move into Session actions first. -->
    <div class="studio-autopilot__header-actions">
      <v-badge
        v-if="headerActions.inline.includes('temporary-ai')"
        color="primary" dot :model-value="temporaryAiHasUnreadMessages" offset-x="4" offset-y="4"
      >
        <v-btn
          :aria-label="temporaryAiHasUnreadMessages ? 'Open temporary AI: unread messages' : 'Open temporary AI'"
          class="studio-autopilot__header-action"
          data-vibe64-temporary-ai-action
          data-vibe64-header-action="temporary-ai"
          :disabled="!sessionId || props.sessionSelectionArchived"
          icon="$dominoMask"
          :title="temporaryAiHasUnreadMessages ? 'New messages in Temporary AI' : 'Open a temporary AI conversation'"
          type="button"
          variant="text"
          @click="openTemporaryAi"
        />
      </v-badge>
      <v-badge
        v-if="headerActions.inline.includes('renew')"
        :color="sessionRenewalActionPresentation.color || 'primary'"
        dot
        :model-value="sessionRenewalActionPresentation.attention === true"
        offset-x="4"
        offset-y="4"
      >
        <v-btn
          :aria-label="sessionRenewalActionPresentation.label"
          class="studio-autopilot__header-action"
          data-vibe64-session-renew-action
          data-vibe64-header-action="renew"
          icon="$autorenew"
          :title="sessionRenewalActionPresentation.reason"
          type="button"
          variant="text"
          @click="requestSessionRenewal($event.currentTarget)"
        />
      </v-badge>
      <Vibe64SessionPin
        v-if="headerActions.inline.includes('pin')"
        data-vibe64-header-action="pin"
        :key="`${readRefOrGetterValue(props.sessionsApiPath)}:${sessionId}`"
        :session="props.session"
        :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
        :refresh="props.refreshSessionData"
      />
      <v-btn
        v-if="headerActions.inline.includes('pull-request')"
        data-vibe64-header-action="pull-request"
        class="studio-autopilot__header-action"
        icon="$callMerge" variant="text"
        :aria-label="sessionPullRequest?.number ? 'View pull request' : 'Create pull request'"
        :title="sessionPullRequest?.number ? `View pull request #${sessionPullRequest.number}` : 'Create pull request'"
        :to="sessionPullRequestTarget" :disabled="!sessionPullRequest?.number && sourceOperationsSuspended"
        @click="!sessionPullRequest?.number && (createPullRequestOpen = true)"
      />
      <v-btn
        v-if="headerActions.inline.includes('prepare-workspace')"
        aria-label="Prepare workspace"
        class="studio-autopilot__header-action"
        data-vibe64-prepare-workspace
        data-vibe64-header-action="prepare-workspace"
        :disabled="workspaceSetupRetryDisabled"
        icon="$build"
        title="Prepare workspace: run all declared setup steps again"
        type="button"
        variant="text"
        @click="retryWorkspaceSetup"
      />
      <v-menu
        v-if="sessionActionsMenuVisible"
        location="bottom end"
      >
        <template #activator="{ props: menuProps }">
          <v-badge
            :color="(sessionRenewalActionPresentation.attention && sessionRenewalActionPresentation.color) || 'primary'"
            dot
            :model-value="sessionActionsAttention"
            offset-x="4"
            offset-y="4"
          >
            <v-btn
              ref="sessionActionsTrigger"
              v-bind="menuProps"
              :aria-label="sessionActionsLabel"
              class="studio-autopilot__header-action"
              data-vibe64-session-actions
              icon="$moreVert"
              title="Session actions"
              type="button"
              variant="text"
            />
          </v-badge>
        </template>
        <v-list aria-label="Session actions" density="compact" min-width="17rem">
          <!-- The status chips the header has no room for, each opening what its chip opens. -->
          <v-list-item
            v-if="headerStatus.overflow.includes('approvals')"
            base-color="secondary"
            class="studio-autopilot__session-action-item"
            data-vibe64-header-status-item="approvals"
            prepend-icon="$schedule"
            :subtitle="approvalsLabel"
            :title="`${mainChatApprovals.waitingCount} waiting`"
            @click="revealApprovals"
          />
          <v-list-item
            v-if="headerStatus.overflow.includes('need-help')"
            :base-color="needHelp.color"
            class="studio-autopilot__session-action-item"
            data-vibe64-header-status-item="need-help"
            prepend-icon="$support"
            :subtitle="needHelp.title"
            :title="needHelp.label"
            @click="needHelpOpen = true"
          />
          <v-list-item
            v-if="headerStatus.overflow.includes('secret-questions')"
            base-color="warning"
            class="studio-autopilot__session-action-item"
            data-vibe64-header-status-item="secret-questions"
            prepend-icon="$passkey"
            :subtitle="secretQuestions.title"
            :title="secretQuestions.label"
            @click="secretQuestionsOpen = true"
          />
          <v-divider v-if="headerStatus.overflow.length && headerActions.overflow.length" />
          <v-list-item
            v-if="headerActions.overflow.includes('temporary-ai')"
            class="studio-autopilot__session-action-item"
            data-vibe64-temporary-ai-action
            :disabled="!sessionId || props.sessionSelectionArchived"
            :subtitle="temporaryAiHasUnreadMessages ? 'New messages in Temporary AI' : 'Open a separate short-lived conversation'"
            title="Temporary AI"
            @click="openTemporaryAi"
          >
            <template #prepend>
              <v-badge color="primary" dot :model-value="temporaryAiHasUnreadMessages">
                <v-icon icon="$dominoMask" />
              </v-badge>
            </template>
          </v-list-item>
          <v-list-item
            v-if="headerActions.overflow.includes('renew')"
            class="studio-autopilot__session-action-item"
            data-vibe64-session-renew-action
            prepend-icon="$autorenew"
            :subtitle="sessionRenewalActionPresentation.reason"
            :title="sessionRenewalActionPresentation.label"
            @click="requestSessionRenewal(sessionActionsTrigger?.$el)"
          />
          <Vibe64SessionPin
            v-if="headerActions.overflow.includes('pin')"
            :key="`${readRefOrGetterValue(props.sessionsApiPath)}:${sessionId}:menu`"
            list-item
            :session="props.session"
            :sessions-api-path="readRefOrGetterValue(props.sessionsApiPath)"
            :refresh="props.refreshSessionData"
          />
          <v-list-item
            v-if="headerActions.overflow.includes('pull-request')" min-height="48"
            prepend-icon="$callMerge" :title="sessionPullRequest?.number ? 'View pull request' : 'Create pull request'"
            :subtitle="sessionPullRequest?.number ? `PR #${sessionPullRequest.number}` : 'Propose this work for merging'"
            :to="sessionPullRequestTarget" :disabled="!sessionPullRequest?.number && sourceOperationsSuspended"
            @click="!sessionPullRequest?.number && (createPullRequestOpen = true)"
          />
          <v-list-item
            v-if="headerActions.overflow.includes('prepare-workspace')"
            data-vibe64-prepare-workspace
            min-height="48"
            :disabled="workspaceSetupRetryDisabled"
            prepend-icon="$build"
            subtitle="Run all declared setup steps again"
            title="Prepare workspace"
            @click="retryWorkspaceSetup"
          />
        </v-list>
      </v-menu>
    </div>
  </header>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Vibe64NeedHelpDialog from "./Vibe64NeedHelpDialog.vue";
import Vibe64SecretQuestionDialog from "./Vibe64SecretQuestionDialog.vue";
import Vibe64SessionPin from "./Vibe64SessionPin.vue";
import Vibe64SessionToolbar from "@/components/studio/vibe64-session/Vibe64SessionToolbar.vue";
import {
  splitVibe64SessionHeader,
  vibe64SessionHeaderStatusWidth,
  vibe64SessionNameStripWidth
} from "@/lib/vibe64SessionToolbarVisibility.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import { vibe64SessionSaveTarget } from "@/lib/vibe64SessionSaveTarget.js";
import { saveWorkButtonPress } from "@/lib/vibe64SaveWorkButton.js";
import { vibe64NeedHelpPresentation, vibe64SessionNeedHelp } from "@/lib/vibe64NeedHelp.js";
import { vibe64SecretQuestionsPresentation, vibe64SessionSecretQuestions } from "@/lib/vibe64SecretQuestions.js";

// The session header: the session names, Save, this session's actions and
// Session actions, which holds whatever does not fit.
const { view } = defineProps({
  // The Autopilot view's state and actions. It is never replaced, so its
  // members are read once.
  view: { type: Object, required: true }
});
// chat-attention: a dismissed Save or Update notice is shown again in the chat.
const emit = defineEmits(["chat-attention"]);
/** @type {import("@/composables/useVibe64AutopilotView.js").Vibe64AutopilotViewParts} */
const {
  createPullRequestOpen, githubProject,
  mainChatApprovals, props, repositoryOperationActive, requestSaveWork, requestSessionRenewal,
  retryWorkspaceSetup, revealApprovals, saveWorkActivityLabel, saveWorkDisabled,
  saveWorkError, saveWorkHeaderAriaLabel, saveWorkHeaderVisible, saveWorkOperationActive,
  saveWorkRequiresUpdate, saveWorkSending, saveWorkTitle, saveWorkUnsaved, sessionId, sessionPullRequest,
  sessionPullRequestTarget, sessionToolbarVisible, showSaveWorkActivity, sourceOperationsSuspended,
  temporaryAiWorkspace, workspaceSetupActionVisible, workspaceSetupRetryDisabled, workspaceSetupRetrying,
  workspaceSetupRunning
} = view;
const sessionRenewalActionPresentation = computed(() => (
  props.sessionRenewal?.actionPresentation ||
  props.sessionRenewal?.advisoryPresentation || {
    attention: false,
    color: undefined,
    label: "Renew session",
    reason: "Renew this session with a reviewed handover."
  }
));
const sessionActionsTrigger = ref(null);
// The approvals chip's words for a screen reader, which Session actions repeats when the chip waits there.
const approvalsLabel = computed(() => (
  `${mainChatApprovals.waitingCount} ${mainChatApprovals.waitingCount === 1 ? "message" : "messages"} waiting for your approval`
));
// The session's Need help, with a clock that moves while it is shown, so its chip says when nobody has answered.
const needHelpFlag = computed(() => vibe64SessionNeedHelp(props.session));
const needHelpNow = ref(Date.now());
onMounted(() => {
  watch(() => Boolean(needHelpFlag.value), (shown, _previous, onCleanup) => {
    needHelpNow.value = Date.now();
    if (!shown) return;
    const timer = setInterval(() => { needHelpNow.value = Date.now(); }, 30_000);
    onCleanup(() => clearInterval(timer));
  }, { immediate: true });
});
const needHelp = computed(() => vibe64NeedHelpPresentation(needHelpFlag.value, needHelpNow.value));
const needHelpOpen = ref(false);
// The private values the session's AI asks for: a chip while any waits, which opens their card.
const secretQuestions = computed(() => vibe64SecretQuestionsPresentation(vibe64SessionSecretQuestions(props.session)));
const secretQuestionsOpen = ref(false);
const temporaryAiHasUnreadMessages = computed(() => temporaryAiWorkspace.value?.hasUnreadMessages === true);
// Session names get the header's room first, then Save, then the status chips, then these actions in priority order;
// whatever does not fit moves into Session actions (splitVibe64SessionHeader).
const sessionHeader = ref(null);
const headerLayout = ref(null);
const SESSION_NAME_MAX_WIDTH = 240; // the compact chip's max-width
const HEADER_ACTION_WIDTH = 42; // a 40dp icon button and the 2px gap after it
const READABLE_LABEL_WIDTH = 48; // a name's first few letters and its ellipsis
function measureHeaderActionRoom() {
  const header = sessionHeader.value;
  if (!header) return;
  const style = getComputedStyle(header);
  const save = header.querySelector(".studio-autopilot__save-work");
  headerLayout.value = {
    names: vibe64SessionNameStripWidth(header.querySelector(".studio-ai-sessions__tabs")?.children, SESSION_NAME_MAX_WIDTH),
    namesMinimum: vibe64SessionNameStripWidth(header.querySelector(".studio-ai-sessions__tabs")?.children,
      SESSION_NAME_MAX_WIDTH, READABLE_LABEL_WIDTH),
    room: header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) -
      (save ? save.offsetWidth + 2 : 0) - 8,
    statuses: [...header.querySelectorAll("[data-vibe64-header-status]")].map((element) => ({
      id: element.dataset.vibe64HeaderStatus,
      width: vibe64SessionHeaderStatusWidth(element)
    }))
  };
}
watch(sessionHeader, (header, _previous, onCleanup) => {
  if (!header || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => measureHeaderActionRoom());
  observer.observe(header);
  const toolbar = header.querySelector(".studio-ai-sessions__tabs");
  if (toolbar) observer.observe(toolbar);
  onCleanup(() => observer.disconnect());
});
const headerActionsAvailable = computed(() => [
  "temporary-ai",
  props.sessionRenewal?.visible && "renew",
  props.session?.sourceReady && !props.sessionSelectionArchived && "pin",
  githubProject.value && "pull-request",
  workspaceSetupActionVisible.value && "prepare-workspace"
].filter(Boolean));
// Until the header is measured, everything is in it.
const headerSplit = computed(() => headerLayout.value
  ? splitVibe64SessionHeader({ ...headerLayout.value, actionWidth: HEADER_ACTION_WIDTH, actions: headerActionsAvailable.value })
  : null);
const headerActions = computed(() => headerSplit.value?.actions || { inline: headerActionsAvailable.value, overflow: [] });
const headerStatus = computed(() => headerSplit.value?.statuses || { inline: [], overflow: [] });
// The status chips that wait in Session actions, each in the words its chip says.
const awayStatusLabels = computed(() => headerStatus.value.overflow.map((id) => (
  id === "approvals" ? approvalsLabel.value : id === "need-help" ? needHelp.value?.label : secretQuestions.value?.label
)).filter(Boolean));
const sessionActionsMenuVisible = computed(() => headerActions.value.overflow.length + headerStatus.value.overflow.length > 0);
const sessionActionsAttention = computed(() => awayStatusLabels.value.length > 0 ||
  (headerActions.value.overflow.includes("renew") && sessionRenewalActionPresentation.value.attention === true) ||
  (headerActions.value.overflow.includes("temporary-ai") && temporaryAiHasUnreadMessages.value));
const sessionActionsLabel = computed(() => [
  "Session actions",
  ...awayStatusLabels.value,
  headerActions.value.overflow.includes("renew") && sessionRenewalActionPresentation.value.attention ? sessionRenewalActionPresentation.value.label : "",
  headerActions.value.overflow.includes("temporary-ai") && temporaryAiHasUnreadMessages.value ? "Unread temporary AI messages" : ""
].filter(Boolean).join(": "));
const sessionArchiveDisabled = computed(() => Boolean(
  props.sessionSelectionArchived ||
  props.sessionArchive?.command?.isRunning ||
  workspaceSetupRunning.value ||
  workspaceSetupRetrying.value
));

// The tab's info brings back a dismissed Save or Update notice in chat.
function showRepositoryProblem() {
  showSaveWorkActivity();
  emit("chat-attention");
}

function openTemporaryAi() {
  if (!sessionId.value || props.sessionSelectionArchived) {
    return false;
  }
  temporaryAiWorkspace.value?.showWorkspace();
  return true;
}

const saveWorkChecking = ref(false);
const saveWorkCheckAvailable = computed(() => Boolean(
  saveWorkDisabled.value && !saveWorkRequiresUpdate.value &&
  !saveWorkSending.value && !repositoryOperationActive.value &&
  !sourceOperationsSuspended.value && !props.sessionSelectionArchived
));
const saveWorkHeaderHint = computed(() => {
  const checkStatus = saveWorkChecking.value ? "Checking for updates…"
    : saveWorkCheckAvailable.value ? `${saveWorkTitle.value}. Click to check for updates.`
      : saveWorkTitle.value;
  // The failure that makes the repository need help, as its notice titles it.
  const status = saveWorkError.value && !saveWorkSending.value && !saveWorkOperationActive.value
    ? `${saveWorkActivityLabel.value} needs attention: ${saveWorkError.value}\n${checkStatus}`
    : checkStatus;
  // Where Save goes, said as the session tab's info says it.
  const destination = props.workState?.destination;
  const target = vibe64SessionSaveTarget(destination, props.projectContext);
  if (!target) return status;
  if (saveWorkRequiresUpdate.value || saveWorkDisabled.value || saveWorkChecking.value) {
    return `${status}\nSaves to ${target.text}`;
  }
  const action = destination.mode === "local_source" ? "Local commit"
    : destination.mode === "github" ? "Commit & push" : "Project version";
  return `${action} to ${target.text}\n${status}`;
});

// While Save and Update cannot act, a press shows why beside the button for a while.
const saveWorkPress = computed(() => saveWorkButtonPress({
  checking: saveWorkChecking.value,
  checkAvailable: saveWorkCheckAvailable.value,
  disabled: saveWorkDisabled.value
}));
const saveWorkReasonShown = ref(false);
let saveWorkReasonTimer = null;
watch(saveWorkPress, (press) => {
  if (press !== "explain") saveWorkReasonShown.value = false;
});
onBeforeUnmount(() => clearTimeout(saveWorkReasonTimer));

async function requestSessionSaveWork() {
  if (saveWorkPress.value === "wait") return;
  if (saveWorkPress.value === "explain") {
    saveWorkReasonShown.value = true;
    clearTimeout(saveWorkReasonTimer);
    saveWorkReasonTimer = setTimeout(() => { saveWorkReasonShown.value = false; }, 6000);
    return;
  }
  if (saveWorkCheckAvailable.value) {
    saveWorkChecking.value = true;
    try {
      await props.sessionToolbar.refreshRepositoryState(sessionId.value);
    } finally {
      saveWorkChecking.value = false;
    }
    return;
  }
  return requestSaveWork();
}

// Session names, Save and the available actions change the header's room.
watch(() => [
  (props.sessionToolbar?.sessions || []).map((session) => session?.sessionName || session?.sessionId).join("\n"),
  headerActionsAvailable.value.join(),
  needHelp.value?.label || "",
  secretQuestions.value?.label || "",
  saveWorkHeaderVisible.value,
  mainChatApprovals.waitingCount
].join("|"), () => nextTick(measureHeaderActionRoom));
</script>

<style scoped>
.studio-autopilot__session-header {
  align-items: center;
  border-bottom: 1px solid rgb(var(--v-theme-outline-variant));
  box-sizing: border-box;
  display: flex;
  gap: 0;
  grid-row: 1;
  justify-content: space-between;
  min-height: 3rem;
  min-width: 0;
  overflow: hidden;
  padding: 0.4rem 0.25rem;
  position: relative;
  width: 100%;
}

/* The session names take the room the header leaves them, each ending in an ellipsis where it must; no tab shrinks
   below its dot and icons, so none runs over its neighbour. */
.studio-autopilot__session-header :deep(.studio-ai-sessions__toolbar) {
  flex: 1 1 auto;
  margin-inline-end: 0.35rem;
  min-width: min-content;
}

.studio-autopilot__session-header :deep(.studio-ai-sessions__tabs) {
  min-width: min-content;
}

.studio-autopilot__header-actions {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  gap: 0.125rem;
  margin-inline-start: auto;
}

/* Light, compact address-bar style: thin icons, no filled discs. */
.studio-autopilot__header-action,
.studio-autopilot__save-work {
  border-radius: 8px;
}

/* Save keeps its unsaved (error) or update (warning) colour. */
.studio-autopilot__header-action,
.studio-autopilot__save-work:not(.text-error):not(.text-warning) {
  color: rgba(var(--v-theme-on-surface), 0.66);
}

.studio-autopilot__header-action :deep(.v-icon),
.studio-autopilot__save-work :deep(.v-btn__content > .v-icon) {
  font-size: 18px;
  height: 18px;
  width: 18px;
}

.studio-autopilot__header-action:hover,
.studio-autopilot__save-work:not(.text-error):not(.text-warning):hover {
  color: rgba(var(--v-theme-on-surface), 0.9);
}

.studio-autopilot__save-work.text-error,
.studio-autopilot__save-work.text-warning {
  background: color-mix(in srgb, currentColor 9%, transparent);
}

.studio-autopilot__header-action :deep(.v-btn__overlay),
.studio-autopilot__save-work :deep(.v-btn__overlay) {
  border-radius: inherit;
}

.studio-autopilot__session-action-item {
  min-height: 3rem;
}

/* A status chip the header keeps is whole: splitVibe64SessionHeader keeps it only where it fits whole. */
.studio-autopilot__approvals-chip,
.studio-autopilot__need-help-chip,
.studio-autopilot__secret-questions-chip {
  align-self: center;
  flex-shrink: 0;
}

/* A status chip waiting in Session actions keeps its size out of sight, so the header can measure it again. */
.studio-autopilot__header-fixed--away {
  inset-block-start: 0;
  inset-inline-start: 0;
  pointer-events: none;
  position: absolute;
  visibility: hidden;
}

.studio-autopilot__save-work {
  flex: 0 0 auto;
}

.studio-autopilot__save-work--check,
.studio-autopilot__save-work--unavailable {
  opacity: var(--v-disabled-opacity);
}

.studio-autopilot__save-symbol {
  position: relative;
  width: 24px;
  height: 22px;
}

.studio-autopilot__save-symbol-disk,
.studio-autopilot__save-symbol-commit {
  position: absolute;
  opacity: 0.72;
}

.studio-autopilot__save-symbol-disk { left: 0; bottom: 0; }
.studio-autopilot__save-symbol-commit { right: 0; top: 0; }
</style>
