<script setup>
import { computed, nextTick, ref } from "vue";
import { useDisplay } from "vuetify";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { workPlanQueuedLines, workPlanTitleInText } from "@local/vibe64-terminals/shared/assistantWorkPlan";

// The plan view's Queued tab: the plans waiting after the current plan, in the order they start, each with who queued it,
// when and from which session. Everyone reads each one; the owner of Main chat also moves it up or down and removes it
// (once they confirm), and resumes the queue while it is paused or while nothing is current (a plan archived by hand,
// a turn that ran as the queue's plan would start). At compact width the owner's Read, Move up, Move down and Remove sit
// in a row's menu, and a reader's row, with no menu, reads its plan when tapped. The plan view makes the requests: this
// only presents and asks.
const props = defineProps({
  // The queue as the plan's summary read returns it: { entries, paused, reason }, or null until it is read.
  queue: { type: Object, default: null },
  // Why the summary read failed, shown with Retry.
  loadError: { type: String, default: "" },
  // A plan is current: Resume queue then only unpauses, so an unpaused queue has nothing to resume.
  current: { type: Boolean, default: false },
  // The viewer is the owner of Main chat, who alone moves, removes and resumes queued plans; others read them.
  canChange: { type: Boolean, default: false },
  // The plan view's clock, in milliseconds, which moves "queued by Ana 5 min ago" on.
  now: { type: Number, required: true },
  // What the person pressed that is still under way: "resume", "move:<id>:up", "move:<id>:down", "remove:<id>" or
  // "read:<id>". Every control reads as unavailable meanwhile, keeping its focus.
  pending: { type: String, default: "" }
});
const emit = defineEmits(["read", "move", "remove", "resume", "retry"]);
const { xs: compact } = useDisplay();

// Each row: the entry as the summary read it, and its words beside it.
const rows = computed(() => (props.queue?.entries || []).map((entry, index, all) => ({
  entry,
  lines: workPlanQueuedLines(entry, props.now),
  name: workPlanTitleInText(entry.title),
  first: index === 0,
  last: index === all.length - 1
})));
// A paused queue with no plans has nothing to resume, so it shows nothing.
const paused = computed(() => rows.value.length > 0 && props.queue.paused === true);
// Plans wait with nothing current and the queue not paused: only Resume queue starts the first.
const idle = computed(() => rows.value.length > 0 && !paused.value && !props.current);
// What the paused or idle queue's alert says.
const queueState = computed(() => {
  if (paused.value) {
    return { testId: "vibe64-plan-queue-paused", type: "warning", icon: "$pause", title: "The queue is paused",
      text: props.queue.reason ||
        `Nothing queued starts until ${props.canChange ? "you resume" : "the owner resumes"} the queue.` };
  }
  const first = rows.value[0]?.name;
  return { testId: "vibe64-plan-queue-idle", type: "info", icon: "$schedule", title: "Nothing is building",
    text: props.canChange ? `Resume queue starts “${first}”.` : `“${first}” starts once the owner resumes the queue.` };
});
const busy = computed(() => Boolean(props.pending));
const resumeLabel = computed(() => props.pending === "resume" ? "Resuming…" : "Resume queue");
// A reader's compact row is itself the control that reads its plan; the owner's has a menu, which holds Read.
const readsOnTap = computed(() => compact.value && !props.canChange);

// The plan the person asked to remove, until they confirm or cancel.
const confirming = ref(null);
const removalQuestion = computed(() => {
  if (!confirming.value) return "";
  const { entry, name } = confirming.value;
  const told = entry.from ? `, and ${entry.from.sessionName || entry.from.sessionId}, the session it came from, is told` : "";
  return `Remove “${name}” from the queue? It will not start${told}.`;
});
// The control that asks to remove each plan (its Remove, or at compact width its menu's button), by the plan's id: the
// Remove dialog has no activator, so it gives focus back itself rather than leave it on the page.
const removers = new Map();
const list = ref(null);
function keepRemover(id, control) {
  if (control) removers.set(id, control);
  else removers.delete(id);
}
// A menu's button keeps the menu's own ref too, which finds its activator.
function keepMenuRemover(id, control, menuRef) {
  menuRef(control);
  keepRemover(id, control);
}
// A control, or the list, still shown takes focus.
function focusControl(control) {
  if (control) control.$el.focus();
}
// Cancel, Escape or a press outside the dialog: focus goes back to the control that asked.
async function cancelRemove() {
  const row = confirming.value;
  confirming.value = null;
  await nextTick();
  if (row) focusControl(removers.get(row.entry.id));
}
// Removed, the plan's place goes to the next plan's control, or to the list after the last.
async function confirmRemove() {
  const row = confirming.value;
  confirming.value = null;
  if (!row) return;
  const next = rows.value[rows.value.findIndex((one) => one.entry.id === row.entry.id) + 1];
  emit("remove", row.entry);
  await nextTick();
  focusControl(next ? removers.get(next.entry.id) : list.value);
}
</script>

<template>
  <div class="work-plan-queue">
    <v-alert v-if="loadError" type="error" variant="tonal" class="mb-4" data-testid="vibe64-plan-queue-error">
      <p class="text-body-medium mb-2">{{ loadError }}</p>
      <v-btn variant="text" @click="emit('retry')">Retry</v-btn>
    </v-alert>
    <v-alert
      v-if="paused || idle" :type="queueState.type" variant="tonal" :icon="queueState.icon"
      class="work-plan-queue-state mb-4" :data-testid="queueState.testId"
    >
      <p class="text-title-small mb-1">{{ queueState.title }}</p>
      <p class="text-body-medium">{{ queueState.text }}</p>
      <v-btn
        v-if="canChange" v-pending="busy" variant="tonal" :color="queueState.type" prepend-icon="$play" class="mt-3"
        @click="emit('resume')"
      >
        {{ resumeLabel }}
      </v-btn>
    </v-alert>
    <v-skeleton-loader
      v-if="!queue && !loadError" type="list-item-two-line, list-item-two-line, list-item-two-line"
      aria-label="Loading queued plans" aria-busy="true"
    />
    <v-list v-else-if="rows.length" ref="list" aria-label="Queued plans" class="pa-0 bg-transparent">
      <v-list-item
        v-for="row in rows" :key="row.entry.id" rounded="lg" class="work-plan-queue-row mb-2 pa-4"
        prepend-icon="$schedule" data-testid="vibe64-plan-queue-row" :link="readsOnTap"
        :role="readsOnTap ? 'button' : undefined" :aria-label="readsOnTap ? `Read ${row.name}` : undefined"
        @click="readsOnTap && emit('read', row.entry)"
      >
        <v-list-item-title class="work-plan-queue-title text-title-medium" data-testid="vibe64-plan-queue-title">
          {{ row.entry.title }}
        </v-list-item-title>
        <p class="text-body-small on-surface-variant mt-1" data-testid="vibe64-plan-queue-queued-by">{{ row.lines.queuedBy }}</p>
        <p v-if="row.lines.from" class="text-body-small on-surface-variant" data-testid="vibe64-plan-queue-from">{{ row.lines.from }}</p>
        <template #append>
          <v-menu v-if="compact && canChange">
            <template #activator="{ props: menuProps }">
              <v-btn
                v-bind="menuProps" :ref="(control) => keepMenuRemover(row.entry.id, control, menuProps.ref)"
                v-pending="busy" icon="$moreVert" variant="text" size="small" :aria-label="`Actions for ${row.name}`"
              />
            </template>
            <v-list>
              <v-list-item prepend-icon="$visibility" title="Read" @click="emit('read', row.entry)" />
              <v-list-item
                v-pending="busy || row.first" prepend-icon="$arrowup" title="Move up"
                @click="emit('move', { entry: row.entry, direction: 'up' })"
              />
              <v-list-item
                v-pending="busy || row.last" prepend-icon="$arrowdown" title="Move down"
                @click="emit('move', { entry: row.entry, direction: 'down' })"
              />
              <v-list-item prepend-icon="$delete" title="Remove" @click="confirming = row" />
            </v-list>
          </v-menu>
          <div v-else-if="!compact" class="d-flex align-center flex-wrap ga-1">
            <v-btn
              v-pending="busy" icon="$visibility" variant="text" size="small"
              :aria-label="`Read ${row.name}`" :title="`Read ${row.name}`" @click="emit('read', row.entry)"
            />
            <template v-if="canChange">
              <v-btn
                v-pending="busy || row.first" icon="$arrowup" variant="text" size="small"
                :aria-label="`Move ${row.name} up`" :title="`Move ${row.name} up`"
                @click="emit('move', { entry: row.entry, direction: 'up' })"
              />
              <v-btn
                v-pending="busy || row.last" icon="$arrowdown" variant="text" size="small"
                :aria-label="`Move ${row.name} down`" :title="`Move ${row.name} down`"
                @click="emit('move', { entry: row.entry, direction: 'down' })"
              />
              <v-btn
                :ref="(control) => keepRemover(row.entry.id, control)" v-pending="busy" icon="$delete" variant="text" size="small"
                :aria-label="`Remove ${row.name}`" :title="`Remove ${row.name} from the queue`" @click="confirming = row"
              />
            </template>
          </div>
        </template>
      </v-list-item>
    </v-list>
    <div v-else-if="queue" class="work-plan-queue-empty text-center pa-4" data-testid="vibe64-plan-queue-empty">
      <v-icon icon="$schedule" size="48" class="on-surface-variant mb-4" />
      <p class="text-title-medium mb-2">No queued plans</p>
      <p class="text-body-medium on-surface-variant">
        No plans are queued. Ask for a plan while another is building, or queue one from another session.
      </p>
    </div>
    <v-dialog
      :model-value="Boolean(confirming)" max-width="30rem" aria-labelledby="work-plan-queue-remove-title"
      data-testid="vibe64-plan-queue-remove-dialog" @update:model-value="(open) => open || cancelRemove()"
    >
      <v-card>
        <v-card-title id="work-plan-queue-remove-title" class="text-wrap">Remove queued plan?</v-card-title>
        <v-card-text>
          <p class="text-body-medium">{{ removalQuestion }}</p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="flat" color="primary" autofocus @click="cancelRemove">Cancel</v-btn>
          <v-btn variant="text" color="error" prepend-icon="$delete" @click="confirmRemove">Remove</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.work-plan-queue { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.work-plan-queue-state { overflow-wrap: anywhere; }
.work-plan-queue-row { background: rgb(var(--v-theme-surface-container-low)); }
.work-plan-queue-title { white-space: normal; overflow-wrap: anywhere; }
.work-plan-queue-empty { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; min-height: 12rem; }
</style>
