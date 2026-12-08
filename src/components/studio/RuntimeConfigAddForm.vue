<template>
  <!-- Wraps by its own width, not the window's: a Dashboard pane is narrow beside the chat. -->
  <div class="runtime-config-add-form">
    <section class="runtime-config-add-form__row" aria-label="Add a value">
      <v-text-field
        :model-value="entry.key"
        autocomplete="off"
        density="compact"
        hide-details
        label="Key"
        name="env-key"
        spellcheck="false"
        variant="outlined"
        @update:model-value="update('key', $event)"
      />
      <v-text-field
        :model-value="entry.value"
        :autocomplete="entry.secret ? 'new-password' : 'off'"
        :type="entry.secret ? 'password' : 'text'"
        density="compact"
        hide-details
        label="Value"
        spellcheck="false"
        variant="outlined"
        @update:model-value="update('value', $event)"
      />
      <v-checkbox
        :model-value="entry.secret"
        density="compact"
        hide-details
        label="Secret"
        @update:model-value="update('secret', $event === true)"
      />
      <!-- Pending while its own add saves (keeps focus, ignores a second press); disabled when it cannot run. -->
      <v-btn
        v-pending="busy"
        :disabled="!entry.key || disabled"
        color="primary"
        rounded="pill"
        type="button"
        variant="flat"
        @click="submit"
      >
        {{ buttonLabel }}
      </v-btn>
      <slot />
      <p v-if="error" class="runtime-config-add-form__error text-body-small text-error" role="alert">
        {{ error }}
      </p>
    </section>
  </div>
</template>

<script>
/** A new entry: no key or value yet, and Secret ticked, so a pasted value is hidden until the person says otherwise. */
export function emptyRuntimeConfigEntry() {
  return { key: "", secret: true, value: "" };
}
</script>

<script setup>
import { computed } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";

// The add row above a host's runtime config list: Key, Value, Secret and Add, with the host's extras after Add.
// A host that prefills or clears the row binds v-model; `add` carries the trimmed key, the value and Secret.
const entry = defineModel({ default: emptyRuntimeConfigEntry, type: Object });

const props = defineProps({
  // This add is saving: Add stays focusable, reads as unavailable and says so.
  busy: { default: false, type: Boolean },
  // Another save is running, so this add cannot run now.
  disabled: { default: false, type: Boolean },
  // Why the last add failed.
  error: { default: "", type: String },
  // The key already has a value, so Add replaces it.
  replacing: { default: false, type: Boolean }
});

const emit = defineEmits(["add"]);

const buttonLabel = computed(() => {
  if (props.busy) {
    return props.replacing ? "Replacing…" : "Adding…";
  }
  return props.replacing ? "Replace value" : "Add";
});

function update(field, value) {
  entry.value = { ...entry.value, [field]: value };
}

function submit() {
  const key = String(entry.value.key || "").trim();
  if (!key || props.busy) {
    return;
  }
  emit("add", { key, secret: entry.value.secret === true, value: entry.value.value });
}
</script>

<style scoped>
.runtime-config-add-form {
  container-type: inline-size;
  min-width: 0;
}

/* M3 filled card: a tonal surface, no hairline box. */
.runtime-config-add-form__row {
  align-items: center;
  background: rgb(var(--v-theme-surface-container-low));
  border-radius: var(--v64-shape-lg, 16px);
  display: flex;
  flex-wrap: wrap;
  gap: var(--v64-space-3, 12px);
  padding: var(--v64-space-4, 16px);
}

.runtime-config-add-form__row > .v-text-field:nth-child(1) {
  flex: 1.1 1 10rem;
}

.runtime-config-add-form__row > .v-text-field:nth-child(2) {
  flex: 1.4 1 12rem;
}

.runtime-config-add-form__row > .v-checkbox {
  flex: 0 0 auto;
}

.runtime-config-add-form__row :deep(.v-field) {
  background: rgb(var(--v-theme-surface));
  border-radius: var(--v64-shape-sm, 8px);
}

.runtime-config-add-form__error {
  flex: 1 1 100%;
  margin: 0;
}

/* Narrow (a phone, or the Dashboard pane beside the chat): one field per line, full width. */
@container (max-width: 40rem) {
  .runtime-config-add-form__row {
    align-items: stretch;
    flex-direction: column;
  }

  .runtime-config-add-form__row > .v-text-field:nth-child(n) {
    flex: 0 0 auto;
  }
}
</style>
