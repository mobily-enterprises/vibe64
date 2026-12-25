<template>
  <!-- Lays out by its own width, not the window's: a Dashboard pane is narrow beside the chat. -->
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
        @keydown.enter.prevent="submit"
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
        @keydown.enter.prevent="submit"
        @update:model-value="update('value', $event)"
      />
      <div class="runtime-config-add-form__controls">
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
          :disabled="!trimmedKey || disabled"
          color="primary"
          rounded="pill"
          type="button"
          variant="flat"
          @click="submit"
        >
          {{ buttonLabel }}
        </v-btn>
        <slot />
      </div>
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

// The key Add sends: a key of only spaces is none, so Add is not offered for it.
const trimmedKey = computed(() => String(entry.value.key || "").trim());

function update(field, value) {
  entry.value = { ...entry.value, [field]: value };
}

function submit() {
  // Enter in a field adds as the button does: not without a key, and not while the button is unavailable.
  if (!trimmedKey.value || props.busy || props.disabled) {
    return;
  }
  emit("add", { key: trimmedKey.value, secret: entry.value.secret === true, value: entry.value.value });
}
</script>

<style scoped>
.runtime-config-add-form {
  container: runtime-config-add / inline-size;
  min-width: 0;
}

/* M3 filled card: a tonal surface, no hairline box. Narrow: Key, Value, then Secret, Add and the host's extras on one
   short line (wrapping only if they cannot fit); nothing stretches to full width but the fields. */
.runtime-config-add-form__row {
  align-items: center;
  background: rgb(var(--v-theme-surface-container-low));
  border-radius: var(--v64-shape-md, 12px);
  display: grid;
  gap: var(--v64-space-2, 8px) var(--v64-space-3, 12px);
  grid-template-areas: "key" "value" "controls";
  grid-template-columns: minmax(0, 1fr);
  padding: var(--v64-space-2, 8px) var(--v64-space-3, 12px);
}

.runtime-config-add-form__row > .v-text-field:nth-child(1) {
  grid-area: key;
}

.runtime-config-add-form__row > .v-text-field:nth-child(2) {
  grid-area: value;
}

.runtime-config-add-form__controls {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: var(--v64-space-2, 8px);
  grid-area: controls;
  min-width: 0;
}

.runtime-config-add-form__controls > .v-checkbox {
  flex: 0 0 auto;
}

.runtime-config-add-form__row :deep(.v-field) {
  background: rgb(var(--v-theme-surface));
  border-radius: var(--v64-shape-sm, 8px);
}

.runtime-config-add-form__error {
  grid-column: 1 / -1;
  margin: 0;
}

/* From 26rem, Key and Value side by side above Secret, Add and the host's extras. */
@container runtime-config-add (min-width: 26rem) {
  .runtime-config-add-form__row {
    grid-template-areas: "key value" "controls controls";
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
  }
}

/* From 48rem, everything on one row; with the host's extras beside Add, from 60rem. */
@container runtime-config-add (min-width: 48rem) {
  .runtime-config-add-form__row:not(:has(.runtime-config-add-form__controls > :nth-child(3))) {
    grid-template-areas: "key value controls";
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto;
  }
}

@container runtime-config-add (min-width: 60rem) {
  .runtime-config-add-form__row {
    grid-template-areas: "key value controls";
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto;
  }

  .runtime-config-add-form__controls {
    flex-wrap: nowrap;
  }
}
</style>
