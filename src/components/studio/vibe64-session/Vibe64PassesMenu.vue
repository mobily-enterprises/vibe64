<template>
  <component
    :is="mobile ? VBottomSheet : VMenu"
    v-model="opened"
    :close-on-content-click="false"
    :content-props="{ role: 'dialog', 'aria-label': 'Passes' }"
    location="top start"
    max-width="440"
    @update:model-value="onOpenChange"
  >
    <template #activator="{ props: activatorProps }">
      <v-btn
        v-bind="activatorProps"
        aria-haspopup="dialog"
        aria-label="Passes"
        class="vibe64-passes__trigger"
        icon="$checklist"
        size="small"
        title="Passes: improve your app"
        variant="text"
      />
    </template>
    <v-card class="vibe64-passes" rounded="lg" @keydown.esc.stop.prevent="opened = false">
      <div class="vibe64-passes__header">
        <span class="text-title-medium">Passes</span>
        <v-btn aria-label="Close passes" icon="$close" size="small" variant="text" @click="opened = false" />
      </div>
      <div class="vibe64-passes__body">
        <p v-if="blockedReason" class="text-body-small vibe64-passes__muted vibe64-passes__note" role="status">{{ blockedReason }}</p>
        <v-alert v-if="passes.unavailable.value" class="mb-1" density="compact" type="warning" variant="tonal">{{ passes.unavailable.value }}</v-alert>
        <v-alert v-if="passes.error.value" class="mb-1" density="compact" type="error" variant="tonal">{{ passes.error.value }}</v-alert>
        <!-- The one pass suggested now: its usual run, Later and Dismiss. -->
        <div v-if="suggested" class="vibe64-passes__suggestion" role="status">
          <span class="text-body-small vibe64-passes__name">{{ suggested.title }} is due</span>
          <v-btn
            v-if="suggestedRun"
            :aria-label="`Run ${suggested.title}: ${suggestedRun.label}`"
            color="primary"
            :disabled="runBlocked"
            :loading="passes.starting.value === runKey(suggested, suggestedRun)"
            size="x-small"
            variant="tonal"
            @click="start(suggested, suggestedRun)"
          >
            Run
          </v-btn>
          <v-btn :disabled="Boolean(passes.changing.value)" size="x-small" variant="text" @click="passes.snooze(suggested)">Later</v-btn>
          <v-btn :disabled="Boolean(passes.changing.value)" size="x-small" variant="text" @click="passes.dismiss(suggested)">Dismiss</v-btn>
        </div>
        <v-alert v-if="passes.loadError.value && !list.length" density="compact" type="error" variant="tonal">
          {{ passes.loadError.value }}
          <v-btn size="small" variant="text" @click="passes.reload()">Retry</v-btn>
        </v-alert>
        <v-skeleton-loader v-else-if="!list.length" type="list-item@6" />
        <ul v-else class="vibe64-passes__list">
          <li v-for="pass in list" :key="pass.id" class="vibe64-passes__row">
            <div class="vibe64-passes__line">
              <div class="vibe64-passes__text">
                <span class="text-body-medium vibe64-passes__name">{{ pass.title }}</span>
                <span class="text-label-small vibe64-passes__muted">{{ lastRunLabel(pass) }}</span>
              </div>
              <v-btn
                :aria-controls="`vibe64-pass-about-${pass.id}`"
                :aria-expanded="String(about === pass.id)"
                :aria-label="`About ${pass.title}`"
                :icon="about === pass.id ? '$collapse' : '$info'"
                size="x-small"
                variant="text"
                @click="about = about === pass.id ? '' : pass.id"
              />
              <div class="vibe64-passes__runs">
                <v-btn
                  v-if="markDone(pass)"
                  :aria-label="`Mark ${pass.title} done`"
                  :disabled="markBlocked"
                  :loading="marking(pass)"
                  size="x-small"
                  variant="text"
                  @click="passes.markPassesDone([pass.id])"
                >
                  Mark done
                </v-btn>
                <v-tooltip v-for="passRun in pass.runs" :key="passRun.id" :text="runHint(passRun)" location="top" max-width="320">
                  <template #activator="{ props: tooltip }">
                    <v-btn
                      v-bind="tooltip"
                      :aria-label="`Run ${pass.title}: ${passRun.label}`"
                      color="primary"
                      :disabled="runBlocked"
                      :loading="passes.starting.value === runKey(pass, passRun)"
                      size="x-small"
                      variant="tonal"
                      @click="start(pass, passRun)"
                    >
                      {{ RUN_LABELS[passRun.id] || passRun.label }}
                    </v-btn>
                  </template>
                </v-tooltip>
              </div>
            </div>
            <div v-if="about === pass.id" :id="`vibe64-pass-about-${pass.id}`" class="text-body-small vibe64-passes__muted vibe64-passes__about">
              <p>{{ pass.description }}</p>
              <p v-if="pass.unavailable && !passes.unavailable.value">{{ pass.unavailable }}</p>
              <p v-if="onlyWhenNamed(pass)">{{ ONLY_WHEN_NAMED_NOTE }}</p>
            </div>
          </li>
        </ul>
        <!-- Several passes, one run for all of them: closed until opened. -->
        <details v-if="runnable.length > 1" class="vibe64-passes__series">
          <summary class="text-body-medium">Run several…</summary>
          <fieldset class="vibe64-passes__ticks">
            <legend class="text-label-small vibe64-passes__muted">{{ SERIES_NOTE }}</legend>
            <v-checkbox
              v-for="id in runnable"
              :key="id"
              v-model="ticked"
              class="vibe64-passes__tick"
              density="compact"
              hide-details
              :label="titleOf(id)"
              :value="id"
            />
          </fieldset>
          <div class="vibe64-passes__runs">
            <v-btn
              v-for="seriesRun in seriesRuns"
              :key="seriesRun.id"
              :aria-label="`Run the ticked passes: ${seriesRun.label}`"
              color="primary"
              :disabled="runBlocked || !ticked.length"
              :loading="passes.starting.value === `series:${seriesRun.id}`"
              size="x-small"
              variant="tonal"
              @click="startSeries(seriesRun.id)"
            >
              {{ seriesRun.label }}
            </v-btn>
          </div>
        </details>
        <p v-if="list.some((pass) => pass.runs.some(({ id }) => id === 'deep'))" class="text-label-small vibe64-passes__muted vibe64-passes__note">
          {{ DEEP_NOTE }}
        </p>
      </div>
    </v-card>
  </component>
</template>

<script setup>
// The chat's Passes: one line per pass Genesis offers, with when it last completed in this project and a small button
// for each run Genesis offers (Whole, Since last, Deep); its description, and why it can't run, behind its info button.
// The one pass suggested now heads the list with Run, Later and Dismiss. Review and Deslop show Mark done when a
// finished plan's Review and Deslop covered exactly their changes since their last recorded run. Run several… holds a
// tick for each pass and one run for all of them. Every run is a request of its own: a pass never joins a plan.
import { computed, ref, watch } from "vue";
import { useDisplay } from "vuetify";
import { VBottomSheet, VMenu } from "vuetify/components";
import { passRunsOnlyWhenNamed } from "@local/vibe64-runtime/shared/assistantFinishing";
import { runKey } from "@/composables/useVibe64Passes.js";

const runDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
// A deep run reads every file: said once, under the list.
const DEEP_NOTE = "Deep reads every file: much slower, and it uses far more of your AI's allowance.";
const SERIES_NOTE = "Tick passes, then choose one run for all of them. They run one after another in one request.";
const ONLY_WHEN_NAMED_NOTE = "Runs only when you ask for it by name: never in Run several.";
// Genesis's labels carry their size and commit; the buttons keep a word each, and their tooltips the rest.
const RUN_LABELS = Object.freeze({ whole: "Whole", "since-last": "Since last", deep: "Deep" });
// The runs several passes can share, in the order the list offers them.
const SERIES_RUNS = Object.freeze([
  { id: "whole", label: "Whole app" },
  { id: "since-last", label: "Since last" },
  { id: "deep", label: "Deep" }
]);

const props = defineProps({
  passes: { type: /** @type {import("vue").PropType<import("@/types.js").Vibe64Passes>} */ (Object), required: true },
  // Why Run is unavailable now, such as a running turn; empty while it can start.
  blockedReason: { type: String, default: "" }
});
const { xs: mobile } = useDisplay();
const opened = ref(false);
// The pass whose description is open, one at a time.
const about = ref("");
const list = computed(() => props.passes.passes.value);
const suggested = computed(() => props.passes.recommendation.value);
// The suggested pass's usual run: since its last completed run when it has one, otherwise the whole app.
const suggestedRun = computed(() => suggested.value?.runs.find(({ id }) => id === "since-last") ||
  suggested.value?.runs.find(({ id }) => id === "whole") || null);
// Run waits while the AI works and while another run is being sent.
const runBlocked = computed(() => Boolean(props.blockedReason) || Boolean(props.passes.starting.value));
const onlyWhenNamed = (pass) => passRunsOnlyWhenNamed(pass);
const markDone = (pass) => Boolean(props.passes.markDone.value?.[pass.id]);
// Mark done waits while the AI works, as the server refuses it then, and while another change to the list is pending.
const markBlocked = computed(() => Boolean(props.blockedReason) || Boolean(props.passes.changing.value));
const marking = (pass) => props.passes.changing.value === `done:${pass.id}`;
// The passes Run several can run, in Genesis's order: none until the person ticks them.
const runnable = computed(() => props.passes.order.value.filter((id) => list.value.some((pass) => pass.id === id && pass.runs.length)));
const ticked = ref(/** @type {string[]} */ ([]));
watch(() => runnable.value.join(","), () => {
  ticked.value = ticked.value.filter((id) => runnable.value.includes(id));
});
// Whole app always; Since last and Deep when every ticked pass offers them.
const seriesRuns = computed(() => SERIES_RUNS.filter(({ id }) => id === "whole" ||
  ticked.value.every((ticks) => list.value.find((pass) => pass.id === ticks)?.runs.some((passRun) => passRun.id === id))));

/** @param {string} id */
const titleOf = (id) => list.value.find((pass) => pass.id === id)?.title || id;

/** @param {import("@/composables/useVibe64Passes.js").Vibe64Pass} pass */
function lastRunLabel(pass) {
  if (!pass.lastRun) return "Never completed";
  const since = pass.commitsSince === null ? "" : ` · ${pass.commitsSince} ${pass.commitsSince === 1 ? "commit" : "commits"} since`;
  return `Last: ${runDate.format(new Date(pass.lastRun))}${since}`;
}

/** What a run's button stands for: Genesis's whole label, and the deep run's cost. */
function runHint(passRun) {
  return passRun.id === "deep" ? `${passRun.label}. ${DEEP_NOTE}` : passRun.label;
}

function onOpenChange(value) {
  if (value) void props.passes.reload();
  else about.value = "";
}

async function start(pass, passRun) {
  if (await props.passes.run(pass, passRun)) opened.value = false;
}

async function startSeries(runId) {
  if (await props.passes.runSeries(ticked.value, runId)) opened.value = false;
}
</script>

<style scoped>
.vibe64-passes__trigger {
  flex-shrink: 0;
}

.vibe64-passes__header {
  align-items: center;
  display: flex;
  justify-content: space-between;
  padding: 0.5rem 0.5rem 0 1rem;
}

.vibe64-passes__body {
  max-height: min(70vh, 36rem);
  overflow-y: auto;
  padding: 0 0.75rem 0.75rem 1rem;
}

.vibe64-passes__note {
  margin: 0.25rem 0;
}

.vibe64-passes__suggestion {
  align-items: center;
  background: rgb(var(--v-theme-secondary-container));
  border-radius: 0.5rem;
  color: rgb(var(--v-theme-on-secondary-container));
  display: flex;
  gap: 0.25rem;
  margin-bottom: 0.25rem;
  padding: 0.125rem 0.25rem 0.125rem 0.5rem;
}

.vibe64-passes__suggestion .vibe64-passes__name {
  flex: 1 1 auto;
}

.vibe64-passes__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.vibe64-passes__row {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  padding: 0.25rem 0;
}

.vibe64-passes__row:first-child {
  border-top: 0;
}

/* One line per pass: its name and last run, its info button, then its runs; nothing wraps. */
.vibe64-passes__line {
  align-items: center;
  display: flex;
  gap: 0.25rem;
  min-height: 2.25rem;
}

.vibe64-passes__text {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  line-height: 1.2;
  min-width: 0;
}

.vibe64-passes__name,
.vibe64-passes__text .text-label-small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vibe64-passes__runs {
  display: flex;
  flex: 0 0 auto;
  gap: 0.25rem;
}

.vibe64-passes__about {
  padding: 0 0 0.25rem;
}

.vibe64-passes__about p {
  margin: 0.125rem 0;
}

.vibe64-passes__series {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  padding-top: 0.375rem;
}

.vibe64-passes__series summary {
  cursor: pointer;
  padding: 0.25rem 0;
}

.vibe64-passes__ticks {
  border: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 0 0.75rem;
  margin: 0 0 0.375rem;
  min-width: 0;
  padding: 0;
}

.vibe64-passes__ticks legend {
  margin-bottom: 0.125rem;
  padding: 0;
  width: 100%;
}

.vibe64-passes__tick {
  flex: 0 1 auto;
}

.vibe64-passes__muted {
  color: rgb(var(--v-theme-on-surface-variant));
}
</style>
