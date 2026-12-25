<template>
  <v-btn
    ref="button"
    :aria-busy="createSessionRunning ? 'true' : undefined"
    :aria-disabled="creationUnavailable ? 'true' : undefined"
    :aria-label="buttonAriaLabel"
    :block="block"
    :class="[
      buttonClass,
      { 'studio-ai-sessions__create-button--unavailable': creationUnavailable }
    ]"
    :disabled="createSessionRunning"
    :icon="iconOnly ? true : undefined"
    :prepend-icon="iconOnly ? undefined : '$add'"
    :size="size"
    :title="buttonTitle"
    :variant="variant"
    @click="requestCreateSession"
  >
    <v-icon v-if="iconOnly" icon="$add" />
    <template v-if="!iconOnly">{{ buttonLabel }}</template>
  </v-btn>

  <v-snackbar
    v-if="reasonShown"
    v-model="reasonShown"
    class="studio-ai-sessions__create-reason"
    location="bottom center"
    role="status"
    :timeout="6000"
  >
    {{ buttonTitle }}
  </v-snackbar>

  <Vibe64AssistantSessionDialog
    v-model="dialogOpen"
    :toolbar="toolbar"
    @created="handleCreated"
  />
</template>

<script setup>
import { computed, ref } from "vue";

import Vibe64AssistantSessionDialog from "@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue";
import {
  focusCreatedVibe64SessionTab
} from "@/lib/vibe64SessionFocus.js";

const props = defineProps({
  ariaLabel: {
    default: "",
    type: String
  },
  block: {
    default: false,
    type: Boolean
  },
  buttonClass: {
    default: "",
    type: [Array, Object, String]
  },
  iconOnly: {
    default: true,
    type: Boolean
  },
  label: {
    default: "New session",
    type: String
  },
  size: {
    default: "small",
    type: String
  },
  toolbar: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionPanel.js").Vibe64SessionToolbarContract>} */ (Object)
  },
  variant: {
    default: "flat",
    type: String
  }
});

const button = ref(null);
const dialogOpen = ref(false);
// A press while creating is unavailable says why, where touch and keyboard people see it: a hover title is not enough.
const reasonShown = ref(false);
const createSessionRunning = computed(() => props.toolbar.createSessionRunning === true);
const creationUnavailable = computed(() => (
  !createSessionRunning.value && props.toolbar.canCreateSession !== true
));
const buttonAriaLabel = computed(() => {
  if (createSessionRunning.value) {
    return "Creating session…";
  }
  const label = String(props.ariaLabel || props.label || "New session").trim();
  return creationUnavailable.value && buttonTitle.value
    ? `${label}. ${buttonTitle.value}`
    : label;
});
const buttonLabel = computed(() => (
  createSessionRunning.value ? "Creating session…" : props.label
));
const buttonTitle = computed(() => (
  createSessionRunning.value
    ? "Creating session…"
    : String(props.toolbar.createSessionTitle || props.ariaLabel || props.label || "New session").trim()
));
function requestCreateSession() {
  if (creationUnavailable.value) {
    reasonShown.value = true;
    return;
  }
  if (createSessionRunning.value) {
    return;
  }
  dialogOpen.value = true;
}

// The dialog reports a created session's response.
function handleCreated(response) {
  if (response.sessionId) {
    void focusCreatedVibe64SessionTab(response.sessionId);
  }
}

</script>

<style scoped>
.studio-ai-sessions__create-button {
  background: var(--studio-control-rest-bg, rgb(var(--v-theme-surface-container-high))) !important;
  border: 1px solid transparent;
  border-radius: 999px;
  box-shadow: none !important;
  color: rgb(var(--v-theme-primary)) !important;
  height: 3rem;
  min-height: 3rem;
  min-width: 3rem;
  overflow: visible;
  position: relative;
  width: 3rem;
}

.studio-ai-sessions__create-button:hover {
  background: var(--studio-control-active-bg, rgb(var(--v-theme-secondary-container))) !important;
}

.studio-ai-sessions__create-button :deep(.v-icon) {
  color: currentColor;
  font-size: 1.15rem;
}

.studio-ai-sessions__create-button--attention:not(.v-btn--disabled) {
  border-color: color-mix(in srgb, rgb(var(--v-theme-primary)) 36%, transparent);
}

.studio-ai-sessions__create-button--attention:not(.v-btn--disabled)::after {
  /* Three rings call attention, then the button rests. */
  animation: studio-ai-session-create-pulse 6s ease-out 3;
  border: 2px solid currentColor;
  border-radius: inherit;
  content: "";
  inset: -0.18rem;
  opacity: 0;
  pointer-events: none;
  position: absolute;
  transform: scale(1) translateZ(0);
  transform-origin: center;
  will-change: opacity, transform;
}

.studio-ai-sessions__preview-create-button {
  background: var(--studio-control-active-bg, rgb(var(--v-theme-secondary-container))) !important;
  border: 1px solid transparent;
  border-radius: var(--studio-control-radius, 7px);
  box-shadow: none !important;
  color: var(--studio-control-text, rgb(var(--v-theme-on-surface))) !important;
  font-weight: 500;
  letter-spacing: 0;
  min-height: 3rem;
  min-width: 12rem;
}

.studio-ai-sessions__preview-create-button:hover {
  background: var(--studio-control-rest-bg, rgb(var(--v-theme-surface-container-high))) !important;
}

.studio-ai-sessions__create-button--unavailable {
  cursor: not-allowed;
  opacity: var(--v-disabled-opacity, 0.38);
}

.studio-ai-sessions__create-button--unavailable:hover {
  background: var(--studio-control-rest-bg, rgb(var(--v-theme-surface-container-high))) !important;
}

@keyframes studio-ai-session-create-pulse {
  0% {
    opacity: 0.48;
    transform: scale(1) translateZ(0);
  }

  14% {
    opacity: 0;
    transform: scale(1.34) translateZ(0);
  }

  100% {
    opacity: 0;
    transform: scale(1.34) translateZ(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .studio-ai-sessions__create-button--attention:not(.v-btn--disabled)::after {
    animation: none;
  }
}

</style>
