<template>
  <v-dialog
    :aria-labelledby="titleId"
    :model-value="modelValue"
    max-width="38rem"
    :persistent="pending"
    scrollable
    @update:model-value="!$event && close()"
  >
    <v-card class="vibe64-bring-in-dialog" rounded="xl">
      <v-card-title class="vibe64-bring-in-dialog__title">
        <span class="vibe64-bring-in-dialog__title-copy">
          <strong :id="titleId" class="text-title-large">Bring in a branch</strong>
          <small class="text-body-small">
            Merges the branch you choose into this session. Save then takes the merge to {{ sessionBranch || "the session’s branch" }}.
            Save your work first.
          </small>
        </span>
        <v-btn
          aria-label="Close bring in a branch dialog"
          :disabled="pending"
          icon="$close"
          title="Close"
          variant="text"
          @click="close"
        />
      </v-card-title>

      <v-card-text class="vibe64-bring-in-dialog__body">
        <v-skeleton-loader v-if="branches.isInitialLoading.value" type="list-item-two-line" />
        <v-alert v-else-if="branches.loadError.value" type="error" variant="tonal">
          {{ branches.loadError.value }}
          <v-btn variant="text" @click="branches.reload()">Try again</v-btn>
        </v-alert>
        <SelectField
          v-else
          v-model="branchName"
          v-model:search="branchSearch"
          searchable
          no-filter
          :items="branchItems"
          :loading="branches.isFetching.value"
          item-title="name"
          item-value="name"
          label="Branch to bring in"
          :hint="branchListHint"
          :persistent-hint="Boolean(branchListHint)"
          :disabled="pending"
          hide-details="auto"
        />
        <v-alert v-if="refusal" class="mt-3" type="error" variant="tonal">{{ refusal }}</v-alert>
      </v-card-text>

      <v-card-actions class="vibe64-bring-in-dialog__actions">
        <v-btn :disabled="pending" variant="text" @click="close">Cancel</v-btn>
        <v-btn
          v-pending="pending"
          color="primary"
          :disabled="!branchName"
          variant="flat"
          @click="submit"
        >
          {{ pending ? "Bringing in…" : "Bring in" }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup>
// Bring in a branch: choose another branch of the project's repository, found by searching on the server, and merge
// it into the session through its Update.
import { computed, onBeforeUnmount, ref, useId, watch } from "vue";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import SelectField from "@jskit-ai/http-web/client/components/SelectField";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { VIBE64_SESSIONS_API_SUFFIX, vibe64RepositoryApiPath } from "@/lib/vibe64SessionRequestConfig.js";

const props = defineProps({
  modelValue: Boolean,
  projectContext: { required: true, type: Object },
  // The session's own branch, which it cannot bring into itself.
  sessionBranch: { default: "", type: String },
  bringIn: {
    required: true,
    type: /** @type {import("vue").PropType<(fromBranch: string) => Promise<unknown>>} */ (Function)
  }
});
const emit = defineEmits(["update:modelValue"]);
const titleId = `vibe64-bring-in-dialog-${useId()}`;

// The list reads 10 branches at a time, those matching what the person types once typing pauses.
const BRANCH_PAGE = 10;
const BRANCH_TYPING_PAUSE_MS = 300;
const branchName = ref("");
const branchSearch = ref("");
const branchSearchAsked = ref("");
const pending = ref(false);
const refusal = ref("");
// The chosen branch's row, kept while a search's page does not list it.
const chosenBranch = ref(null);
let branchSearchTimer;

const branchPath = computed(() => scopedDevelopmentApiUrl(
  `${vibe64RepositoryApiPath(`/api${VIBE64_SESSIONS_API_SUFFIX}`)}/branches`, props.projectContext.slug));
const branches = useEndpointResource({
  path: branchPath,
  queryKey: computed(() => ["vibe64.branches", branchPath.value, branchSearchAsked.value]),
  readQuery: computed(() => ({ limit: BRANCH_PAGE, ...(branchSearchAsked.value ? { search: branchSearchAsked.value } : {}) })),
  enabled: computed(() => props.modelValue),
  // A search keeps the list shown while its page loads.
  queryOptions: { retry: false, placeholderData: (previous, previousQuery) => previousQuery?.queryKey?.[1] === branchPath.value ? previous : undefined },
  fallbackLoadError: "Repository branches could not load."
});
const mainBranch = computed(() => branches.data.value?.defaultBranch || props.projectContext.repository?.defaultBranch || "");
const branchRows = computed(() => (branches.data.value?.branches || [])
  .filter((item) => item.name !== props.sessionBranch));
const selectedBranch = computed(() => branchRows.value.find((item) => item.name === branchName.value) ||
  (chosenBranch.value?.name === branchName.value ? chosenBranch.value : undefined));
const branchItems = computed(() => selectedBranch.value && !branchRows.value.includes(selectedBranch.value)
  ? [selectedBranch.value, ...branchRows.value] : branchRows.value);
const branchListHint = computed(() => {
  const total = branches.data.value?.total;
  const listed = branches.data.value?.branches || [];
  if (!Number.isSafeInteger(total) || total <= listed.length) return "";
  // The server counts the session's own branch, which the dialog never offers.
  const offered = total - (listed.length > branchRows.value.length ? 1 : 0);
  return `Showing ${branchRows.value.length} of ${offered.toLocaleString()} branches. Type to search.`;
});

// A session on another branch most often brings in main.
function chooseMainBranch() {
  const main = mainBranch.value;
  if (!main || main === props.sessionBranch) return;
  branchName.value = main;
  chosenBranch.value = branchRows.value.find((item) => item.name === main) || { name: main };
}
watch(selectedBranch, (row) => {
  if (row) chosenBranch.value = row;
});
watch(() => branches.data.value, () => {
  if (!branchName.value) chooseMainBranch();
}, { immediate: true });
watch(branchSearch, (value) => {
  clearTimeout(branchSearchTimer);
  const words = String(value || "").trim().slice(0, 255);
  // The field shows the chosen branch's name once it is chosen: that is no search.
  branchSearchTimer = setTimeout(() => { branchSearchAsked.value = words === branchName.value ? "" : words; }, BRANCH_TYPING_PAUSE_MS);
});
watch(branchName, () => {
  refusal.value = "";
});
onBeforeUnmount(() => {
  clearTimeout(branchSearchTimer);
});

function close() {
  if (!pending.value) emit("update:modelValue", false);
}
async function submit() {
  if (pending.value || !branchName.value) return;
  pending.value = true;
  refusal.value = "";
  try {
    const result = await props.bringIn(branchName.value);
    // A refusal keeps the dialog open with its own words; an outcome the Update reports itself closes it.
    if (result?.ok === false) {
      refusal.value = result.error || "This branch could not be brought in.";
      return;
    }
    emit("update:modelValue", false);
  } finally {
    pending.value = false;
  }
}
watch(() => props.modelValue, (open) => {
  if (!open) return;
  branchSearch.value = "";
  branchSearchAsked.value = "";
  refusal.value = "";
  branchName.value = "";
  chosenBranch.value = null;
  chooseMainBranch();
}, { immediate: true });
</script>

<style scoped>
.vibe64-bring-in-dialog {
  border: 1px solid rgb(var(--v-theme-outline-variant));
}

.vibe64-bring-in-dialog__title {
  align-items: center;
  display: flex;
  gap: 0.5rem;
  justify-content: space-between;
  padding: 1rem 1.25rem 0.75rem;
}

.vibe64-bring-in-dialog__title-copy {
  display: grid;
  gap: 0.15rem;
}

.vibe64-bring-in-dialog__title-copy small {
  color: rgba(var(--v-theme-on-surface), 0.66);
  overflow-wrap: anywhere;
  white-space: normal;
}

.vibe64-bring-in-dialog__body {
  padding: 0.25rem 1.25rem 1rem !important;
}

.vibe64-bring-in-dialog__actions {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  gap: 0.5rem;
  justify-content: flex-end;
  padding: 0.75rem 1.25rem;
}

@media (max-width: 600px) {
  .vibe64-bring-in-dialog__body,
  .vibe64-bring-in-dialog__actions,
  .vibe64-bring-in-dialog__title {
    padding-inline: 1rem !important;
  }
}
</style>
