<template>
  <div ref="root" class="vibe64-background-items">
    <!-- Each stop's result, said once: "Stopping <label>…", "Stopped <label>." as it goes, or why it did not stop. Always
         in the page, so a result is still read when the item it names, or the whole list, has gone. The ticking times
         are never in it. -->
    <span class="d-sr-only" role="status" aria-live="polite" aria-atomic="true">{{ state.announcement }}</span>
    <Transition name="vibe64-background-items-fade">
      <section
        v-if="state.visible"
        class="vibe64-background-items__region"
        role="region"
        aria-label="Background tasks"
        data-testid="vibe64-background-items"
      >
        <!-- An engine that can't list what it runs says so. -->
        <p v-if="state.unknown" class="text-body-small text-on-surface-variant vibe64-background-items__unknown">
          {{ state.unknownText }}
        </p>
        <template v-else>
          <!-- More than three: Show tasks / Hide tasks, opened and closed by the person. -->
          <v-btn
            v-if="state.collapsible"
            class="vibe64-background-items__expander"
            size="small"
            variant="text"
            :append-icon="state.expanded ? '$collapse' : '$expand'"
            :aria-controls="listId"
            :aria-expanded="String(state.expanded)"
            @click="state.toggle()"
          >
            {{ state.expanderLabel }}
          </v-btn>
          <div v-show="state.listShown" :id="listId" class="vibe64-background-items__scroll">
            <TransitionGroup name="vibe64-background-item-fade" tag="ul" class="vibe64-background-items__list">
              <Vibe64BackgroundItem v-for="row in state.rows" :key="row.id" :row="row" @stop="state.stopItem(row.id)" />
            </TransitionGroup>
          </div>
        </template>
      </section>
    </Transition>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, useId, watch } from "vue";
import { BACKGROUND_ITEMS_SHOWN } from "@/composables/useVibe64BackgroundItems.js";
import Vibe64BackgroundItem from "./Vibe64BackgroundItem.vue";

// The background items the Main chat's turn waits on (public #64), under its working line ("Still working · waiting on
// N background tasks…") in the line's own place: each with its kind's icon, what it is, how long it has run and its
// own text Stop, which never competes with the turn's Stop beside the message box. More than three collapse behind
// Show tasks. Nothing moves but a gentle fade (none under reduced motion): an item fades in or out where it stands,
// and the list closes up once it has gone; the last one going takes the list with it, and the line reads as before. Focus never falls to the page: a row
// leaving with focus in it hands it to the next row's Stop (else the previous one's, else the expander), the expander
// going hands it to the first Stop, and the whole list going hands it to the message box.
const props = defineProps({
  state: {
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64BackgroundItems.js").Vibe64BackgroundItemsState>} */ (Object),
    required: true
  }
});
const listId = `vibe64-background-items-${useId()}`;
const root = ref(null);
// The chat's message box, by its accessible name (Vibe64AutopilotChat.vue).
const MESSAGE_BOX = 'textarea[aria-label="Message AI assistant"]';

const shownIds = computed(() =>
  props.state.visible && !props.state.unknown ? props.state.rows.map((row) => row.id).join("\n") : "");

function stopOf(id) {
  return root.value?.querySelector(
    `.vibe64-background-items__list > [data-item-id="${CSS.escape(id)}"] .vibe64-background-item__stop`);
}

/** Where focus goes once the list has drawn: a row's Stop, the expander or the message box, the first one shown. */
async function moveFocus(candidates) {
  await nextTick();
  const element = root.value;
  for (const candidate of candidates) {
    const target = candidate === "expander" ? element?.querySelector(".vibe64-background-items__expander")
      : candidate === "message" ? element?.ownerDocument.querySelector(MESSAGE_BOX) : stopOf(candidate);
    if (target && target.getClientRects().length > 0) {
      target.focus();
      return;
    }
  }
}

// Read before the list draws, while what has focus is still where it was.
watch(shownIds, (key, oldKey) => {
  const element = root.value;
  const focused = element?.ownerDocument.activeElement;
  if (!focused || !element.contains(focused)) return;
  const ids = key ? key.split("\n") : [];
  const oldIds = oldKey ? oldKey.split("\n") : [];
  if (!ids.length) {
    void moveFocus(["message"]);
    return;
  }
  const row = focused.closest("[data-item-id]");
  const id = row?.getAttribute("data-item-id");
  if (row && !ids.includes(id)) {
    const at = oldIds.indexOf(id);
    const next = oldIds.slice(at + 1).find((other) => ids.includes(other));
    const previous = oldIds.slice(0, Math.max(0, at)).reverse().find((other) => ids.includes(other));
    void moveFocus([next, previous, "expander", "message"].filter(Boolean));
  } else if (focused.closest(".vibe64-background-items__expander") && ids.length <= BACKGROUND_ITEMS_SHOWN) {
    void moveFocus([ids[0], "message"]);
  }
}, { flush: "pre" });
</script>

<style scoped>
.vibe64-background-items {
  color: rgb(var(--v-theme-on-surface));
  container-type: inline-size;
  max-width: 100%;
  min-width: 0;
}

/* Under the working line: the icons' column is centred under the line's dot (its row's 0.2rem padding, the activity's
   0.55rem padding and half the 0.42rem dot, 0.96rem in), so icons, the expander's words and the can't-list sentence
   share one left edge. */
.vibe64-background-items__region {
  min-width: 0;
  padding: 0 var(--v64-space-1) var(--v64-space-1) calc(0.96rem - 10px);
}

.vibe64-background-items__unknown {
  margin: 0;
  overflow-wrap: anywhere;
  padding-block: var(--v64-space-1);
}

/* The expander's words start on the icons' edge, and its box stays inside the column: a 4px start padding, taken
   back by its margin. */
.vibe64-background-items__expander {
  margin-inline-start: calc(-1 * var(--v64-space-1));
  padding-inline-start: var(--v64-space-1);
}

.vibe64-background-items__expander:focus-visible {
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

/* Opened, a long list scrolls inside the line's place, five whole rows high, so the message box stays in view; it never
   scrolls sideways. Its padding, the focus ring's width and offset, keeps the edge rows' focus rings inside it, the
   inline padding taken back by its margin so the text does not move. Rows are 32dp, 48dp where a finger is the
   pointer or the list is narrow. */
.vibe64-background-items__scroll {
  --vibe64-background-ring: calc(var(--v64-focus-ring-width) + var(--v64-focus-ring-offset));
  --vibe64-background-row: var(--v64-space-6);
  margin-inline: calc(-1 * var(--vibe64-background-ring));
  max-block-size: calc(5 * var(--vibe64-background-row) + 2 * var(--vibe64-background-ring));
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--vibe64-background-ring);
}

/* One grid every row shares (subgrid), so times and Stops line up down the list. */
.vibe64-background-items__list {
  column-gap: var(--v64-space-2);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  list-style: none;
  margin: 0;
  padding: 0;
}

@media (pointer: coarse) {
  .vibe64-background-items__scroll {
    --vibe64-background-row: var(--v64-space-7);
  }
}

/* A narrow list: the time goes under the label (Vibe64BackgroundItem.vue), so three columns. */
@container (max-width: 30rem) {
  .vibe64-background-items__scroll {
    --vibe64-background-row: var(--v64-space-7);
  }

  .vibe64-background-items__list {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
}

/* A gentle fade as the list and its items come and go: an item fades where it stands, then the list closes up once. */
.vibe64-background-items-fade-enter-active,
.vibe64-background-items-fade-leave-active,
.vibe64-background-item-fade-enter-active,
.vibe64-background-item-fade-leave-active {
  transition: opacity var(--v64-duration-short) var(--v64-ease-standard);
}

.vibe64-background-items-fade-enter-from,
.vibe64-background-items-fade-leave-to,
.vibe64-background-item-fade-enter-from,
.vibe64-background-item-fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .vibe64-background-items-fade-enter-active,
  .vibe64-background-items-fade-leave-active,
  .vibe64-background-item-fade-enter-active,
  .vibe64-background-item-fade-leave-active {
    transition: none;
  }
}
</style>
