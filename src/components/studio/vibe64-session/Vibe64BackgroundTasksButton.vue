<template>
  <!-- A Material 3 toggle (aria-expanded) drawn as the host's tests icon is: a round icon button as big as the row's
       other icons, a text one in on-surface-variant while its panel is closed and filled on the primary colour while it
       is open (as the tests icon is while its row shows). The count is Material 3's large badge (16dp, label-small) at
       the icon's top-end corner, overlapping the figure only slightly, inside the button, whose name says it, so screen
       readers skip it. Its own live region is off: on the plan line, a polite status, its name and its showing never
       make that line be read again. While the turn works and runs no background
       task, the button keeps its place unseen and out of reach (reserved), so the icons after it never slide. -->
  <v-btn
    :id="reserved ? undefined : buttonId"
    ref="self"
    class="vibe64-background-tasks-button"
    :class="{ 'vibe64-background-tasks-button--reserved': reserved }"
    icon
    size="small"
    :variant="state.open ? 'flat' : 'text'"
    :color="state.open ? 'primary' : 'on-surface-variant'"
    :aria-label="state.buttonLabel"
    :title="reserved ? undefined : state.buttonLabel"
    :aria-expanded="String(state.open)"
    aria-live="off"
    :aria-controls="panelId"
    :aria-hidden="reserved ? 'true' : undefined"
    :inert="reserved || undefined"
    :tabindex="reserved ? -1 : undefined"
    data-testid="vibe64-background-tasks-icon"
    @click="state.toggleOpen()"
    @keydown.esc="closeOnEscape"
  >
    <v-badge
      class="vibe64-background-tasks-button__badge"
      :model-value="Boolean(state.count)"
      :content="state.count"
      max="99"
      color="error"
      offset-x="-6"
      offset-y="-6"
      aria-live="off"
    >
      <v-icon icon="$directionsRun" />
    </v-badge>
  </v-btn>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { chatOf, focusChatComposer, shown } from "@/lib/vibe64ChatFocus.js";

// The icon that says the AI has background tasks and opens or closes their panel (Vibe64BackgroundTasksPanel.vue):
// right of the host's tests icon wherever that is (beside the plan line's actions, or after the chat mode button), in
// its place where there is none. Shown while the turn's working line speaks for its background tasks, and kept in its
// place, unseen, for the rest of the turn. Focus never falls to the page: the icon going, or hidden, with focus on it
// hands focus to the icon in its new place (the plan line's or the message box's), else to the message box.
const props = defineProps({
  state: {
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64BackgroundItems.js").Vibe64BackgroundItemsState>} */ (Object),
    required: true
  },
  // The panel it opens, for aria-controls, and its own id, where the panel gives focus back as it closes.
  panelId: { type: String, required: true },
  buttonId: { type: String, required: true }
});
const reserved = computed(() => !props.state.visible);
const self = ref(null);

/** Escape on the icon closes an open label tooltip, else its open panel, and only then is taken. @param {KeyboardEvent} event */
function closeOnEscape(event) {
  if (!props.state.open) return;
  event.stopPropagation();
  if (props.state.closeTooltips()) return;
  props.state.close();
}

/** The button, if it has focus. */
function focusedButton() {
  const button = self.value?.$el;
  return button && button.ownerDocument.activeElement === button ? button : null;
}

/** After the change has drawn: the icon in its place, if one shows, else its chat's message box. */
function handOn(button) {
  const page = button.ownerDocument;
  const chat = chatOf(button);
  void nextTick(() => {
    const icon = page.getElementById(props.buttonId);
    if (shown(icon)) icon.focus();
    else focusChatComposer(chat);
  });
}

// Read before the button changes, while it still has focus.
watch(reserved, (isReserved) => {
  const button = focusedButton();
  if (isReserved && button) handOn(button);
}, { flush: "pre" });
onBeforeUnmount(() => {
  const button = focusedButton();
  if (button) handOn(button);
});
</script>

<style scoped>
.vibe64-background-tasks-button {
  flex-shrink: 0;
}

.vibe64-background-tasks-button:focus-visible {
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

/* Material 3's large badge: 16dp high, label-small, 4dp each side of its number. */
.vibe64-background-tasks-button__badge :deep(.v-badge__badge) {
  block-size: var(--v64-space-4);
  font: var(--v64-type-label-sm);
  min-inline-size: var(--v64-space-4);
  padding: 0 var(--v64-space-1);
}

.vibe64-background-tasks-button--reserved {
  visibility: hidden;
}
</style>
