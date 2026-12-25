<template>
  <v-dialog
    :model-value="modelValue"
    aria-label="Start an AI session"
    :persistent="submitting"
    max-width="38rem"
    scrollable
    @update:model-value="!$event && close()"
  >
    <v-card class="vibe64-assistant-dialog" rounded="xl">
      <v-card-title class="vibe64-assistant-dialog__title">
        <span class="vibe64-assistant-dialog__title-copy">
          <strong class="text-title-large">Start an AI session</strong>
          <small class="text-body-small">
            {{ sessionAi ? "Starts in Custom. Choose Senior, Junior or Auto from chat." : "Starts in Auto. Choose Senior or Junior from chat." }}
          </small>
        </span>
        <v-btn
          aria-label="Close AI session dialog"
          :disabled="submitting"
          icon="$close"
          title="Close"
          variant="text"
          @click="close"
        />
      </v-card-title>

      <v-card-text class="vibe64-assistant-dialog__body">
        <v-skeleton-loader v-if="routing.resource.isInitialLoading.value" type="list-item-two-line" />
        <v-alert v-else-if="routing.loadError.value" type="error" variant="tonal">
          {{ routing.loadError.value }}
          <v-btn variant="text" @click="routing.resource.reload()">Try again</v-btn>
        </v-alert>
        <div v-else-if="mainSelection" class="vibe64-assistant-dialog__ai">
          <p class="text-body-medium mb-0">
            {{ aiSummary }}
            <v-btn
              v-if="canChooseSessionAi" ref="changeButton" :disabled="submitting" size="small" variant="text"
              @click="openSessionAiChoice"
            >
              Change
            </v-btn>
            <v-btn v-if="sessionAi" :disabled="submitting" size="small" variant="text" @click="useMainAi">Use main AI</v-btn>
          </p>
          <v-btn
            class="vibe64-assistant-dialog__main-ai" :disabled="submitting" prepend-icon="$settings" size="small"
            variant="text" @click="openConnectionSettings"
          >
            Change main AI for all sessions
          </v-btn>
        </div>
        <div v-else class="d-flex flex-column ga-2">
          <strong>No AI is set up yet</strong>
          <span class="text-body-small">Set up your AI, then come back to start a session.</span>
          <v-btn color="primary" variant="flat" class="align-self-start" @click="setUpAi">Set up your AI</v-btn>
        </div>
        <template v-if="branchSelectionAvailable">
          <v-select
            v-model="branchMode"
            :items="branchChoices"
            label="Work on"
            :disabled="submitting"
            hide-details
            class="mt-4"
          />
          <div v-if="chooseBranch" class="d-flex flex-column ga-3 mt-3">
            <v-text-field
              v-if="createBranch"
              v-model="newBranchName"
              label="New branch name"
              placeholder="e.g. improve-booking"
              maxlength="255"
              :disabled="submitting"
              :error-messages="newBranchName.trim() && branchAlreadyExists ? 'That branch already exists. Choose an existing branch instead.' : ''"
              hide-details="auto"
            />
            <v-alert v-if="newBranchCheckError" type="error" variant="tonal">
              {{ newBranchCheckError }}
              <v-btn variant="text" @click="existingBranch.reload()">Try again</v-btn>
            </v-alert>
            <v-skeleton-loader v-if="branches.isInitialLoading.value" type="list-item-two-line, paragraph" />
            <v-alert v-else-if="branches.loadError.value" type="error" variant="tonal">
              {{ branches.loadError.value }}
              <v-btn variant="text" @click="branches.reload()">Try again</v-btn>
            </v-alert>
            <template v-else>
              <SelectField
                v-model="branchName"
                v-model:search="branchSearch"
                searchable
                no-filter
                :items="branchItems"
                :loading="branches.isFetching.value"
                item-title="name"
                item-value="name"
                :label="createBranch ? 'Create from' : 'Branch'"
                :hint="branchListHint"
                :persistent-hint="Boolean(branchListHint)"
                :disabled="submitting"
                hide-details="auto"
              />
              <p v-if="selectedBranch" class="text-body-small" style="overflow-wrap: anywhere">
                {{ createBranch ? 'Creates the branch and opens a new session.' : 'Opens a new session on this branch.' }}
                Your changes will be saved to {{ branchRepository }}:{{ createBranch ? newBranchName.trim() || 'your new branch' : branchName }}.
              </p>
              <p class="text-body-small">Publishing to staging and deploying to production still use the project branch.</p>
            </template>
          </div>
        </template>
      </v-card-text>

      <div v-if="submitting" class="vibe64-assistant-dialog__progress" role="status" aria-live="polite">
        <v-progress-linear indeterminate color="primary" rounded />
        <p class="text-body-small mb-0">
          Copying the project source for the new session. This can take a little while for a large project.
          Any connected repositories and workspace setup then continue in the session, which shows their progress.
        </p>
      </div>

      <v-card-actions class="vibe64-assistant-dialog__actions">
        <v-btn :disabled="submitting" variant="text" @click="close">Cancel</v-btn>
        <v-btn
          ref="submitButton"
          :aria-busy="submitting ? 'true' : undefined"
          color="primary"
          :disabled="!mainSelection || submitting || !branchSelectionReady"
          variant="flat"
          @click="submit"
        >
          {{ submitting ? "Creating session…" : chooseBranch && createBranch ? "Create branch & session" : "Create session" }}
        </v-btn>
      </v-card-actions>
      <Vibe64SessionAssistantMenu
        v-model="customOpen" :target="changeButton?.$el || null" :selection="sessionAi || mainSelection"
        :can-configure="canChooseSessionAi" :changes-disabled="submitting" :save-selection="chooseSessionAi"
      />
    </v-card>
  </v-dialog>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import SelectField from "@jskit-ai/http-web/client/components/SelectField";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { VIBE64_SESSIONS_API_SUFFIX, vibe64RepositoryApiPath } from "@/lib/vibe64SessionRequestConfig.js";
import { requestVibe64AiOnboarding, useModelRouting } from "@local/vibe64-accounts/client";
import { sameVibe64AssistantSelection, vibe64AssistantSelectionLabel } from "@local/vibe64-runtime/shared";
import { requestVibe64AccountConnectionsDialog } from "@/lib/vibe64AccountConnectionsDialog.js";
import { projectRepositoryHasBranches } from "@/lib/vibe64GithubProject.js";
import Vibe64SessionAssistantMenu from "@/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue";
const props = defineProps({
  modelValue: Boolean,
  toolbar: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionPanel.js").Vibe64SessionToolbarContract>} */ (Object)
  }
});
const emit = defineEmits(["created", "update:model-value"]);
// Main chat starts on the owner's Senior from AI setup.
const routing = useModelRouting({ enabled: computed(() => props.modelValue), view: "main" });
const mainSelection = routing.mainChatSelection;
const openConnectionSettings = () => requestVibe64AccountConnectionsDialog({ section: "ai" });
// Whoever manages AI may start this one session on another model with the
// chat's Custom picker, which loads model choices only once it opens.
const canChooseSessionAi = computed(() => routing.resource.data.value?.canConfigure === true);
const sessionAi = ref(null);
const customOpen = ref(false);
const changeButton = ref(null);
const aiSummary = computed(() => sessionAi.value
  ? `This session runs on: ${vibe64AssistantSelectionLabel(sessionAi.value)}`
  : `Runs on your main AI: ${vibe64AssistantSelectionLabel(mainSelection.value)}`);
function openSessionAiChoice() {
  if (canChooseSessionAi.value && !submitting.value) customOpen.value = true;
}
// Main chat's own model keeps the main AI; another one makes the new chat Custom.
function chooseSessionAi(selection) {
  sessionAi.value = sameVibe64AssistantSelection(selection, mainSelection.value) ? null : selection;
  return { ok: true };
}
function useMainAi() {
  sessionAi.value = null;
}
// The guided setup also explains installing an AI tool; it closes this dialog first.
function setUpAi() {
  close();
  requestVibe64AiOnboarding();
}
const submitButton = ref(null);
const submitting = computed(() => props.toolbar.createSessionRunning === true);
const branchMode = ref("project");
const chooseBranch = computed(() => branchMode.value !== "project");
const createBranch = computed(() => branchMode.value === "new");
const branchName = ref("");
const newBranchName = ref("");
// The branch list reads 10 branches at a time, those matching what the person types once typing pauses; a new
// branch's name is checked exactly the same way. Neither reads the repository's whole branch list.
const BRANCH_PAGE = 10;
const BRANCH_TYPING_PAUSE_MS = 300;
const branchSearch = ref("");
const branchSearchAsked = ref("");
const newBranchAsked = ref("");
// The chosen branch's row, kept while a search's page does not list it.
const chosenBranch = ref(null);
let branchSearchTimer;
let newBranchTimer;
const branchProject = computed(() => props.toolbar.projectContext || {});
const branchSelectionAvailable = computed(() => !props.toolbar.repositoryBranchSelectionDisabled &&
  projectRepositoryHasBranches(branchProject.value));
const branchChoices = computed(() => [
  { title: `Project branch (${branchProject.value.repository?.defaultBranch || 'main'})`, value: "project" },
  { title: "Create a new branch", value: "new" },
  { title: "Use an existing branch", value: "existing" }
]);
const branchRepository = computed(() => branchProject.value.githubRepository?.fullName ||
  branchProject.value.repository?.github?.fullName || branchProject.value.slug);
const branchPath = computed(() => scopedDevelopmentApiUrl(
  `${vibe64RepositoryApiPath(`/api${VIBE64_SESSIONS_API_SUFFIX}`)}/branches`, branchProject.value.slug));
const branches = useEndpointResource({
  path: branchPath,
  queryKey: computed(() => ["vibe64.branches", branchPath.value, branchSearchAsked.value]),
  readQuery: computed(() => ({ limit: BRANCH_PAGE, ...(branchSearchAsked.value ? { search: branchSearchAsked.value } : {}) })),
  enabled: computed(() => props.modelValue && branchSelectionAvailable.value && chooseBranch.value),
  // A search keeps the list shown while its page loads.
  queryOptions: { retry: false, placeholderData: (previous, previousQuery) => previousQuery?.queryKey?.[1] === branchPath.value ? previous : undefined },
  fallbackLoadError: "Repository branches could not load."
});
const existingBranch = useEndpointResource({
  path: branchPath,
  queryKey: computed(() => ["vibe64.branches", branchPath.value, "name", newBranchAsked.value]),
  readQuery: computed(() => ({ name: newBranchAsked.value })),
  enabled: computed(() => props.modelValue && branchSelectionAvailable.value && createBranch.value && Boolean(newBranchAsked.value)),
  queryOptions: { retry: false },
  fallbackLoadError: "The new branch name could not be checked."
});
const branchRows = computed(() => branches.data.value?.branches || []);
const defaultBranchRow = computed(() => {
  const data = branches.data.value;
  return branchRows.value.find((item) => item.name === data?.defaultBranch) ||
    (data?.defaultBranch && data.defaultCommit ? { name: data.defaultBranch, commit: data.defaultCommit } : null);
});
const selectedBranch = computed(() => branchRows.value.find((item) => item.name === branchName.value) ||
  (chosenBranch.value?.name === branchName.value ? chosenBranch.value : undefined));
const branchItems = computed(() => selectedBranch.value && !branchRows.value.includes(selectedBranch.value)
  ? [selectedBranch.value, ...branchRows.value] : branchRows.value);
const branchListHint = computed(() => {
  const total = branches.data.value?.total;
  if (!Number.isSafeInteger(total) || total <= branchRows.value.length) return "";
  return `Showing ${branchRows.value.length} of ${total.toLocaleString()} branches. Type to search.`;
});
const branchAlreadyExists = computed(() => {
  const name = newBranchName.value.trim();
  return Boolean(name) && (branchRows.value.some((item) => item.name === name) ||
    (newBranchAsked.value === name && Boolean(existingBranch.data.value?.branches?.some((item) => item.name === name))));
});
// A name whose check failed is not known to be free: the person is told, and Create waits until the check is read.
const newBranchCheckError = computed(() => {
  const name = newBranchName.value.trim();
  return createBranch.value && name && newBranchAsked.value === name ? existingBranch.loadError.value : "";
});
const branchSelectionReady = computed(() => {
  if (!chooseBranch.value) return true;
  if (!selectedBranch.value || branches.isLoading.value || branches.loadError.value) return false;
  return !createBranch.value || (Boolean(newBranchName.value.trim()) && !branchAlreadyExists.value &&
    !existingBranch.isFetching.value && !newBranchCheckError.value);
});
function chooseDefaultBranch() {
  chosenBranch.value = defaultBranchRow.value;
  branchName.value = defaultBranchRow.value?.name || "";
}
watch(selectedBranch, (row) => {
  if (row) chosenBranch.value = row;
});
watch(() => branches.data.value, () => {
  if (!selectedBranch.value) chooseDefaultBranch();
}, { immediate: true });
watch(branchSearch, (value) => {
  clearTimeout(branchSearchTimer);
  const words = String(value || "").trim().slice(0, 255);
  // The field shows the chosen branch's name once it is chosen: that is no search.
  branchSearchTimer = setTimeout(() => { branchSearchAsked.value = words === branchName.value ? "" : words; }, BRANCH_TYPING_PAUSE_MS);
});
watch(newBranchName, (value) => {
  clearTimeout(newBranchTimer);
  newBranchTimer = setTimeout(() => { newBranchAsked.value = value.trim(); }, BRANCH_TYPING_PAUSE_MS);
});
onBeforeUnmount(() => {
  clearTimeout(branchSearchTimer);
  clearTimeout(newBranchTimer);
});

function close() {
  if (!submitting.value) emit("update:model-value", false);
}
async function submit() {
  if (!mainSelection.value || submitting.value || !branchSelectionReady.value) return;
  let response;
  try {
    const options = {};
    if (chooseBranch.value) {
      options.repositoryBranch = {
        name: createBranch.value ? newBranchName.value.trim() : branchName.value,
        ...(createBranch.value ? { fromBranch: branchName.value } : {}),
        expectedCommit: selectedBranch.value.commit
      };
    }
    response = await props.toolbar.createSession(sessionAi.value || {}, options);
  } catch {
    return;
  }
  if (response?.ok !== false && response?.sessionId) {
    emit("created", response);
    emit("update:model-value", false);
  }
}
watch(() => props.modelValue, (open) => {
  if (!open) return;
  branchMode.value = "project";
  branchSearch.value = "";
  branchSearchAsked.value = "";
  chooseDefaultBranch();
  newBranchName.value = "";
  sessionAi.value = null;
  customOpen.value = false;
}, { immediate: true });
watch(submitting, async (running, wasRunning) => {
  if (running || !wasRunning || !props.modelValue) return;
  await nextTick();
  const target = submitButton.value?.$el;
  if (target?.isConnected === true) target.focus({ preventScroll: true });
});
</script>

<style scoped>
.vibe64-assistant-dialog__progress {
  display: grid;
  gap: 0.5rem;
  padding: 0 1.5rem 0.5rem;
}

.vibe64-assistant-dialog {
  border: 1px solid rgb(var(--v-theme-outline-variant));
}

.vibe64-assistant-dialog__title {
  align-items: center;
  display: flex;
  justify-content: space-between;
  padding: 1rem 1.25rem 0.75rem;
}

.vibe64-assistant-dialog__title-copy {
  display: grid;
  gap: 0.15rem;
}

.vibe64-assistant-dialog__title-copy small {
  color: rgba(var(--v-theme-on-surface), 0.66);
  white-space: normal;
}

.vibe64-assistant-dialog__body {
  padding: 0.25rem 1.25rem 1rem !important;
}

.vibe64-assistant-dialog__ai {
  display: grid;
  gap: 0.25rem;
  justify-items: start;
  overflow-wrap: anywhere;
}

.vibe64-assistant-dialog__main-ai {
  margin-inline-start: -0.5rem;
}

.vibe64-assistant-dialog__actions {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  gap: 0.5rem;
  justify-content: flex-end;
  padding: 0.75rem 1.25rem;
}

@media (max-width: 600px) {
  .vibe64-assistant-dialog__body,
  .vibe64-assistant-dialog__actions,
  .vibe64-assistant-dialog__title {
    padding-inline: 1rem !important;
  }

}
</style>
