<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

// Courses → In progress (the one lesson in progress: Open, Restart, Delete)
// and Courses → Archived (finished and archived lessons: Delete). The rows
// come from practice.list through the shared controller; every change is a
// Training action. Restarting and deleting ask once more in the row (announced,
// with Cancel, and given up after a short time); until the first practice.list
// read answers, the section shows a row-shaped placeholder, and a failed first
// read shows its error with Retry.
const props = defineProps({
  learning: { type: /** @type {import("vue").PropType<import("@/types.js").Vibe64Learning>} */ (Object), required: true },
  archived: Boolean
});
const practice = computed(() => props.learning.practice);
const current = computed(() => practice.value.current);
const busy = computed(() => props.learning.state.busy);
const confirming = ref("");
const retrying = ref(false);
// An armed second press is given up after this long, so a distracted person never comes back to a live "Delete for good".
const ARMED_MS = 6000;
let armedTimer = null;
onMounted(() => { void props.learning.readPractice(); });
onBeforeUnmount(() => clearTimeout(armedTimer));

const dateLabel = value => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};
function disarm() {
  clearTimeout(armedTimer);
  confirming.value = "";
}
async function confirmThen(key, action) {
  if (confirming.value !== key) {
    confirming.value = key;
    clearTimeout(armedTimer);
    armedTimer = setTimeout(disarm, ARMED_MS);
    return;
  }
  disarm();
  await action();
}
// A failed first read is retried here; the list is shown, and the error gone, once a read answers.
async function retryRead() {
  retrying.value = true;
  try { await props.learning.readPractice(); } finally { retrying.value = false; }
}
// What the armed button does, said in a polite live region so a screen reader hears the press change its meaning.
const armedNote = computed(() => {
  const key = confirming.value;
  if (!key) return "";
  if (key === "restart") return `Press Archive and restart again to archive ${current.value?.name || "this lesson"} and start it over, or choose Cancel.`;
  if (key === "current") {
    return `Press Delete for good again to delete ${current.value?.name || "this lesson"}, its practice project and its conversation, or choose Cancel.`;
  }
  const entry = practice.value.archived.find(value => value.attemptId === key);
  return `Press Delete for good again to delete archived ${entry?.name || "this lesson"}, or choose Cancel.`;
});
function keydown(event) {
  if (event.key === "Escape" && confirming.value) {
    // Escape gives up the second press, and does not also close Courses.
    event.preventDefault();
    disarm();
  }
}
</script>

<template>
  <section
    class="vibe64-learning-attempts" :aria-labelledby="`vibe64-learning-attempts-${archived ? 'archived' : 'progress'}`"
    :data-test="archived ? 'learning-archived' : 'learning-progress'" @keydown="keydown"
  >
    <h2 :id="`vibe64-learning-attempts-${archived ? 'archived' : 'progress'}`" class="vibe64-learning-attempts__title">
      {{ archived ? "Archived" : "In progress" }}
    </h2>
    <p class="vibe64-learning-attempts__intro">
      {{ archived
        ? "Lessons you finished or archived, each with its practice project and conversation."
        : "Your lesson in progress. It stays paused, with its practice project and conversation, until you finish, restart or delete it." }}
    </p>
    <v-alert
      v-if="learning.state.attemptsError" type="error" variant="tonal" density="compact" class="vibe64-learning-attempts__error"
      data-test="learning-attempts-error"
    >
      {{ learning.state.attemptsError }}
      <v-btn
        v-if="!practice.loaded" variant="text" size="small" :loading="retrying" :disabled="retrying"
        data-test="learning-attempts-retry" @click="retryRead"
      >
        Retry
      </v-btn>
    </v-alert>
    <!-- Always present, so a screen reader hears what a second press does. -->
    <p class="vibe64-learning-attempts__sr" role="status" aria-live="polite" data-test="learning-attempts-armed">{{ armedNote }}</p>

    <template v-if="!practice.loaded">
      <div
        v-if="!learning.state.attemptsError" class="vibe64-learning-attempts__loading" role="status"
        data-test="learning-attempts-loading"
      >
        <v-skeleton-loader type="list-item-two-line" class="vibe64-learning-attempts__skeleton" aria-hidden="true" />
        <span class="vibe64-learning-attempts__sr">{{ archived ? "Loading archived lessons…" : "Loading your lesson…" }}</span>
      </div>
    </template>
    <template v-else-if="!archived">
      <p v-if="practice.loaded && !current" class="vibe64-learning-attempts__empty" data-test="learning-progress-empty">
        No lesson in progress. Start one from Courses.
      </p>
      <div v-else-if="current" class="vibe64-learning-attempts__row" :data-attempt-id="current.attemptId">
        <div class="vibe64-learning-attempts__text">
          <span class="vibe64-learning-attempts__name">{{ current.name }}</span>
          <span class="vibe64-learning-attempts__status">
            {{ current.status === "deleting" ? "Being deleted" : current.projectName || "No practice project" }}
          </span>
        </div>
        <template v-if="current.status !== 'deleting'">
          <v-btn
            variant="flat" color="primary" rounded="pill" :disabled="Boolean(busy)"
            data-test="learning-progress-open" @click="learning.openCurrent()"
          >
            Open
          </v-btn>
          <v-btn
            :variant="confirming === 'restart' ? 'flat' : 'tonal'" :color="confirming === 'restart' ? 'warning' : undefined"
            rounded="pill" :disabled="Boolean(busy)" :loading="busy === 'restart'"
            title="Archive this attempt and start the lesson again" data-test="learning-progress-restart"
            @click="confirmThen('restart', () => learning.restart())"
          >
            {{ confirming === "restart" ? "Archive and restart" : "Restart" }}
          </v-btn>
        </template>
        <v-btn
          :variant="confirming === 'current' ? 'flat' : 'text'" :color="confirming === 'current' ? 'error' : undefined"
          rounded="pill" :disabled="Boolean(busy)" :loading="busy === 'delete'"
          :title="`Delete ${current.name}, its practice project and its conversation`" data-test="learning-progress-delete"
          @click="confirmThen('current', () => learning.deleteAttempt())"
        >
          {{ confirming === "current" ? "Delete for good" : "Delete" }}
        </v-btn>
        <v-btn
          v-if="confirming === 'restart' || confirming === 'current'" variant="text" rounded="pill"
          data-test="learning-attempts-cancel" @click="disarm"
        >
          Cancel
        </v-btn>
      </div>
    </template>

    <template v-else>
      <p v-if="practice.loaded && !practice.archived.length" class="vibe64-learning-attempts__empty" data-test="learning-archived-empty">
        Nothing archived yet.
      </p>
      <ul v-else class="vibe64-learning-attempts__list">
        <li v-for="entry in practice.archived" :key="entry.attemptId" class="vibe64-learning-attempts__row" :data-attempt-id="entry.attemptId">
          <div class="vibe64-learning-attempts__text">
            <span class="vibe64-learning-attempts__name">{{ entry.name }}</span>
            <span class="vibe64-learning-attempts__status">
              {{ entry.reason === "finished" ? "Finished" : "Archived" }} {{ dateLabel(entry.archivedAt) }}{{ entry.hasProject ? " · with practice project" : "" }}
            </span>
          </div>
          <template v-if="confirming === entry.attemptId">
            <v-btn
              variant="flat" color="error" rounded="pill"
              :disabled="Boolean(busy)" data-test="learning-archived-delete-confirm" @click="confirmThen(entry.attemptId, () => learning.deleteArchived(entry.attemptId))"
            >
              Delete for good
            </v-btn>
            <v-btn variant="text" rounded="pill" data-test="learning-attempts-cancel" @click="disarm">Cancel</v-btn>
          </template>
          <v-btn
            v-else variant="text" icon="$delete" :aria-label="`Delete archived ${entry.name}`"
            :title="`Delete archived ${entry.name}`" :disabled="Boolean(busy)" :loading="busy === `archive-delete:${entry.attemptId}`"
            data-test="learning-archived-delete" @click="confirmThen(entry.attemptId, () => learning.deleteArchived(entry.attemptId))"
          />
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.vibe64-learning-attempts { margin: 0 auto; max-width: 48rem; padding: var(--v64-space-4, 16px); }
.vibe64-learning-attempts__title { font: var(--v64-type-title-lg, 600 1.375rem/1.75rem system-ui, sans-serif); margin: 0 0 4px; }
.vibe64-learning-attempts__intro, .vibe64-learning-attempts__empty { color: rgb(var(--v-theme-on-surface-variant)); font-size: 0.875rem; margin: 0 0 var(--v64-space-3, 12px); }
.vibe64-learning-attempts__loading { min-height: 72px; }
.vibe64-learning-attempts__skeleton { background: transparent; }
.vibe64-learning-attempts__sr {
  block-size: 1px; clip-path: inset(50%); inline-size: 1px; margin: -1px; overflow: hidden; padding: 0; position: absolute; white-space: nowrap;
}
.vibe64-learning-attempts__error { margin-bottom: var(--v64-space-2, 8px); }
.vibe64-learning-attempts__list { display: flex; flex-direction: column; gap: var(--v64-space-2, 8px); list-style: none; margin: 0; padding: 0; }
.vibe64-learning-attempts__row {
  align-items: center;
  border: 1px solid rgb(var(--v-theme-outline-variant));
  border-radius: var(--v64-shape-md, 12px);
  display: flex;
  flex-wrap: wrap;
  gap: var(--v64-space-2, 8px);
  min-width: 0;
  padding: 4px 4px 4px var(--v64-space-3, 12px);
}
.vibe64-learning-attempts__text { display: flex; flex: 1 1 12rem; flex-direction: column; min-width: 0; }
.vibe64-learning-attempts__name { font-weight: 600; overflow-wrap: anywhere; }
.vibe64-learning-attempts__status { color: rgb(var(--v-theme-on-surface-variant)); font-size: 0.8125rem; }
.vibe64-learning-attempts .v-btn { letter-spacing: 0; text-transform: none; }
</style>
