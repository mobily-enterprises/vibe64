<template>
  <!-- Always in the page, with the id the icon's aria-controls names. -->
  <div :id="id" ref="root" class="vibe64-background-tasks">
    <!-- Each task's end, said once: "Stopped <label>." for one the person stopped, "<label> finished." for one that ended
         on its own, "All background tasks finished." as the last one goes and the panel closes, or why a stop did not
         work; emptied a few seconds later. Always in the page, so a result is still read when the item it names, the
         panel or the whole list has gone. The ticking times are never in it. -->
    <span class="d-sr-only" role="status" aria-live="polite" aria-atomic="true">{{ state.announcement }}</span>
    <Transition name="vibe64-background-tasks-fade">
      <section
        v-if="shown"
        class="vibe64-background-tasks-panel v64-focus-rings"
        role="region"
        :aria-labelledby="headingId"
        data-testid="vibe64-background-tasks-panel"
        @keydown.esc.stop="closeOnEscape"
      >
        <header class="vibe64-background-tasks-panel__header">
          <h2 :id="headingId" ref="heading" class="text-title-small vibe64-background-tasks-panel__heading" tabindex="-1">{{ state.heading }}</h2>
          <v-btn
            icon="$close"
            size="small"
            variant="text"
            color="on-surface-variant"
            aria-label="Close background tasks"
            title="Close"
            @click="closeToIcon"
          />
        </header>
        <!-- An engine that can't list what it runs says so. -->
        <p v-if="state.unknown" class="text-body-medium text-on-surface-variant vibe64-background-tasks-panel__unknown">
          <v-icon icon="$info" size="20" aria-hidden="true" />
          <span>{{ state.unknownText }}</span>
        </p>
        <!-- Every task, in whole rows (48dp, or 72dp two-line ones where narrow), as many as there is room for (ten at most), then it scrolls; a divider shows
             at an edge the list has scrolled past. -->
        <div
          v-else
          class="vibe64-background-tasks-panel__scroll"
          :class="{
            'vibe64-background-tasks-panel__scroll--above': edges.above,
            'vibe64-background-tasks-panel__scroll--below': edges.below
          }"
          :style="{ '--vibe64-background-tasks-rows': String(visibleRows) }"
          @scroll.passive="updateEdges"
        >
          <!-- Measured again once a row has come or gone (its fade over), so the dividers follow what is really there. -->
          <TransitionGroup
            name="vibe64-background-item-fade"
            tag="ul"
            class="vibe64-background-tasks-panel__list"
            @after-enter="measureSoon"
            @after-leave="measureSoon"
          >
            <Vibe64BackgroundItem
              v-for="row in state.rows"
              :key="row.id"
              :row="row"
              @stop="state.stopItem(row.id)"
              @tooltip="state.labelTooltip(row.id, $event)"
            />
          </TransitionGroup>
        </div>
      </section>
    </Transition>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, watch } from "vue";
import { chatOf, focusChatComposer, shown as reachable } from "@/lib/vibe64ChatFocus.js";
import Vibe64BackgroundItem from "./Vibe64BackgroundItem.vue";

// The background tasks the Main chat's turn waits on (public #64), in a sheet over the chat just above the message box,
// which the running-figure icon opens and closes (Vibe64BackgroundTasksButton.vue); the working line keeps its one line.
// Headed "Background tasks · N" with a Close; each task with its kind's icon, what it is, how long it has run and its
// own text Stop, which never competes with the turn's Stop beside the message box. Escape closes it too, and so does a
// press in the transcript. Opened, focus goes to its heading; closed by the person, back to the icon. It closes itself
// when the last task ends. Nothing moves but a gentle fade (none under reduced motion). Focus never falls to the page:
// a row leaving with focus in it hands it to the next row's Stop (else the previous one's, else the heading), and the
// panel closing itself with focus in it hands it to the message box, as the icon goes with it.
const props = defineProps({
  state: {
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64BackgroundItems.js").Vibe64BackgroundItemsState>} */ (Object),
    required: true
  },
  // The panel's own id, the icon's aria-controls, and the icon's id, where focus goes back as the person closes it.
  id: { type: String, required: true },
  buttonId: { type: String, required: true }
});
const headingId = `vibe64-background-tasks-heading-${useId()}`;
const root = ref(null);
const heading = ref(null);

const shown = computed(() => props.state.open && props.state.visible);
const shownIds = computed(() => shown.value && !props.state.unknown ? props.state.rows.map((row) => row.id).join("\n") : "");

function stopOf(id) {
  return root.value?.querySelector(
    `.vibe64-background-tasks-panel__list > [data-item-id="${CSS.escape(id)}"] .vibe64-background-item__stop`);
}

/** Where focus goes once the panel has drawn: a row's Stop, the heading, the icon or the message box, the first shown. */
async function moveFocus(candidates) {
  await nextTick();
  const page = root.value?.ownerDocument;
  if (!page) return;
  for (const candidate of candidates) {
    if (candidate === "message") {
      if (focusChatComposer(chatOf(root.value))) return;
      continue;
    }
    const target = candidate === "heading" ? heading.value
      : candidate === "icon" ? page.getElementById(props.buttonId) : stopOf(candidate);
    if (reachable(target)) {
      target.focus();
      return;
    }
  }
}

function closeToIcon() {
  props.state.close();
  void moveFocus(["icon", "message"]);
}

/** Escape anywhere in the panel closes an open label tooltip first, leaving focus where it is; else the panel. */
function closeOnEscape() {
  if (props.state.closeTooltips()) return;
  closeToIcon();
}

watch(() => props.state.open, (open) => {
  if (open && shown.value) void moveFocus(["heading"]);
});

// Read before the panel draws, while what has focus is still where it was.
watch([shown, shownIds], ([isShown, key], [wasShown, oldKey]) => {
  const element = root.value;
  const focused = element?.ownerDocument.activeElement;
  if (!wasShown || !focused || !element.contains(focused)) return;
  if (!isShown) {
    // Closed by the person (the icon, Close, Escape or a press in the transcript), its tasks still run and the icon
    // keeps them: closeToIcon puts focus on the icon. Only the panel closing itself, as the last task ends (or
    // compaction takes the icon away), hands focus to the message box.
    if (!props.state.visible) void moveFocus(["message"]);
    return;
  }
  const ids = key ? key.split("\n") : [];
  const oldIds = oldKey ? oldKey.split("\n") : [];
  const row = focused.closest("[data-item-id]");
  const id = row?.getAttribute("data-item-id");
  if (row && !ids.includes(id)) {
    const at = oldIds.indexOf(id);
    const next = oldIds.slice(at + 1).find((other) => ids.includes(other));
    const previous = oldIds.slice(0, Math.max(0, at)).reverse().find((other) => ids.includes(other));
    void moveFocus([next, previous, "heading"].filter(Boolean));
  }
}, { flush: "pre" });

// The panel's height: whole rows (ten at most) under its header, as many as fit in the smaller of the room from
// its foot up to the conversation's floating avatar and voice controls (JSKIT's AssistantConversationElement pins them
// to the conversation's top right, over everything) less a gap, and half the conversation's height, so its heading and
// Close are never under those controls and most of the chat stays in view. At least one row, always.
const MAX_ROWS = 10;
const HEIGHT_SHARE = 0.5;
const visibleRows = ref(MAX_ROWS);
const edges = reactive({ above: false, below: false });
let observer = null;
let frame = 0;
let transcript = null;
// The transcript's own bottom padding and scroll padding, given back as the panel closes.
let transcriptPadding = null;

const panelElement = () => root.value?.querySelector(".vibe64-background-tasks-panel") || null;
const scrollElement = () => root.value?.querySelector(".vibe64-background-tasks-panel__scroll") || null;
/** A length token's value in pixels, as the page resolves it. */
const token = (element, name) => parseFloat(getComputedStyle(element).getPropertyValue(name)) || 0;

function updateEdges() {
  const scroll = scrollElement();
  edges.above = Boolean(scroll) && scroll.scrollTop > 0;
  edges.below = Boolean(scroll) && scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1;
}

/** Nothing focused, nor the newest message, hides under the panel: the transcript's end is padded by what it covers. */
function padTranscript(panel) {
  const body = transcript?.querySelector(".assistant-transcript__body");
  if (!body) return;
  if (!transcriptPadding) {
    transcriptPadding = { body, inline: body.style.paddingBottom, scroll: body.style.scrollPaddingBottom,
      base: parseFloat(getComputedStyle(body).paddingBottom) || 0 };
  }
  const covered = Math.max(0, Math.round(body.getBoundingClientRect().bottom - panel.getBoundingClientRect().top));
  const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight <= 2;
  body.style.paddingBottom = `${transcriptPadding.base + covered}px`;
  body.style.scrollPaddingBottom = `${covered}px`;
  if (atEnd) body.scrollTop = body.scrollHeight;
}

function unpadTranscript() {
  if (!transcriptPadding) return;
  transcriptPadding.body.style.paddingBottom = transcriptPadding.inline;
  transcriptPadding.body.style.scrollPaddingBottom = transcriptPadding.scroll;
  transcriptPadding = null;
}

function measure() {
  const panel = panelElement();
  const conversation = root.value?.closest(".assistant-conversation");
  if (!panel || !conversation) return;
  const avatar = conversation.querySelector(":scope > .assistant-conversation__avatar");
  const ceiling = avatar && avatar.getClientRects().length > 0
    ? avatar.getBoundingClientRect().bottom
    : conversation.getBoundingClientRect().top;
  // Less the panel's own foot padding, under the list.
  const room = Math.min(panel.getBoundingClientRect().bottom - ceiling - token(panel, "--v64-space-2"),
    conversation.clientHeight * HEIGHT_SHARE) - (parseFloat(getComputedStyle(panel).paddingBottom) || 0);
  const scroll = scrollElement();
  if (scroll) {
    const header = panel.querySelector(".vibe64-background-tasks-panel__header")?.offsetHeight || 0;
    // The list's own borders and padding, around its rows.
    const edging = scroll.offsetHeight - scroll.clientHeight + (parseFloat(getComputedStyle(scroll).paddingTop) || 0) +
      (parseFloat(getComputedStyle(scroll).paddingBottom) || 0);
    // A row's height as the page lays it out: 48dp, or 72dp where rows are two lines (--vibe64-background-row).
    const row = scroll.querySelector("li");
    const rowHeight = (row && parseFloat(getComputedStyle(row).minBlockSize)) || token(panel, "--v64-space-7");
    const fits = Math.floor((room - header - edging) / rowHeight);
    visibleRows.value = Math.max(1, Math.min(MAX_ROWS, fits));
  }
  void nextTick(() => {
    updateEdges();
    padTranscript(panel);
    // A row with focus stays in the list's view as its height changes.
    const focused = root.value?.ownerDocument.activeElement;
    if (focused && scrollElement()?.contains(focused)) focused.closest("li")?.scrollIntoView({ block: "nearest" });
  });
}

// A press in the transcript closes the panel; one on the message box or its icon row does not (they are not in it).
// A press that takes no focus (a touch scroll, the scrollbar) with focus in the panel gives it to the icon, else the
// message box; one on something focusable in the transcript takes focus there as usual, after this.
function closeOnTranscriptPress() {
  const inPanel = Boolean(root.value?.contains(root.value.ownerDocument.activeElement));
  props.state.close();
  if (inPanel) void moveFocus(["icon", "message"]);
}

/** Measured once in the next frame, however many sizes changed, and never inside the observer's own delivery. */
function measureSoon() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    measure();
  });
}

function stopWatching() {
  observer?.disconnect();
  observer = null;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  transcript?.removeEventListener("pointerdown", closeOnTranscriptPress, true);
  transcript = null;
  unpadTranscript();
}

function startWatching() {
  stopWatching();
  const conversation = root.value?.closest(".assistant-conversation");
  if (!conversation) return;
  transcript = conversation.querySelector(".assistant-transcript");
  transcript?.addEventListener("pointerdown", closeOnTranscriptPress, true);
  measure();
  if (typeof ResizeObserver === "undefined") return;
  // The conversation, its avatar, the panel itself, and what lies under the panel's place (the working line, the
  // message box), whose sizes move the panel's foot, its height or the controls' bottom.
  observer = new ResizeObserver(measureSoon);
  observer.observe(conversation);
  const avatar = conversation.querySelector(":scope > .assistant-conversation__avatar");
  if (avatar) observer.observe(avatar);
  const panel = panelElement();
  if (panel) observer.observe(panel);
  for (let next = root.value.nextElementSibling; next; next = next.nextElementSibling) observer.observe(next);
}

watch(shown, (isShown) => {
  if (!isShown) {
    stopWatching();
    return;
  }
  void nextTick(startWatching);
}, { immediate: true });
// Rows come and go: the edges' dividers and the transcript's padding follow.
watch(shownIds, () => {
  if (shown.value) void nextTick(measureSoon);
});
onBeforeUnmount(stopWatching);
</script>

<style scoped>
/* The panel's place: no height of its own at the top of the working line's slot, so the panel, anchored at its foot,
   lies over the chat's messages and leaves the working line and the message box where they are. */
.vibe64-background-tasks {
  block-size: 0;
  color: rgb(var(--v-theme-on-surface));
  container-type: inline-size;
  max-width: 100%;
  min-width: 0;
  position: relative;
}

/* A sheet on the surface container at elevation 2, its edges where the message box's are. Its shape clips what is in
   it, and its foot padding keeps the list's lower divider off its rounded edge. */
.vibe64-background-tasks-panel {
  background: rgb(var(--v-theme-surface-container));
  overflow: hidden;
  padding-block-end: var(--v64-space-2);
  border-radius: var(--v64-shape-md);
  box-shadow: var(--v64-elevation-2);
  inset-block-end: var(--v64-space-1);
  inset-inline: var(--v64-space-1);
  position: absolute;
  z-index: 2;
}

/* Its end padding is the list's, so Close ends where each Stop does. */
.vibe64-background-tasks-panel__header {
  align-items: center;
  display: flex;
  gap: var(--v64-space-2);
  padding: var(--v64-space-1) var(--v64-space-2) 0 var(--v64-space-4);
}

.vibe64-background-tasks-panel__heading {
  flex: 1 1 auto;
  margin: 0;
  min-width: 0;
}

.vibe64-background-tasks-panel__heading:focus-visible {
  border-radius: var(--v64-shape-xs);
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

.vibe64-background-tasks-panel__unknown {
  align-items: flex-start;
  display: flex;
  gap: var(--v64-space-2);
  margin: 0;
  overflow-wrap: anywhere;
  padding: var(--v64-space-2) var(--v64-space-4) var(--v64-space-4);
}

/* Whole rows (measure), then it scrolls; it never scrolls sideways. Its padding, the focus ring's width and
   offset, keeps the edge rows' focus rings inside it; its end padding is the header's. M3's on-scroll dividers, in
   outline-variant, show at an edge content has scrolled past. */
.vibe64-background-tasks-panel__scroll {
  --vibe64-background-ring: calc(var(--v64-focus-ring-width) + var(--v64-focus-ring-offset));
  /* A row's height: a dense one-line list item's 48dp, or a two-line item's 72dp in a narrow panel (below). */
  --vibe64-background-row: var(--v64-space-7);
  border-block: 1px solid transparent;
  /* The rows' height is its content's, whatever the page's box sizing. */
  box-sizing: content-box;
  max-block-size: calc(var(--vibe64-background-tasks-rows, 10) * var(--vibe64-background-row));
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--vibe64-background-ring) var(--v64-space-2) var(--vibe64-background-ring) var(--v64-space-4);
}

.vibe64-background-tasks-panel__scroll--above {
  border-block-start-color: rgb(var(--v-theme-outline-variant));
}

.vibe64-background-tasks-panel__scroll--below {
  border-block-end-color: rgb(var(--v-theme-outline-variant));
}

/* One grid every row shares (subgrid), so times and Stops line up down the list; 16dp between a row's parts, as M3's
   list items have. */
.vibe64-background-tasks-panel__list {
  column-gap: var(--v64-space-4);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  list-style: none;
  margin: 0;
  padding: 0;
}

/* A narrow panel: the time goes under the label (Vibe64BackgroundItem.vue), so three columns. */
@container (max-width: 30rem) {
  .vibe64-background-tasks-panel__scroll {
    --vibe64-background-row: calc(var(--v64-space-7) + var(--v64-space-5));
  }

  .vibe64-background-tasks-panel__list {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
}

/* A gentle fade as the panel and its tasks come and go: a task fades where it stands, then the list closes up once. */
.vibe64-background-tasks-fade-enter-active,
.vibe64-background-tasks-fade-leave-active,
.vibe64-background-item-fade-enter-active,
.vibe64-background-item-fade-leave-active {
  transition: opacity var(--v64-duration-short) var(--v64-ease-standard);
}

.vibe64-background-tasks-fade-enter-from,
.vibe64-background-tasks-fade-leave-to,
.vibe64-background-item-fade-enter-from,
.vibe64-background-item-fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .vibe64-background-tasks-fade-enter-active,
  .vibe64-background-tasks-fade-leave-active,
  .vibe64-background-item-fade-enter-active,
  .vibe64-background-item-fade-leave-active {
    transition: none;
  }
}
</style>
