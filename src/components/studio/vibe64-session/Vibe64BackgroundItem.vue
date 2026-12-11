<template>
  <li class="vibe64-background-item" :data-state="row.state" :data-item-id="row.id">
    <v-icon class="vibe64-background-item__icon" :icon="row.icon" size="20" color="on-surface-variant" aria-hidden="true" />
    <!-- What it is, one line cut with an ellipsis; the tooltip shows the whole of it (useTruncatedTooltip), and the text
         stays whole in the page for screen readers, after its kind. -->
    <v-tooltip :model-value="labelOpen" :text="row.label" location="top" max-width="480" @update:model-value="requestLabel">
      <template #activator="{ props: tooltip }">
        <p
          v-bind="labelActivator(tooltip)"
          class="text-body-medium text-truncate vibe64-background-item__label"
          :tabindex="labelCut ? 0 : undefined"
          v-on="labelEvents"
        >
          <span class="d-sr-only">{{ row.kindName }}: </span>{{ row.label }}
        </p>
      </template>
    </v-tooltip>
    <!-- The ticking clock is for the eye; screen readers get a spoken time that is never announced. -->
    <span class="text-label-small text-on-surface-variant vibe64-background-item__time" aria-hidden="true">{{ row.clock }}</span>
    <span v-if="row.spokenElapsed" class="d-sr-only">{{ row.spokenElapsed }}</span>
    <!-- Its own Stop: a text button, never filled. Pending or stopping it says Stopping…, reads as unavailable
         (aria-disabled), keeps its focus where it is and ignores a second press (stopItem); both words share one cell,
         so it keeps one width. -->
    <v-btn
      class="vibe64-background-item__stop"
      size="small"
      variant="text"
      :aria-label="row.stopName"
      :aria-disabled="row.busy ? 'true' : undefined"
      :aria-describedby="row.refusal ? refusalId : undefined"
      @click="emit('stop')"
    >
      <span class="vibe64-background-item__stop-words">
        <span :class="row.busy ? 'vibe64-background-item__stop-word--hidden' : 'vibe64-background-item__stop-word'">Stop</span>
        <span :class="row.busy ? 'vibe64-background-item__stop-word' : 'vibe64-background-item__stop-word--hidden'">Stopping…</span>
      </span>
    </v-btn>
    <!-- A refused stop says why, under its item, until a stop works or the item goes. -->
    <p v-if="row.refusal" :id="refusalId" class="text-body-small text-error vibe64-background-item__refusal">{{ row.refusal }}</p>
  </li>
</template>

<script setup>
import { useId } from "vue";
import { useTruncatedTooltip } from "@/composables/useTruncatedTooltip.js";

// One background item of the working line's list (Vibe64BackgroundItems.vue): its kind's icon, what it is, how long it
// has run and its own Stop, on one row of the list's grid, whose columns every row shares, so times and Stops line up;
// where the list is narrow (a phone, a narrowed chat column) the time goes under what it is, and Stop keeps its place.
const props = defineProps({
  // A row of useVibe64BackgroundItems.
  row: { type: Object, required: true }
});
const emit = defineEmits(["stop"]);
const refusalId = `vibe64-background-item-refusal-${useId()}`;
const {
  activatorProps: labelProps, truncated: labelCut, open: labelOpen, request: requestLabel, on: labelEvents
} = useTruncatedTooltip(() => props.row.label);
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
  display: grid;
  grid-column: 1 / -1;
  grid-template-areas:
    "icon label time stop"
    ". refusal refusal refusal";
  grid-template-columns: subgrid;
  /* Stop's line is a whole row high even with a refusal under it, so its target stays inside the row. */
  grid-template-rows: minmax(var(--vibe64-background-row, var(--v64-space-6)), auto);
  min-block-size: var(--vibe64-background-row, var(--v64-space-6));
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
  border-radius: var(--v64-space-1);
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

.vibe64-background-item__time {
  font-variant-numeric: tabular-nums;
  grid-area: time;
  justify-self: end;
  white-space: nowrap;
}

.vibe64-background-item__stop {
  grid-area: stop;
}

.vibe64-background-item__stop:focus-visible {
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

/* Stop's focus state layer is for keyboard focus only: a mouse press leaves it focused, which is no pill. */
.vibe64-background-item__stop:focus:not(:focus-visible):not(:hover) :deep(.v-btn__overlay) {
  opacity: 0;
}

/* Pending or stopping, Stop reads as unavailable, in on-surface-variant (which keeps its words' contrast), and shows no
   state layer at all: no hover, focus or pressed pill, nor a ripple. */
.vibe64-background-item__stop[aria-disabled="true"] {
  color: rgb(var(--v-theme-on-surface-variant));
  cursor: default;
}

.vibe64-background-item__stop[aria-disabled="true"] :deep(:is(.v-btn__overlay, .v-btn__underlay, .v-ripple__container)) {
  display: none;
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
  grid-area: refusal;
  margin: 0;
  overflow-wrap: anywhere;
  padding-block-end: var(--v64-space-1);
}

/* A narrow list (a phone, or a chat column narrowed on a computer; the list's columns are three there): the time goes
   under what it is, and Stop spans both lines, so nothing is pushed off the row. */
@container (max-width: 30rem) {
  .vibe64-background-item {
    grid-template-areas:
      "icon label stop"
      ". time stop"
      ". refusal refusal";
    /* The label's and time's lines share a whole row, which Stop spans (so its target stays inside the row, even with
       a refusal under it); the label sits at the foot of its half and the time at the head of its own, together. */
    grid-template-rows: repeat(2, minmax(calc(var(--vibe64-background-row, var(--v64-space-7)) / 2), auto));
  }

  .vibe64-background-item__label {
    align-self: end;
  }

  .vibe64-background-item__time {
    align-self: start;
    justify-self: start;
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
