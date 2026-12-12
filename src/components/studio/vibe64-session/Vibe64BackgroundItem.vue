<template>
  <li class="vibe64-background-item" :data-state="row.state" :data-item-id="row.id">
    <v-icon class="vibe64-background-item__icon" :icon="row.icon" color="on-surface-variant" aria-hidden="true" />
    <!-- What it is, one line cut with an ellipsis; the tooltip shows the whole of it (useTruncatedTooltip), and the text
         stays whole in the page for screen readers, after its kind. Escape with the tooltip open closes only the tooltip. -->
    <v-tooltip :model-value="labelOpen" :text="row.label" interactive location="top" max-width="var(--v64-tooltip-max-width)" @update:model-value="requestLabel">
      <template #activator="{ props: tooltip }">
        <p
          v-bind="labelActivator(tooltip)"
          class="text-body-large text-truncate vibe64-background-item__label"
          :tabindex="labelFocusable ? 0 : undefined"
          v-on="labelEvents"
          @keydown.esc="closeLabelTooltip"
        >
          <span class="d-sr-only">{{ row.kindName }}: </span>{{ row.label }}
        </p>
      </template>
    </v-tooltip>
    <!-- The ticking clock is for the eye; screen readers get a spoken time that is never announced. -->
    <span class="text-label-small text-on-surface-variant vibe64-background-item__time" aria-hidden="true">{{ row.clock }}</span>
    <span v-if="row.spokenElapsed" class="d-sr-only">{{ row.spokenElapsed }}</span>
    <!-- Its own Stop: a text button, never filled. Pending or stopping it says Stopping… and keeps its focus while it
         reads as unavailable and ignores a second press (JSKIT's v-pending, as the plan line's Stop); both words share
         one cell, centred, so it keeps one width. Its own form (no box of its own) is the scope v-pending searches for
         a marked field as the stop settles, so a refusal never sends focus to a field elsewhere on the page. -->
    <form class="vibe64-background-item__stop-scope" @submit.prevent>
      <v-btn
        v-pending="row.busy"
        class="vibe64-background-item__stop"
        size="small"
        variant="text"
        :aria-label="row.stopName"
        :aria-describedby="row.refusal ? refusalId : undefined"
        @click="emit('stop')"
      >
        <span class="vibe64-background-item__stop-words">
          <span :class="row.busy ? 'vibe64-background-item__stop-word--hidden' : 'vibe64-background-item__stop-word'">Stop</span>
          <span :class="row.busy ? 'vibe64-background-item__stop-word' : 'vibe64-background-item__stop-word--hidden'">Stopping…</span>
        </span>
      </v-btn>
    </form>
    <!-- A refused stop says why, under its item, until a stop works or the item goes: a compact row on the error
         container, its error icon and text on-error-container. -->
    <p v-if="row.refusal" :id="refusalId" class="text-body-small vibe64-background-item__refusal">
      <v-icon icon="$errorFilled" size="16" aria-hidden="true" />
      <span>{{ row.refusal }}</span>
    </p>
  </li>
</template>

<script setup>
import { onBeforeUnmount, useId, watch } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useTruncatedTooltip } from "@/composables/useTruncatedTooltip.js";

// One background item of the background tasks panel's list (Vibe64BackgroundTasksPanel.vue): its kind's icon, what it
// is, how long it has run and its own Stop, on one row of the list's grid, whose columns every row shares, so times and
// Stops line up; where the panel is narrow (a phone, a narrowed chat column) the time goes under what it is, and Stop
// keeps its place.
const props = defineProps({
  // A row of useVibe64BackgroundItems.
  row: { type: Object, required: true }
});
const emit = defineEmits(["stop", "tooltip"]);
const refusalId = `vibe64-background-item-refusal-${useId()}`;
const {
  activatorProps: labelProps, focusable: labelFocusable, open: labelOpen, request: requestLabel, on: labelEvents
} = useTruncatedTooltip(() => props.row.label);
// The panel learns while the label's tooltip is open (with what closes it), so Escape from anywhere in it, or on the
// icon, closes a tooltip the pointer opened before it closes the panel.
watch(labelOpen, (open) => emit("tooltip", open ? () => requestLabel(false) : null));
onBeforeUnmount(() => {
  if (labelOpen.value) emit("tooltip", null);
});
/** Escape on the label closes its open tooltip and nothing else (not the panel round it). @param {KeyboardEvent} event */
function closeLabelTooltip(event) {
  if (!labelOpen.value) return;
  event.stopPropagation();
  requestLabel(false);
}
/** The tooltip's activator props without its aria-describedby: the label's text is already the whole label. */
function labelActivator(tooltip) {
  const { "aria-describedby": _described, ...rest } = labelProps(tooltip);
  return rest;
}
</script>

<style scoped>
/* A row of the list's grid (subgrid): icon, label, time, Stop; a refusal on its own line under the label. */
.vibe64-background-item {
  align-content: center;
  align-items: center;
  /* Its height is the row's, padding included (the list's scroller lays out its content box). */
  box-sizing: border-box;
  display: grid;
  grid-column: 1 / -1;
  grid-template-areas:
    "icon label time stop"
    ". refusal refusal refusal";
  grid-template-columns: subgrid;
  /* Stop's line is a whole row high even with a refusal under it, so its target stays inside the row. */
  grid-template-rows: minmax(var(--vibe64-background-row), auto);
  min-block-size: var(--vibe64-background-row);
  min-width: 0;
}

.vibe64-background-item__icon {
  grid-area: icon;
}

.vibe64-background-item__label {
  grid-area: label;
  margin: 0;
  min-width: 0;
}

.vibe64-background-item__label:focus-visible {
  border-radius: var(--v64-shape-xs);
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

.vibe64-background-item__time {
  font-variant-numeric: tabular-nums;
  grid-area: time;
  justify-self: end;
  white-space: nowrap;
}

/* Stop's form lays out nothing of its own: Stop is the row's grid item. */
.vibe64-background-item__stop-scope {
  display: contents;
}

/* At its cell's end, so Stops end where the header's Close does. */
.vibe64-background-item__stop {
  grid-area: stop;
  justify-self: end;
}

.vibe64-background-item__stop:focus-visible {
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

/* Stop's focus state layer is for keyboard focus only: a mouse press leaves it focused, which is no pill. */
.vibe64-background-item__stop:focus:not(:focus-visible):not(:hover) :deep(.v-btn__overlay) {
  opacity: 0;
}

.vibe64-background-item__stop-words {
  display: inline-grid;
  justify-items: center;
}

.vibe64-background-item__stop-word,
.vibe64-background-item__stop-word--hidden {
  grid-area: 1 / 1;
}

.vibe64-background-item__stop-word--hidden {
  visibility: hidden;
}

.vibe64-background-item__refusal {
  align-items: flex-start;
  background: rgb(var(--v-theme-error-container));
  border-radius: var(--v64-shape-xs);
  color: rgb(var(--v-theme-on-error-container));
  display: flex;
  gap: var(--v64-space-2);
  grid-area: refusal;
  margin: 0 0 var(--v64-space-1);
  overflow-wrap: anywhere;
  padding: var(--v64-space-1) var(--v64-space-2);
}

/* A narrow list (a phone, or a chat column narrowed on a computer; the list's columns are three there): the time goes
   under what it is as its supporting text (body-medium), and the icon and Stop span both lines, centred on the row as a
   two-line list item's are, so nothing is pushed off the row. */
@container (max-width: 30rem) {
  .vibe64-background-item {
    grid-template-areas:
      "icon label stop"
      "icon time stop"
      ". refusal refusal";
    /* A two-line list item: 72dp (the panel's --vibe64-background-row here) with 8dp above and below, its label and
       time together in the middle, which the icon and Stop span; each line keeps half of it, so a refusal under them
       never shrinks or moves the item. */
    grid-template-rows: repeat(2, minmax(calc(var(--vibe64-background-row) / 2 - var(--v64-space-2)), auto));
    padding-block: var(--v64-space-2);
  }

  .vibe64-background-item__label {
    align-self: end;
  }

  /* 8dp under the whole 72dp item, as its foot padding would be without a refusal. */
  .vibe64-background-item__refusal {
    margin-block-start: var(--v64-space-2);
  }

  .vibe64-background-item__time {
    align-self: start;
    font: var(--v64-type-body-md);
    /* The shorthand resets these: the figures stay tabular, with body-medium's tracking. */
    font-variant-numeric: tabular-nums;
    justify-self: start;
    letter-spacing: 0.0178571429em;
  }
}

/* A long press on the label shows its tooltip, not the browser's text selection. */
@media (pointer: coarse) {
  .vibe64-background-item__label {
    -webkit-touch-callout: none;
    user-select: none;
  }
}
</style>
