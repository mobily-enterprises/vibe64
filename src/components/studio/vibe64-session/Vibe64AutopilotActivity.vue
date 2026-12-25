<template>
  <div class="studio-autopilot__activity" aria-label="Session activity">
    <Vibe64SessionArchiveProblem
      :archive="props.sessionArchive"
      :fix-allowed="assistantFixAllowed"
      :fix-restriction="assistantFixRestrictionMessage"
      :session="props.session"
    />
    <v-sheet v-if="githubProject && sessionPullRequest" color="surface-light" rounded="lg" class="pa-2 text-body-small" style="overflow-wrap: anywhere">
      <strong>{{ sessionPullRequest.number ? `PR #${sessionPullRequest.number}` : 'Pull request branch' }}</strong>
      · Commit &amp; push to {{ sessionPullRequest.headRepository }}:{{ sessionPullRequest.headBranch }}
    </v-sheet>
    <v-sheet
      v-if="connectionRecoveryVisible"
      class="studio-autopilot__connection-recovery"
      rounded="lg"
      role="status"
      data-vibe64-connection-recovery
    >
      <div class="studio-autopilot__connection-actions">
        <v-btn
          v-if="assistantAccountUnavailable"
          color="primary"
          variant="flat"
          size="small"
          @click="requestVibe64AccountConnectionsDialog({ section: 'ai' })"
        >
          Go to AI Accounts
        </v-btn>
        <v-btn
          v-if="!assistantAccountUnavailable || props.sessionSelectionArchived"
          variant="tonal"
          size="small"
          :disabled="['reconnecting', 'reconciling'].includes(props.agentConnectionStatus)"
          :loading="reconnectSpinning"
          :prepend-icon="props.agentConnectionStatus === 'reconnecting' && !reconnectSpinning ? '$update' : undefined"
          @click="props.retryAgentConnection()"
        >
          {{ ['disconnected', 'reconnecting'].includes(props.agentConnectionStatus) ? 'Reconnect' : 'Retry connection' }}
        </v-btn>
        <v-btn
          v-if="props.agentConnectionStatus === 'failed' && props.sessionRenewal?.visible"
          variant="tonal"
          size="small"
          @click="requestSessionRenewal($event.currentTarget)"
        >
          Renew session
        </v-btn>
      </div>
      <span v-if="assistantAccountUnavailable" class="text-body-small">
        {{ assistantAccountMessage }} Your draft is kept.
      </span>
      <span v-else class="text-body-small">
        {{ props.agentConnectionStatus === 'reconnecting' ? 'Reconnecting…'
          : props.agentConnectionStatus === 'disconnected'
            ? props.agentConnectionError || 'Connection lost. Reconnecting automatically.'
            : props.agentConnectionError || 'Checking the assistant connection.' }}
        Your draft is kept.
      </span>
    </v-sheet>
    <v-alert v-if="checkpointFailureVisible" class="studio-autopilot__checkpoint-notice" type="warning" variant="tonal" density="compact">
      <div class="d-flex flex-wrap align-center ga-2">
        <div class="flex-grow-1">
          <strong class="text-body-medium">Recovery snapshot not saved</strong>
          <p class="text-body-small mb-0">{{ checkpointFailureReason }} Your files remain in this session. You can keep chatting.</p>
        </div>
        <v-btn variant="text" aria-label="Dismiss recovery snapshot warning" @click="dismissCheckpointFailure">Dismiss</v-btn>
      </div>
      <details :key="checkpointFailure">
        <summary class="text-body-small">Technical details</summary>
        <p class="text-body-small mt-2 mb-2">Vibe64 tries again after the next assistant turn finishes. A successful snapshot clears this warning. Dismiss hides this failure only; a new failure will appear again.</p>
        <pre class="studio-autopilot__checkpoint-details text-body-small">{{ checkpointFailure }}</pre>
      </details>
    </v-alert>
    <v-sheet v-if="testApproval && resourceRecoveryControl" class="d-flex flex-wrap align-center justify-space-between ga-2 pa-2" color="surface-variant" rounded="lg">
      <span class="text-body-small">{{ testApproval.state === 'waiting' ? 'Tests need memory approval' : 'Resuming the original test…' }}</span>
      <component
        :is="resourceRecoveryControl"
        :key="`${sessionId}:${testApproval.admissionId}`"
        :admission-id="testApproval.admissionId"
        :session-id="sessionId"
        :disabled="testApproval.state !== 'waiting'"
        @retry-result="props.refreshSessionData()"
        @recheck="props.refreshSessionData()"
      />
    </v-sheet>
    <GitStandInIdentityNotice v-if="saveWorkStandInIdentity" @close="saveWorkStandInIdentity = false" />
    <v-alert v-if="saveWorkNote" type="info" variant="tonal" density="compact" closable role="status" data-vibe64-save-note @click:close="saveWorkNote = ''">
      {{ saveWorkNote }}
    </v-alert>
    <v-alert v-if="saveWorkConnectedResults.length" type="info" variant="tonal" closable @click:close="saveWorkConnectedResults = []">
      <p class="mb-2">Connected repositories saved:</p>
      <ul>
        <li v-for="result in saveWorkConnectedResults" :key="result.name">
          {{ result.name }} · <code>{{ result.saveCommit?.slice(0, 12) }}</code>
        </li>
      </ul>
    </v-alert>
    <Vibe64TemporaryActionTerminal
      :active="saveWorkOperationActive || saveWorkSending"
      :dismissed="saveWorkActivityDismissed"
      :error="saveWorkError"
      :error-title="`${saveWorkActivityLabel} needs attention`"
      height="clamp(8rem, 22vh, 14rem)"
      :operation-key="saveWorkActivityKey"
      :output="saveWorkOutput"
      :retryable="saveWorkRetryable && !aiTaskOpen"
      :stage="saveWorkStage"
      :starting="saveWorkSending"
      :status="saveWorkStatus"
      :subtitle="saveWorkActivityIsUpdate ? 'Replay current work on the latest saved version' : 'Canonical project Save'"
      :title="saveWorkActivityLabel"
      @copy="copyActivityOutput(saveWorkOutput)"
      @dismiss="dismissSaveWorkActivity"
      @retry="retrySaveWork"
    >
      <template v-if="saveWorkError && (saveWorkCanResolveWithAi || saveWorkCanCreatePullRequest)" #error-actions>
        <v-btn
          v-if="updateConflictRecovery && !aiTaskOpen" variant="tonal"
          :disabled="reviewResolvedHeld"
          @click="reviewResolvedUpdate"
        >
          Review resolved conflicts
        </v-btn>
        <Vibe64AiTaskButton
          v-if="saveWorkCanResolveWithAi"
          :allowed="assistantFixAllowed"
          :input="{}"
          :kind="saveWorkActivityIsUpdate ? 'update' : 'save'"
          :title="assistantFixAllowed
            ? `Fix this ${saveWorkActivityIsUpdate ? 'Update' : 'Save'} with the AI` : assistantFixRestrictionMessage"
        />
        <v-btn
          v-if="saveWorkCanCreatePullRequest" color="primary" variant="flat"
          :disabled="pullRequestHeld" @click="createPullRequestOpen = true"
        >
          Create draft PR
        </v-btn>
        <p
          v-if="saveWorkNoticeWhy" class="studio-autopilot__save-work-why text-body-small text-medium-emphasis"
          role="status" data-vibe64-save-work-why
        >
          {{ saveWorkNoticeWhy }}
        </p>
      </template>
    </Vibe64TemporaryActionTerminal>

    <Vibe64TemporaryActionTerminal
      :active="workspaceSetupRunning || workspaceSetupRetrying"
      :dismissed="workspaceSetupDismissed"
      :error="workspaceSetupError"
      error-title="Workspace preparation needs attention"
      height="clamp(8rem, 22vh, 14rem)"
      :operation-key="workspaceSetupActivityKey"
      :output="workspaceSetupOutput"
      :retryable="workspaceSetupNeedsAttention && workspaceSetupStatus !== 'required' && !workspaceSetupRetryDisabled && !resourceRetryBusy && !aiTaskOpen"
      :stage="workspaceSetupCurrentLabel"
      :starting="workspaceSetupRunning || workspaceSetupRetrying"
      :status="workspaceSetupStatus"
      subtitle="Project dependency preparation"
      :title="workspaceSetupTitle"
      @copy="copyActivityOutput(workspaceSetupOutput)"
      @dismiss="dismissWorkspaceSetupActivity"
      @retry="retryWorkspaceSetup"
    >
      <template v-if="workspaceSetupNeedsAttention" #error-actions>
        <component
          :is="resourceRecoveryControl"
          v-if="resourceRecoveryControl && props.session?.workspaceSetup?.resourceAdmissionId"
          :key="`${sessionId}:${props.session.workspaceSetup.resourceAdmissionId}`"
          :admission-id="props.session.workspaceSetup.resourceAdmissionId"
          :session-id="sessionId"
          :disabled="workspaceSetupRetryDisabled && !resourceRetryBusy"
          @busy="resourceRetryBusy = $event"
          @retry-result="props.refreshSessionData()"
          @recheck="retryWorkspaceSetup"
        />
        <v-btn
          v-else-if="workspaceSetupStatus === 'required'"
          :disabled="workspaceSetupRetryDisabled"
          :loading="workspaceSetupRetrying"
          size="small"
          title="Run all declared workspace setup steps, including any database preparation"
          variant="tonal"
          @click="retryWorkspaceSetup"
        >
          Prepare workspace
        </v-btn>
        <Vibe64AiTaskButton
          v-else
          :allowed="assistantFixAllowed && !updateOwnsSession"
          :input="{}"
          kind="workspace-setup"
          :title="!assistantFixAllowed ? assistantFixRestrictionMessage
            : updateOwnsSession ? 'Update first: it prepares the workspace again' : 'Fix workspace preparation with the AI'"
        />
      </template>
    </Vibe64TemporaryActionTerminal>
    <WorkspaceSetupToolRows
      v-if="workspaceSetupStatus === 'failed' && !workspaceSetupDismissed"
      :active="workspaceSetupStatus === 'failed'"
      :runtimes="props.session?.workspaceSetup?.runtimes || []"
      @missing="workspaceSetupToolsMissing = $event > 0"
    />
    <LocalDatabaseServer
      v-if="workspaceSetupStatus === 'failed' && !workspaceSetupDismissed && !workspaceSetupToolsMissing && sessionId"
      :active="workspaceSetupStatus === 'failed'"
      :session-id="sessionId"
      @retry="retryWorkspaceSetup"
    />
  </div>
</template>

<script setup>
import { computed, inject, ref } from "vue";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import { Vibe64AiTaskButton, VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import { requestVibe64AccountConnectionsDialog } from "@/lib/vibe64AccountConnectionsDialog.js";
import GitStandInIdentityNotice from "@/components/studio/repository/GitStandInIdentityNotice.vue";
import WorkspaceSetupToolRows from "@/components/studio/vibe64-session/WorkspaceSetupToolRows.vue";
import Vibe64TemporaryActionTerminal from "@/components/studio/Vibe64TemporaryActionTerminal.vue";
import Vibe64SessionArchiveProblem from "@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue";
import { writeClipboardText } from "@/lib/clipboard.js";
import { saveWorkNoticeHeldReason } from "@/lib/vibe64SaveWorkButton.js";
import { defineVibe64AsyncComponent } from "@/lib/vibe64AsyncComponent.js";
import { useVibe64BoundedSpinner } from "@/composables/useVibe64BoundedSpinner.js";

// Session activity above the chat: a stopped archive, connection recovery, the
// recovery snapshot warning, Save and Update output and workspace preparation.
const { view } = defineProps({
  // The Autopilot view's state and actions. It is never replaced, so its
  // members are read once.
  view: { type: Object, required: true }
});
/** @type {import("@/composables/useVibe64AutopilotView.js").Vibe64AutopilotViewParts} */
const {
  assistantAccountMessage, assistantAccountUnavailable, assistantFixAllowed,
  assistantFixRestrictionMessage, checkpointFailure, checkpointFailureReason, checkpointFailureVisible,
  connectionRecoveryVisible, createPullRequestOpen, dismissCheckpointFailure, dismissSaveWorkActivity,
  dismissWorkspaceSetupActivity, githubProject,
  props, requestSessionRenewal, resourceRecoveryControl,
  retrySaveWork, retryWorkspaceSetup, reviewResolvedUpdate, saveWorkActivityDismissed,
  saveWorkActivityIsUpdate, saveWorkActivityKey, saveWorkActivityLabel, saveWorkCanResolveWithAi,
  saveWorkConnectedResults, saveWorkDisabled, saveWorkNote, saveWorkError, saveWorkFailure, saveWorkOperationActive,
  saveWorkOutput, saveWorkRequiresUpdate, saveWorkRetryable, saveWorkSending, saveWorkStage,
  saveWorkStandInIdentity, saveWorkStatus, saveWorkTitle,
  sessionId, sessionPullRequest, sourceOperationsSuspended, testApproval,
  updateConflictRecovery, updateWorkDisabled, workspaceSetupActivityKey,
  workspaceSetupCurrentLabel, workspaceSetupDismissed, workspaceSetupError,
  workspaceSetupNeedsAttention, workspaceSetupOutput, workspaceSetupRetryDisabled, workspaceSetupRetrying,
  workspaceSetupRunning, workspaceSetupStatus, workspaceSetupTitle
} = view;
/** @type {import("@local/vibe64-ai-tasks/client/types").AiTaskHost} */
const aiTasks = inject(VIBE64_AI_TASKS_KEY);
// While an AI task owns the problem, Retry and the manual route wait: its window offers them.
const aiTaskOpen = computed(() => Boolean(aiTasks.task) && !aiTasks.projection.ended);
// Update owns a session it hasn't finished: it prepares the workspace again itself.
const updateOwnsSession = computed(() => saveWorkRequiresUpdate.value || (saveWorkActivityIsUpdate.value && Boolean(saveWorkFailure.value)));
const resourceRetryBusy = ref(false);
// Reconnect spins for its first ten seconds; a connection that stays lost then shows a still icon.
const reconnectSpinning = useVibe64BoundedSpinner(() => props.agentConnectionStatus === "reconnecting");
// A missing Stack tool is fixed first; the database panel waits for it.
const workspaceSetupToolsMissing = ref(false);
// Its chunk loads with a skeleton and, when the import fails, Retry and Reload Vibe64. The package gives the component
// itself; the async component takes a module's default.
const LocalDatabaseServer = defineVibe64AsyncComponent({
  label: "Local database",
  loader: () => import("@local/vibe64-database-tools/client")
    .then((module) => module.loadLocalDatabaseServer())
    .then((component) => ({ default: component }))
});
const saveWorkCanCreatePullRequest = computed(() => githubProject.value && !sessionPullRequest.value?.number &&
  saveWorkFailure.value?.code === "vibe64_pull_request_required");
// The notice's buttons wait while Save and Update cannot act or a session renewal runs, and say why beside them.
const reviewResolvedHeld = computed(() => Boolean(updateWorkDisabled.value || sourceOperationsSuspended.value));
const pullRequestHeld = computed(() => Boolean(saveWorkDisabled.value || sourceOperationsSuspended.value));
const saveWorkNoticeWhy = computed(() => saveWorkNoticeHeldReason({
  held: Boolean((updateConflictRecovery.value && !aiTaskOpen.value && reviewResolvedHeld.value) ||
    (saveWorkCanCreatePullRequest.value && pullRequestHeld.value)),
  renewing: Boolean(sourceOperationsSuspended.value),
  saveWorkTitle: saveWorkTitle.value
}));

// What Copy did with a Save, Update or preparation output, told to the person; true once it is on the clipboard.
const copyFeedback = useUiFeedback({ source: "vibe64.session.activity" });
async function copyActivityOutput(output = "") {
  try {
    if (!await writeClipboardText(output)) return false;
  } catch {
    copyFeedback.error(null, "This browser would not copy the output. Select it in the details and copy it yourself.");
    return false;
  }
  copyFeedback.success("Output copied.");
  return true;
}
</script>

<style scoped>
.studio-autopilot__save-work-why {
  flex-basis: 100%;
  margin: 0;
  overflow-wrap: anywhere;
  text-align: end;
}
.studio-autopilot__checkpoint-notice summary {
  cursor: pointer;
}
.studio-autopilot__checkpoint-details {
  max-height: 8rem;
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.studio-autopilot__activity {
  display: grid;
  gap: 0.3rem;
  grid-auto-rows: max-content;
  grid-row: 2;
  max-height: min(24dvh, 12rem);
  min-width: 0;
  overflow: auto;
  padding: 0.35rem 0.5rem;
}

/* A database server that isn't connected needs room for its settings and commands. */
.studio-autopilot__activity:has(.db-server--attention) {
  max-height: min(80dvh, 52rem);
}

/* A missing tool's row needs room for its command and Check again. */
.studio-autopilot__activity:has(.setup-tools:not(.setup-tools--quiet)) {
  max-height: min(60dvh, 34rem);
}

/* The stand-in Git name notice shows both commands in full, never cut off. */
.studio-autopilot__activity:has(.git-stand-in) {
  max-height: min(60dvh, 26rem);
}

.studio-autopilot__activity:empty {
  display: none;
  padding: 0;
}

.studio-autopilot__connection-recovery {
  background: rgba(var(--v-theme-primary), 0.08);
  border: 1px solid rgba(var(--v-theme-primary), 0.24);
  color: rgb(var(--v-theme-on-surface));
  align-items: center;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 0.5rem;
  padding: 0.25rem 0.5rem;
}

.studio-autopilot__connection-recovery > span {
  overflow-wrap: anywhere;
  min-width: 0;
}

.studio-autopilot__connection-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
}
</style>
