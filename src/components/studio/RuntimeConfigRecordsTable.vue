<template>
  <!-- One dense Material 3 list: a row per value (name, value, Secret chip, icon actions), dividers between rows on
    one tonal surface. Edit opens an inline editor on that row alone. -->
  <ul class="runtime-config-records-table">
    <li
      v-for="record in records"
      :key="recordKey(record)"
      class="runtime-config-records-table__row"
    >
      <div class="runtime-config-records-table__text">
        <button
          class="runtime-config-records-table__copy"
          type="button"
          @click="copyKey(record)"
        >
          <span class="runtime-config-records-table__name text-body-medium">{{ record.key }}</span>
          <!-- The name may be cut short, so the tooltip says it in full. -->
          <v-tooltip activator="parent" location="top" :open-delay="600" :text="`Copy ${record.key}`" />
        </button>
        <span class="runtime-config-records-table__detail text-body-small">
          <template v-if="recordIsSavedEnvValue(record)">
            <v-icon class="runtime-config-records-table__linked-icon" icon="$link" size="16" />
            <span class="runtime-config-records-table__value" :title="record.label">{{ record.label || "Linked" }}</span>
          </template>
          <span
            v-else
            class="runtime-config-records-table__value"
            :class="{ 'runtime-config-records-table__value--secret': record.secret && !secretIsRevealed(record) }"
            :title="record.secret && !secretIsRevealed(record) ? undefined : recordValueLabel(record)"
          >{{ recordValueLabel(record) }}</span>
          <v-chip
            v-if="record.secret"
            class="runtime-config-records-table__secret-chip"
            size="x-small"
            variant="tonal"
          >Secret</v-chip>
        </span>
      </div>

      <!-- Icon actions keep their own name and tooltip; each is pending (focusable, says what it is doing) while its
        own action runs, never a spinner. -->
      <div class="runtime-config-records-table__actions">
        <v-btn
          v-if="secretRevealable(record)"
          v-pending="secretRevealBusyKey === record.key"
          :aria-label="secretVisibilityLabel(record)"
          :disabled="Boolean(secretRevealBusyKey) && secretRevealBusyKey !== record.key"
          density="comfortable"
          icon
          size="small"
          type="button"
          variant="text"
          @click="toggleSecretVisibility(record)"
        >
          <v-icon :icon="secretIsRevealed(record) ? '$visibilityOff' : '$visibility'" />
          <v-tooltip activator="parent" location="top" :text="secretVisibilityAction(record)" />
        </v-btn>
        <template v-if="showActions">
          <component
            :is="savedValues.component"
            v-if="savedValues"
            :environment="savedValueEnvironment(environmentLabel)"
            :has-value="record.valuePresent === true"
            placement="env-row"
            :project-slug="projectSlug"
            :secret="record.secret === true"
            :variable="record.key"
            @changed="$emit('saved-value-changed')"
          />
          <template v-if="!recordIsSavedEnvValue(record)">
            <v-btn
              :aria-expanded="rowEditing(record)"
              :aria-label="`Edit ${record.key}`"
              :data-edit-for="recordKey(record)"
              density="comfortable"
              icon
              size="small"
              type="button"
              variant="text"
              @click="toggleEdit(record)"
            >
              <v-icon icon="$edit" />
              <v-tooltip activator="parent" location="top" text="Edit" />
            </v-btn>
            <v-btn
              v-pending="rowPending(record, 'remove')"
              :aria-label="rowPending(record, 'remove') ? `Removing ${record.key}…` : `Remove ${record.key}`"
              :disabled="writeBusy && !rowPending(record, 'remove')"
              density="comfortable"
              icon
              size="small"
              type="button"
              variant="text"
              @click="removeRecord(record)"
            >
              <v-icon icon="$delete" />
              <v-tooltip activator="parent" location="top" :text="rowPending(record, 'remove') ? 'Removing…' : 'Remove'" />
            </v-btn>
          </template>
        </template>
      </div>

      <div
        v-if="rowEditing(record)"
        class="runtime-config-records-table__editor"
        @keydown.esc="cancelEdit(record)"
      >
        <v-text-field
          :error-messages="rowError(record)"
          :hide-details="!rowError(record)"
          :autocomplete="record.secret ? 'new-password' : 'off'"
          autofocus
          :model-value="editorValue(record)"
          :type="record.secret ? 'password' : 'text'"
          density="compact"
          label="New value"
          spellcheck="false"
          variant="outlined"
          @keydown.enter.prevent="saveRecord(record)"
          @update:model-value="setDraftValue(record, $event)"
        />
        <span class="runtime-config-records-table__editor-actions">
          <v-btn
            type="button"
            variant="text"
            @click="cancelEdit(record)"
          >
            Cancel
          </v-btn>
          <v-btn
            v-pending="rowPending(record, 'save')"
            :disabled="!draftTouched(record) || (writeBusy && !rowPending(record, 'save'))"
            color="primary"
            type="button"
            variant="flat"
            @click="saveRecord(record)"
          >
            {{ rowPending(record, 'save') ? "Saving…" : "Save" }}
          </v-btn>
        </span>
      </div>
      <p
        v-else-if="rowError(record)"
        class="runtime-config-records-table__error text-body-small text-error"
        role="alert"
      >
        {{ rowError(record) }}
      </p>
      <p
        v-if="copyNote.key === recordKey(record)"
        class="runtime-config-records-table__copy-note text-body-small"
        role="status"
      >
        {{ copyNote.message }}
      </p>
    </li>
  </ul>
</template>

<script>
/** Rows without actions (system values) write nothing. */
function writeNothing() {}
</script>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useVibe64ProjectSlug } from "@/composables/useVibe64ProjectScope.js";
import { writeClipboardText } from "@/lib/clipboard.js";
import {
  recordIsSavedEnvValue,
  savedEnvValueEnvironment as savedValueEnvironment,
  useVibe64SavedEnvValues
} from "@/lib/vibe64SavedEnvValues.js";

const emit = defineEmits([
  "hide-secret",
  "reveal-secret",
  "saved-value-changed"
]);

const props = defineProps({
  environmentLabel: {
    default: "environment",
    type: String
  },
  // The parent's @remove-record and @save-record handlers arrive as these
  // props, so a row can await its own write: it alone shows progress, keeps
  // its typed value until the save succeeds and shows a thrown error inline.
  // A save should resolve once written; the row shows the saved value until
  // the refreshed records arrive.
  onRemoveRecord: {
    default: writeNothing,
    type: Function
  },
  onSaveRecord: {
    default: writeNothing,
    type: Function
  },
  records: {
    default: () => [],
    type: Array
  },
  revealedSecrets: {
    default: () => ({}),
    type: Object
  },
  // Another write to the same Env is in flight: rows wait, without progress.
  saveBusy: {
    default: false,
    type: Boolean
  },
  secretRevealBusyKey: {
    default: "",
    type: String
  },
  secretRevealEnabled: {
    default: false,
    type: Boolean
  },
  showActions: {
    default: false,
    type: Boolean
  }
});

const draftValues = ref({});
// The one row whose inline editor is open, by recordKey.
const editingKey = ref("");
// The one row whose write is in flight ({ key, action }) and each row's error.
const pendingRow = ref(null);
const rowErrors = ref({});
// Values saved here, shown until the quiet refresh brings the new records.
const savedRowValues = ref({});
watch(() => props.records, () => {
  savedRowValues.value = {};
});
const writeBusy = computed(() => props.saveBusy || Boolean(pendingRow.value));
const projectSlug = useVibe64ProjectSlug();
const savedValues = useVibe64SavedEnvValues();

function recordKey(record = {}) {
  return `${record.scope || props.environmentLabel}:${record.key || ""}`;
}

function draftTouched(record = {}) {
  return Object.hasOwn(draftValues.value, recordKey(record));
}

function draftValue(record = {}) {
  return draftTouched(record)
    ? draftValues.value[recordKey(record)]
    : "";
}

function setDraftValue(record = {}, value = "") {
  draftValues.value = {
    ...draftValues.value,
    [recordKey(record)]: String(value ?? "")
  };
  setRowError(recordKey(record), "");
}

function rowEditing(record = {}) {
  return editingKey.value === recordKey(record);
}

// What the editor shows: the typed value, else empty for a secret and the current value for a plain one. Save stays
// off until the person types, and sends only what they typed, as the always-open New value field did. A value with a
// line break opens empty too: the one-line field would drop its breaks, so an edit would save it changed.
function editorValue(record = {}) {
  if (draftTouched(record)) return draftValue(record);
  const current = record.secret ? "" : recordValueLabel(record);
  return /[\r\n]/u.test(current) ? "" : current;
}

function dropDraft(key = "") {
  const { [key]: _dropped, ...others } = draftValues.value;
  draftValues.value = others;
}

function closeEdit(record = {}) {
  const key = recordKey(record);
  if (editingKey.value !== key) return;
  editingKey.value = "";
  void nextTick(() => {
    if (typeof document === "undefined") return;
    document.querySelector(`[data-edit-for="${CSS.escape(key)}"]`)?.focus();
  });
}

// Cancel and Escape drop what was typed and its error.
function cancelEdit(record = {}) {
  const key = recordKey(record);
  dropDraft(key);
  setRowError(key, "");
  closeEdit(record);
}

function toggleEdit(record = {}) {
  if (rowEditing(record)) {
    cancelEdit(record);
  } else {
    editingKey.value = recordKey(record);
  }
}

function rowPending(record = {}, action = "") {
  return pendingRow.value?.key === recordKey(record) && pendingRow.value.action === action;
}

function rowError(record = {}) {
  return rowErrors.value[recordKey(record)] || "";
}

function setRowError(key = "", message = "") {
  const { [key]: _previous, ...others } = rowErrors.value;
  rowErrors.value = message ? { ...others, [key]: message } : others;
}

async function runRowWrite(record, action, write, fallbackError) {
  const key = recordKey(record);
  pendingRow.value = { action, key };
  setRowError(key, "");
  try {
    await write();
    return true;
  } catch (error) {
    setRowError(key, String(error?.message || fallbackError));
    return false;
  } finally {
    pendingRow.value = null;
  }
}

function recordValueLabel(record = {}) {
  const saved = Object.hasOwn(savedRowValues.value, recordKey(record));
  if (record.secret) {
    return secretIsRevealed(record)
      ? String(props.revealedSecrets[record.key] ?? "")
      : (record.valuePresent || saved ? "••••••••" : "");
  }
  return String(saved ? savedRowValues.value[recordKey(record)] : record.value ?? "");
}

function secretIsRevealed(record = {}) {
  return Boolean(record.key) && Object.hasOwn(props.revealedSecrets, record.key);
}

// A present secret the person may reveal, never one filled from a saved value.
function secretRevealable(record = {}) {
  return props.secretRevealEnabled && record.secret === true && record.valuePresent === true && !recordIsSavedEnvValue(record);
}

function secretRevealPending(record = {}) {
  return Boolean(record.key) && props.secretRevealBusyKey === record.key;
}

function secretVisibilityAction(record = {}) {
  if (secretRevealPending(record)) {
    return "Revealing…";
  }
  return secretIsRevealed(record) ? "Hide" : "Reveal";
}

// The accessible name starts with the visible label, so a voice command can say it.
function secretVisibilityLabel(record = {}) {
  const key = record.key || "secret";
  return secretRevealPending(record) ? `Revealing ${key}…` : `${secretVisibilityAction(record)} ${key}`;
}

function toggleSecretVisibility(record = {}) {
  emit(secretIsRevealed(record) ? "hide-secret" : "reveal-secret", record);
}

async function saveRecord(record = {}) {
  if (!props.showActions || !draftTouched(record) || writeBusy.value) {
    return false;
  }
  const key = recordKey(record);
  const value = draftValue(record);
  const saved = await runRowWrite(record, "save", () => props.onSaveRecord({
    record,
    value
  }), `${record.key || "The value"} could not be saved.`);
  if (saved) {
    savedRowValues.value = { ...savedRowValues.value, [key]: value };
  }
  // The typed value stays until it is saved, and an edit typed meanwhile stays.
  if (saved && draftValues.value[key] === value) {
    dropDraft(key);
    closeEdit(record);
  }
  return saved;
}

async function removeRecord(record = {}) {
  if (!props.showActions || writeBusy.value) {
    return false;
  }
  return runRowWrite(record, "remove", () => props.onRemoveRecord(record),
    `${record.key || "The value"} could not be removed.`);
}

// What the last copy of a value's name did, said on its row: Copied for a moment, or why it failed until the next copy.
const copyNote = ref({ key: "", message: "" });
let copyNoteTimer = null;
onBeforeUnmount(() => clearTimeout(copyNoteTimer));

async function copyKey(record = {}) {
  const key = recordKey(record);
  const name = String(record.key || "");
  clearTimeout(copyNoteTimer);
  try {
    await writeClipboardText(name);
    copyNote.value = { key, message: `Copied ${name}.` };
    copyNoteTimer = setTimeout(() => {
      if (copyNote.value.key === key) copyNote.value = { key: "", message: "" };
    }, 3000);
  } catch {
    // The browser refuses without the person's permission or while the page is not focused.
    copyNote.value = { key, message: `The browser would not copy it. Select ${name} here and copy it yourself.` };
  }
}
</script>

<style scoped>
/* The layout follows the list's own width, not the viewport: beside an open chat the pane is narrow even on a wide
   screen. Each value is one line (name, value, chip, actions); nothing scrolls sideways. */
.runtime-config-records-table {
  background: rgb(var(--v-theme-surface-container));
  border-radius: var(--v64-shape-md, 12px);
  container: runtime-config-records / inline-size;
  list-style: none;
  margin: 0;
  min-width: 0;
  overflow: hidden;
  padding: 0;
  width: 100%;
}

.runtime-config-records-table__row {
  align-items: center;
  column-gap: 8px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 48px;
  padding: 4px 4px 4px 16px;
}

.runtime-config-records-table__row + .runtime-config-records-table__row {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
}

.runtime-config-records-table__text {
  align-items: baseline;
  column-gap: 12px;
  display: flex;
  min-width: 0;
}

.runtime-config-records-table__copy {
  appearance: none;
  background: none;
  border: 0;
  border-radius: var(--v64-shape-xs, 4px);
  color: rgb(var(--v-theme-on-surface));
  cursor: pointer;
  flex: 0 1 auto;
  max-width: 60%;
  min-width: 0;
  padding: 0;
  text-align: left;
}

.runtime-config-records-table__copy:hover .runtime-config-records-table__name {
  text-decoration: underline;
}

.runtime-config-records-table__copy:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}

.runtime-config-records-table__name {
  display: block;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.runtime-config-records-table__detail {
  align-items: center;
  color: rgb(var(--v-theme-on-surface-variant));
  display: flex;
  flex: 1 1 0;
  gap: 6px;
  min-width: 0;
}

.runtime-config-records-table__value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.runtime-config-records-table__value--secret {
  letter-spacing: 0.1em;
}

.runtime-config-records-table__linked-icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
}

.runtime-config-records-table__secret-chip {
  flex: 0 0 auto;
}

.runtime-config-records-table__actions {
  align-items: center;
  display: flex;
  justify-content: flex-end;
}

.runtime-config-records-table__editor {
  align-items: flex-start;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  grid-column: 1 / -1;
  padding: 4px 12px 8px 0;
}

.runtime-config-records-table__editor > .v-input {
  flex: 1 1 14rem;
  min-width: 0;
}

.runtime-config-records-table__editor-actions {
  align-items: center;
  display: inline-flex;
  gap: 4px;
  margin-inline-start: auto;
  min-height: 40px;
}

.runtime-config-records-table__error,
.runtime-config-records-table__copy-note {
  grid-column: 1 / -1;
  margin: 0 0 6px;
}

.runtime-config-records-table__copy-note {
  color: rgb(var(--v-theme-on-surface-variant));
  user-select: text;
}

/* A very narrow pane: the value wraps under the name; the actions stay at the end of the row. */
@container runtime-config-records (max-width: 24rem) {
  .runtime-config-records-table__text {
    align-items: flex-start;
    flex-direction: column;
    padding-block: 4px;
  }

  .runtime-config-records-table__copy {
    max-width: 100%;
  }

  .runtime-config-records-table__detail {
    width: 100%;
  }
}
</style>
