<template>
  <section class="env-panel">
    <Vibe64DashboardPageHeader
      description="Values supplied to this project's Preview and other development processes."
      icon="$settingsApplications"
      title="Development Env"
    >
      <template #meta>
        <v-chip
          v-if="envConfigSourceLabel"
          class="env-panel__source"
          label
          size="small"
          variant="tonal"
        >
          {{ envConfigSourceLabel }}
        </v-chip>
      </template>
      <template #actions>
        <v-btn
          v-pending="downloadBusy"
          :disabled="envInitialLoading"
          prepend-icon="$download"
          rounded="pill"
          type="button"
          variant="tonal"
          @click="downloadDotenv"
        >
          {{ downloadBusy ? "Downloading .env…" : "Download .env" }}
        </v-btn>
        <v-btn
          v-pending="refreshBusy"
          prepend-icon="$refresh"
          rounded="pill"
          type="button"
          variant="tonal"
          @click="refresh"
        >
          {{ refreshBusy ? "Refreshing…" : "Refresh" }}
        </v-btn>
      </template>
    </Vibe64DashboardPageHeader>

    <!-- A host that keeps other Env sets elsewhere links to them here; public fills nothing. -->
    <slot name="related" />

    <Vibe64AsyncModuleState
      v-if="envInitialLoading || envLoadError"
      label="Env"
      :loading="envInitialLoading"
      :message="envLoadError || 'Loading Env.'"
      min-height="12rem"
      @reload="reloadPage"
      @retry="refresh"
    />

    <template v-else>
      <v-alert
        v-if="downloadError"
        class="env-panel__alert"
        closable
        density="compact"
        type="error"
        variant="tonal"
        @click:close="downloadError = ''"
      >
        {{ downloadError }}
      </v-alert>

      <v-alert
        v-if="envUnavailable"
        class="env-panel__alert"
        type="info"
        variant="tonal"
        density="compact"
      >
        {{ envUnavailableMessage }}
      </v-alert>

      <v-alert
        v-if="missingRecords.length"
        class="env-panel__alert"
        type="warning"
        variant="tonal"
        density="compact"
      >
        Missing {{ environmentLabel }} value(s): {{ missingRecords.map((record) => record.key).join(", ") }}
      </v-alert>

      <section v-if="expectedMissingRecords.length" class="env-panel__expected">
        <div class="env-panel__section-heading env-panel__section-heading--inline">
          <h2>Expected user values</h2>
          <v-chip size="x-small" variant="tonal">
            {{ expectedMissingRecords.length }}
          </v-chip>
        </div>
        <div class="env-panel__expected-keys">
          <v-btn
            v-for="record in expectedMissingRecords"
            :key="`expected:${record.key}`"
            size="small"
            type="button"
            variant="tonal"
            @click="selectExpectedRecord(record)"
          >
            {{ record.key }}
          </v-btn>
        </div>
      </section>

      <v-alert v-if="existingNewValue" type="info" variant="tonal">
        {{ newValue.key }} already has a value. Saving replaces this value in development; other Env values stay unchanged.
      </v-alert>
      <RuntimeConfigAddForm
        v-model="newValue"
        :busy="addBusy"
        :disabled="saveBusy && !addBusy"
        :error="addError"
        :replacing="existingNewValue"
        @add="saveNewValue"
      >
        <component
          :is="savedValues.component"
          v-if="savedValues"
          :environment="savedValueEnvironment(environmentLabel)"
          :has-value="existingNewValue"
          placement="env-add"
          :project-slug="projectSlug"
          :secret="newValue.secret === true"
          :variable="String(newValue.key || '').trim()"
          @changed="savedValueChanged"
        />
      </RuntimeConfigAddForm>

      <RuntimeConfigRecordsView
        editable-empty-text="No user Env values."
        editable-title="User values"
        :environment-label="environmentLabel"
        :records="records"
        :revealed-secrets="revealedSecrets"
        :save-busy="saveBusy"
        :secret-reveal-busy-key="secretRevealBusyKey"
        secret-reveal-enabled
        system-title="System values"
        @hide-secret="hideSecret"
        @remove-record="requestRemoveRecord"
        @reveal-secret="revealSecret"
        @save-record="saveRecord"
        @saved-value-changed="reloadEnv"
      />
    </template>

    <v-dialog
      v-model="removeConfirmOpen"
      max-width="30rem"
    >
      <v-card>
        <v-card-title>Remove Env value?</v-card-title>
        <v-card-text>
          <code>{{ pendingRemovalKey }}</code> will no longer be supplied to this
          project's development processes.
          <v-alert
            v-if="removeError"
            class="mt-3"
            density="compact"
            type="error"
            variant="tonal"
          >
            {{ removeError }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            :disabled="saveBusy"
            type="button"
            variant="text"
            @click="cancelRemoveRecord"
          >
            Cancel
          </v-btn>
          <v-btn
            v-pending="saveBusy"
            color="error"
            type="button"
            variant="flat"
            @click="confirmRemoveRecord"
          >
            {{ saveBusy ? "Removing…" : "Remove" }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </section>
</template>

<script setup>
import { computed, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import Vibe64AsyncModuleState from "@/components/common/Vibe64AsyncModuleState.vue";
import Vibe64DashboardPageHeader from "@/components/studio/Vibe64DashboardPageHeader.vue";
import RuntimeConfigAddForm, { emptyRuntimeConfigEntry } from "@/components/studio/RuntimeConfigAddForm.vue";
import RuntimeConfigRecordsView from "@/components/studio/RuntimeConfigRecordsView.vue";
import {
  PROJECT_ENVIRONMENT_LABEL,
  recordEditable,
  useVibe64ProjectEnv
} from "@/composables/useVibe64ProjectEnv.js";
import {
  savedEnvValueEnvironment as savedValueEnvironment,
  useVibe64SavedEnvValues
} from "@/lib/vibe64SavedEnvValues.js";
import {
  useVibe64ProjectSlug
} from "@/composables/useVibe64ProjectScope.js";
import {
  useVibe64SessionSelection
} from "@/composables/useVibe64SessionSelection.js";
import { reloadPage } from "@/lib/browser.js";
import { envValueWithoutFinalLineEnding } from "@local/vibe64-project/shared/contracts";

const projectSlug = useVibe64ProjectSlug();
const sessionSelection = useVibe64SessionSelection({
  projectSlug
});
const selectedSessionId = sessionSelection.selectedId;
const savedValues = useVibe64SavedEnvValues();
const newValue = ref(emptyRuntimeConfigEntry());
const route = useRoute();
watch(() => [route.query.prefillKey, route.query.prefillValue, route.query.prefillSecret], ([key, value, secret]) => {
  if (typeof key !== "string" || !/^[A-Z_][A-Z0-9_]*$/u.test(key) || key.length > 200) return;
  if (secret === "true") {
    // A secret is entered here, never supplied in a navigation URL.
    newValue.value = { key, value: "", secret: true };
  } else if (value === undefined || (typeof value === "string" && value.length <= 4096)) {
    newValue.value = { key, value: value ?? "", secret: false };
  }
}, { immediate: true });
const pendingRemoval = ref(null);

const {
  downloadBusy,
  downloadDotenv,
  downloadError,
  envConfigSourceLabel,
  envInitialLoading,
  envLoadError,
  envUnavailable,
  envUnavailableMessage,
  expectedMissingRecords,
  hideSecret,
  missingRecords,
  records,
  refresh,
  refreshBusy,
  reloadEnv,
  revealedSecrets,
  revealSecret,
  saveBusy,
  saveValues,
  secretRevealBusyKey
} = useVibe64ProjectEnv({ projectSlug, selectedSessionId });

const addBusy = ref(false);
const addError = ref("");
const removeError = ref("");
watch([projectSlug, selectedSessionId], () => {
  addError.value = "";
});
const removeConfirmOpen = computed({
  get: () => Boolean(pendingRemoval.value),
  set: (open) => {
    if (!open && !saveBusy.value) {
      pendingRemoval.value = null;
    }
  }
});
const pendingRemovalKey = computed(() => String(pendingRemoval.value?.key || ""));
const existingNewValue = computed(() => records.value.some((record) =>
  record.key === String(newValue.value.key || "").trim() && record.valuePresent === true));
const environmentLabel = PROJECT_ENVIRONMENT_LABEL;

function selectExpectedRecord(record = {}) {
  const key = String(record.key || "").trim();
  if (!key) {
    return;
  }
  newValue.value = {
    key,
    secret: record.secret === true,
    value: ""
  };
}

async function saveRecord({
  record = {},
  value = ""
} = {}) {
  if (!recordEditable(record)) {
    return;
  }
  await saveValues({
    [record.key]: {
      secret: record.secret === true,
      value
    }
  }, { waitForRefresh: false });
}

function requestRemoveRecord(record = {}) {
  if (!recordEditable(record)) {
    return;
  }
  removeError.value = "";
  pendingRemoval.value = record;
}

function cancelRemoveRecord() {
  if (!saveBusy.value) {
    pendingRemoval.value = null;
  }
}

async function confirmRemoveRecord() {
  const record = pendingRemoval.value;
  if (!recordEditable(record)) {
    pendingRemoval.value = null;
    return;
  }
  removeError.value = "";
  try {
    await saveValues({
      [record.key]: {
        remove: true
      }
    });
    pendingRemoval.value = null;
  } catch (error) {
    removeError.value = String(error?.message || `${record.key} could not be removed.`);
  }
}

async function saveNewValue() {
  const key = String(newValue.value.key || "").trim();
  if (!key) {
    return;
  }
  addBusy.value = true;
  addError.value = "";
  try {
    // Typing and pasting cannot leave a line break in this single-line field,
    // but a prefill link can; like the agent's env set, it drops a final one.
    await saveValues({
      [key]: {
        secret: newValue.value.secret === true,
        value: envValueWithoutFinalLineEnding(newValue.value.value)
      }
    });
    newValue.value = emptyRuntimeConfigEntry();
  } catch (error) {
    addError.value = String(error?.message || `${key} could not be saved.`);
  } finally {
    addBusy.value = false;
  }
}

async function savedValueChanged() {
  newValue.value = emptyRuntimeConfigEntry();
  await reloadEnv();
}
</script>

<style scoped>
.env-panel {
  display: grid;
  gap: var(--v64-space-4, 16px);
  min-width: 0;
}

.env-panel__source {
  font-weight: 600;
}

.env-panel__alert {
  border-radius: var(--v64-shape-md, 12px);
}

/* M3 filled card: a tonal surface, no hairline box. */
.env-panel__expected {
  background: rgb(var(--v-theme-surface-container-low));
  border-radius: var(--v64-shape-lg, 16px);
  display: grid;
  gap: var(--v64-space-2, 8px);
  min-width: 0;
  overflow: hidden;
}

.env-panel__section-heading {
  align-items: center;
  display: flex;
  gap: var(--v64-space-2, 8px);
  justify-content: space-between;
  padding: var(--v64-space-3, 12px) var(--v64-space-4, 16px) 0;
}

.env-panel__section-heading--inline {
  justify-content: flex-start;
}

.env-panel__section-heading h2 {
  font: var(--v64-type-title-md, 600 1rem/1.5rem system-ui, sans-serif);
  letter-spacing: 0;
  margin: 0;
}

.env-panel__expected-keys {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: var(--v64-space-2, 8px);
  padding: 0 var(--v64-space-4, 16px) var(--v64-space-4, 16px);
}
</style>
