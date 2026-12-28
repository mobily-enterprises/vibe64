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
      <!-- A dot while files the AI left out wait for the person: only they decide them, here. -->
      <v-badge class="vibe64-passes__trigger" color="error" dot :model-value="waitingCount > 0">
        <v-btn
          v-bind="activatorProps"
          aria-haspopup="dialog"
          :aria-label="waitingCount ? `Passes: ${counted(waitingCount, 'file')} wait for you` : 'Passes'"
          icon="$checklist"
          size="small"
          :title="waitingCount ? `Passes: ${counted(waitingCount, 'file')} wait for you` : 'Passes: improve your app'"
          variant="text"
        />
      </v-badge>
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
        <p v-if="passes.laterItems?.value" class="text-body-small vibe64-passes__muted vibe64-passes__note" role="status">
          {{ counted(passes.laterItems.value, "item") }} left for later in later.md
        </p>
        <!-- The one pass suggested now, or the full test suite: its usual run, Later and Dismiss. -->
        <div v-if="suggested" class="vibe64-passes__suggestion" role="status">
          <span class="text-body-small vibe64-passes__name">{{ suggested.title }} is due</span>
          <v-btn
            v-if="suiteDue || suggestedRun"
            v-pending="passes.starting.value === suggestedKey"
            :aria-label="suiteDue ? `Run ${suggested.title}` : `Run ${suggested.title}: ${suggestedRun.label}`"
            color="primary"
            :disabled="runBlocked && passes.starting.value !== suggestedKey"
            size="x-small"
            variant="tonal"
            @click="suiteDue ? startSuite() : start(suggested, suggestedRun)"
          >
            Run
          </v-btn>
          <v-btn :disabled="Boolean(passes.changing.value)" size="x-small" variant="text" @click="passes.snooze(suggested)">Later</v-btn>
          <v-btn :disabled="Boolean(passes.changing.value)" size="x-small" variant="text" @click="passes.dismiss(suggested)">Dismiss</v-btn>
        </div>
        <!-- The running pass and where it is: Genesis's step, as the server reads it from Genesis's pass status, and the
             person's Abandon, the one way a pass stops (no AI can), which asks first. -->
        <div v-if="runningLedger" class="vibe64-passes__line vibe64-passes__running">
          <div class="vibe64-passes__text" role="status">
            <span class="text-body-medium vibe64-passes__name">{{ runningTitle }}</span>
            <span v-if="runningStep" class="text-label-small vibe64-passes__muted">{{ runningStep }}</span>
          </div>
          <v-btn
            :aria-label="`Abandon ${runningTitle}`"
            color="error"
            :disabled="Boolean(passes.changing.value)"
            size="small"
            variant="text"
            @click="abandoning = true"
          >
            Abandon
          </v-btn>
        </div>
        <!-- The running pass's files its AI left out on its own: they wait for the person's Leave out or Add, which only the
             person does, and the pass completes once each is decided. -->
        <section v-if="waiting.length" aria-labelledby="vibe64-passes-waiting" class="vibe64-passes__waiting">
          <h3 id="vibe64-passes-waiting" class="text-title-small">{{ waitingTitle }}</h3>
          <p class="text-body-small vibe64-passes__muted">
            Leave out keeps a file out of the pass; Add has the AI read it. The pass completes once you decide each.
          </p>
          <ul aria-labelledby="vibe64-passes-waiting" class="vibe64-passes__list">
            <li v-for="file in waiting" :key="file.path" class="vibe64-passes__line vibe64-passes__waiting-file">
              <div class="vibe64-passes__text">
                <span class="text-body-medium vibe64-passes__name" :title="file.path">{{ file.path }}</span>
                <span class="text-label-small vibe64-passes__muted" :title="file.reason">{{ file.reason }}</span>
              </div>
              <v-btn
                v-pending="passes.changing.value === `ledger:leave-out:${file.path}`"
                :aria-label="`Leave out ${file.path}`"
                :disabled="Boolean(passes.changing.value)"
                size="small"
                variant="text"
                @click="passes.decideFiles([file.path], 'leave-out')"
              >
                Leave out
              </v-btn>
              <v-btn
                v-pending="passes.changing.value === `ledger:add:${file.path}`"
                :aria-label="`Add ${file.path}`"
                :disabled="Boolean(passes.changing.value)"
                size="small"
                variant="tonal"
                @click="passes.decideFiles([file.path], 'add')"
              >
                Add
              </v-btn>
            </li>
          </ul>
          <div v-if="waiting.length > 1" class="vibe64-passes__waiting-all">
            <v-btn
              v-pending="passes.changing.value === 'ledger:leave-out:all'"
              :disabled="Boolean(passes.changing.value)"
              size="small"
              variant="text"
              @click="passes.decideFiles(waiting.map(({ path }) => path), 'leave-out')"
            >
              Leave out {{ waiting.length === waitingCount ? "all" : `these ${waiting.length}` }}
            </v-btn>
            <v-btn
              v-pending="passes.changing.value === 'ledger:add:all'"
              :disabled="Boolean(passes.changing.value)"
              size="small"
              variant="text"
              @click="passes.decideFiles(waiting.map(({ path }) => path), 'add')"
            >
              Add {{ waiting.length === waitingCount ? "all" : `these ${waiting.length}` }}
            </v-btn>
          </div>
        </section>
        <!-- The full test suite, when it is not the suggestion: when it last passed, and its Run. -->
        <div v-if="suite && !suiteDue" class="vibe64-passes__line vibe64-passes__suite">
          <div class="vibe64-passes__text">
            <span class="text-body-medium vibe64-passes__name">Full test suite</span>
            <span class="text-label-small vibe64-passes__muted">{{ suiteLabel }}</span>
          </div>
          <v-btn
            v-pending="passes.starting.value === FULL_TEST_SUITE_ID"
            aria-label="Run Full test suite"
            :disabled="runBlocked && passes.starting.value !== FULL_TEST_SUITE_ID"
            size="small"
            variant="tonal"
            @click="startSuite()"
          >
            Run
          </v-btn>
        </div>
        <v-alert v-if="passes.loadError.value && !list.length" density="compact" type="error" variant="tonal">
          {{ passes.loadError.value }}
          <v-btn size="small" variant="text" @click="passes.reload()">Retry</v-btn>
        </v-alert>
        <v-skeleton-loader v-else-if="!list.length" type="list-item@6" />
        <template v-else>
          <!-- Select passes as you select emails, then run them: one selected runs as itself, several one after another. -->
          <div class="vibe64-passes__bar" :class="{ 'vibe64-passes__bar--selecting': selected.length > 0 }">
            <v-checkbox-btn
              aria-label="Select all passes"
              class="vibe64-passes__check"
              density="compact"
              :disabled="!runnable.length"
              :indeterminate="selected.length > 0 && !allSelected"
              :model-value="selected.length > 0"
              @update:model-value="toggleAll()"
            />
            <span class="text-label-large vibe64-passes__count" role="status">
              {{ selected.length ? `${selected.length} selected` : "Select passes to run" }}
            </span>
            <template v-if="selected.length">
              <v-btn color="primary" :disabled="runBlocked" size="small" variant="flat" @click="openRun()">Run</v-btn>
            </template>
          </div>
          <!-- The regular passes, selected as emails are; then the one-off passes Genesis runs only when named, each run
               on its own from its row. -->
          <template v-for="group in groups" :key="group.id">
            <h3 v-if="group.title" :id="`vibe64-passes-${group.id}`" class="text-title-small vibe64-passes__group">{{ group.title }}</h3>
            <ul
              class="vibe64-passes__list"
              :aria-label="group.title ? undefined : 'Passes to run'"
              :aria-labelledby="group.title ? `vibe64-passes-${group.id}` : undefined"
            >
              <li
                v-for="pass in group.passes"
                :key="pass.id"
                class="vibe64-passes__row"
                :class="{ 'vibe64-passes__row--selected': selected.includes(pass.id), 'vibe64-passes__row--off': !pass.runs.length }"
              >
                <div class="vibe64-passes__line" @click="toggle(pass)">
                  <v-checkbox-btn
                    v-if="!group.title"
                    v-model="selected"
                    :aria-label="`Select ${pass.title}`"
                    class="vibe64-passes__check"
                    density="compact"
                    :disabled="!pass.runs.length"
                    :value="pass.id"
                    @click.stop
                  />
                  <div class="vibe64-passes__text">
                    <span class="text-body-medium vibe64-passes__name">{{ pass.title }}</span>
                    <span class="text-label-small vibe64-passes__muted">{{ lastRunLabel(pass) }}</span>
                  </div>
                  <v-btn
                    v-if="group.title"
                    v-pending="passes.starting.value === pass.id || passes.starting.value.startsWith(`${pass.id}:`)"
                    :aria-label="`Run ${pass.title}`"
                    color="primary"
                    :disabled="!pass.runs.length || runBlocked && !passes.starting.value.startsWith(`${pass.id}:`)"
                    size="small"
                    variant="tonal"
                    @click.stop="openRun(pass)"
                  >
                    Run
                  </v-btn>
                  <v-btn
                    :aria-controls="`vibe64-pass-about-${pass.id}`"
                    :aria-expanded="String(about === pass.id)"
                    :aria-label="`About ${pass.title}`"
                    :icon="about === pass.id ? '$collapse' : '$info'"
                    size="x-small"
                    variant="text"
                    @click.stop="about = about === pass.id ? '' : pass.id"
                  />
                </div>
                <div v-if="about === pass.id" :id="`vibe64-pass-about-${pass.id}`" class="text-body-small vibe64-passes__muted vibe64-passes__about">
                  <p>{{ pass.description }}</p>
                  <p v-if="pass.unavailable && !passes.unavailable.value">{{ pass.unavailable }}</p>
                  <p v-if="onlyWhenNamed(pass)">{{ ONLY_WHEN_NAMED_NOTE }}</p>
                </div>
              </li>
            </ul>
          </template>
        </template>
      </div>
    </v-card>
    <!-- Run asks one thing: since each pass last ran (the default), or every file again. Named for what it runs. -->
    <v-dialog v-model="choosing" :aria-label="runTitle" max-width="400">
      <v-card :title="runTitle" rounded="lg">
        <v-card-text class="pt-2">
          <!-- The passes it runs, whole: supporting text wraps, where the card's one-line subtitle is cut short. -->
          <p v-if="runSubtitle" class="text-body-medium vibe64-passes__run-list">{{ runSubtitle }}</p>
          <v-radio-group v-model="scope" class="vibe64-passes__scope" density="compact" hide-details>
            <v-radio value="since-last">
              <template #label>
                <span class="vibe64-passes__option">
                  <span class="text-body-large">Since it last ran</span>
                  <span class="text-body-small vibe64-passes__muted">{{ sinceLastNote }}</span>
                </span>
              </template>
            </v-radio>
            <v-radio value="whole">
              <template #label>
                <span class="vibe64-passes__option">
                  <span class="text-body-large">Read every file again</span>
                  <span class="text-body-small vibe64-passes__muted">Every file of the app as it is now, even what hasn't changed since it last ran.</span>
                </span>
              </template>
            </v-radio>
          </v-radio-group>
          <v-alert v-if="passes.error.value" class="mt-2" density="compact" type="error" variant="tonal">{{ passes.error.value }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="choosing = false">Cancel</v-btn>
          <v-btn v-pending="Boolean(passes.starting.value)" color="primary" :disabled="Boolean(blockedReason)" variant="flat" @click="runChosen()">
            Run
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
    <!-- Abandon asks first: the pass stops and isn't recorded as done. -->
    <v-dialog v-model="abandoning" :aria-label="abandonTitle" max-width="400">
      <v-card :title="abandonTitle" rounded="lg">
        <v-card-text class="pt-2">
          <p class="text-body-medium">
            The pass stops where it is and isn't recorded as done. What it changed so far stays in the session.
          </p>
          <v-alert v-if="passes.error.value" class="mt-2" density="compact" type="error" variant="tonal">{{ passes.error.value }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="abandoning = false">Cancel</v-btn>
          <v-btn v-pending="passes.changing.value === 'abandon'" color="error" variant="flat" @click="abandonRunning()">
            Abandon
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </component>
</template>

<script setup>
// The chat's Passes: one line per pass Genesis offers, with when it last completed in this project (date and time) and
// the files changed since, a tick to select it and an info button for its description and why it can't run. Selected passes, as emails are selected, run from
// the bar above the list: its Run asks whether they cover their changes since each last ran (the default; a pass that
// never ran, or one Genesis offers no since-last run for, covers the full codebase) or every file again, which are Genesis's own since-last and whole runs (the whole run has the AI read every file even for a pass done before), sent as
// Genesis gives them. One selected runs as itself, several one after another in one request. The one pass
// suggested now heads the list with Run, Later and Dismiss; the full test suite does when it is the suggestion ("Full
// test suite is due"), and otherwise has its own row above the passes with when it last passed and its Run. Every run
// is a request of its own, and nothing here marks a pass done: Genesis does, when the pass finishes. While a pass runs,
// its row says Genesis's step for it ("Step 2 of 6: Read") with the person's Abandon, which asks first (only the person
// stops a pass), and the files its AI left out on its own wait for the person's Leave out or Add (the trigger shows a dot
// meanwhile): only the person settles them, and the pass completes once they do.
import { computed, ref, watch } from "vue";
import { useDisplay } from "vuetify";
import { VBottomSheet, VMenu } from "vuetify/components";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { passRunsOnlyWhenNamed } from "@local/vibe64-runtime/shared/assistantFinishing";
import { FULL_TEST_SUITE_ID, counted, runKey, runTime, scopeRun, stepLabel, titleList } from "@/composables/useVibe64Passes.js";

const ONLY_WHEN_NAMED_NOTE = "Runs only when you ask for it by name, on its own: never with other passes.";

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
// The running pass's files its AI left out, waiting for the person; its title as Genesis lists it. A Passes without a
// running pass's files shows none.
const runningLedger = computed(() => props.passes.ledger?.value || null);
const waiting = computed(() => runningLedger.value?.waiting || []);
const waitingCount = computed(() => runningLedger.value?.counts.waiting || 0);
// The running pass's title as Genesis lists it, and Genesis's step for it; both empty while no pass runs.
const runningTitle = computed(() => {
  const id = runningLedger.value?.pass || "";
  return list.value.find((pass) => pass.id === id)?.title || id;
});
const runningStep = computed(() => stepLabel(runningLedger.value?.step));
// The person's Abandon of the running pass, once they confirm it; the dialog closes when it is done.
const abandoning = ref(false);
const abandonTitle = computed(() => `Abandon ${runningTitle.value}?`);
async function abandonRunning() {
  if (await props.passes.abandon()) abandoning.value = false;
}
const waitingTitle = computed(() => {
  const title = runningTitle.value;
  return `${title}: ${counted(waitingCount.value, "file")} the AI left out ${waitingCount.value === 1 ? "waits" : "wait"} for you`;
});
// The suggested pass's usual run: since its last completed run when it has one, otherwise the full codebase.
const suggestedRun = computed(() => suggested.value && scopeRun(suggested.value, "since-last"));
// The full test suite: when it last passed, and whether it is the suggestion.
const suite = computed(() => props.passes.fullTestSuite.value);
const suiteDue = computed(() => suggested.value?.id === FULL_TEST_SUITE_ID);
const suggestedKey = computed(() => (suiteDue.value ? FULL_TEST_SUITE_ID : suggestedRun.value ? runKey(suggested.value, suggestedRun.value) : ""));
const suiteLabel = computed(() => {
  if (!suite.value?.lastPassedAt) return "No passing run recorded";
  const { commitsSince } = suite.value;
  const since = commitsSince === null ? "" : ` · ${counted(commitsSince, "commit")} since`;
  return `Last passed: ${runTime(suite.value.lastPassedAt)}${since}`;
});
// Run waits while the AI works and while another run is being sent.
const runBlocked = computed(() => Boolean(props.blockedReason) || Boolean(props.passes.starting.value));
const onlyWhenNamed = (pass) => passRunsOnlyWhenNamed(pass);
// The passes that run together, in Genesis's order: Select all selects these.
const runnable = computed(() => props.passes.order.value.filter((id) => list.value.some((pass) => pass.id === id && pass.runs.length)));
// The regular passes in the order they run (Genesis's Master pass order, as Run runs them), then the one-off passes
// Genesis runs only when a person names them, under their own heading.
const groups = computed(() => [
  { id: "regular", title: "", passes: ordered(list.value.filter((pass) => !onlyWhenNamed(pass))) },
  { id: "one-off", title: "One-off passes", passes: list.value.filter(onlyWhenNamed) }
].filter((group) => group.passes.length));
// The selected passes' ids, none until the person selects them: regular passes only.
const selected = ref(/** @type {string[]} */ ([]));
watch(() => list.value.map((pass) => `${pass.id}:${pass.runs.length}`).join(","), () => {
  selected.value = selected.value.filter((id) => runnable.value.includes(id));
});
const allSelected = computed(() => runnable.value.length > 0 && runnable.value.every((id) => selected.value.includes(id)));
const selectedPasses = computed(() => list.value.filter((pass) => selected.value.includes(pass.id)));
// The one-off pass whose row's Run opened the dialog; null when the dialog runs the selection.
const oneOff = ref(/** @type {import("@/composables/useVibe64Passes.js").Vibe64Pass | null} */ (null));
// Every pass selected is Genesis's Master pass, when it can run here: Run sends its request, as Colleague does.
const masterRun = computed(() => (!oneOff.value && allSelected.value && runnable.value.length === props.passes.order.value.length
  ? props.passes.master.value : null));
// What Run's dialog runs: the one-off pass alone, the Master pass, or the selected passes.
const runPasses = computed(() => (oneOff.value ? [oneOff.value] : masterRun.value ? [masterRun.value] : selectedPasses.value));
// Run's dialog: open, and what the run covers, since each pass last ran unless the person picks every file again.
const choosing = ref(false);
const scope = ref(/** @type {"since-last" | "whole"} */ ("since-last"));
// The passes Since it last ran gives the full codebase: those that never ran, and those whose last record names no commit
// in the app's history, for which Genesis offers no since-last run.
const wholeApp = computed(() => ordered(runPasses.value).filter((pass) => scopeRun(pass, "since-last")?.id !== "since-last"));
const neverRun = computed(() => wholeApp.value.filter((pass) => !pass.lastRun));
const untold = computed(() => wholeApp.value.filter((pass) => pass.lastRun));
const runTitle = computed(() => (runPasses.value.length === 1 ? `Run ${runPasses.value[0].title}` : `Run ${runPasses.value.length} passes`));
// The passes Run runs, in order: the Master pass's own (Genesis's list), or the selected passes.
const runSeries = computed(() => (masterRun.value
  ? masterRun.value.passes.map((id) => list.value.find((pass) => pass.id === id)).filter(Boolean)
  : ordered(runPasses.value)));
const runSubtitle = computed(() => (runPasses.value.length > 1 || masterRun.value
  ? `${titleList(runSeries.value.map(({ title }) => title))}, one after another.` : ""));
// What Since it last ran covers: a pass that never ran, or whose changes since Vibe64 can't tell, covers the full
// codebase, and says so.
const sinceLastNote = computed(() => {
  if (runPasses.value.length === 1) {
    const [pass] = runPasses.value;
    if (!pass.lastRun) return "It has never run here, so this covers the full codebase.";
    return untold.value.length ? "Vibe64 can't tell what changed since it last ran, so this covers the full codebase."
      : `Its changes since ${lastRunLabel(pass).replace(/^Last: /u, "")}.`;
  }
  if (!wholeApp.value.length) return "Each pass covers its changes since it last ran.";
  if (neverRun.value.length === runPasses.value.length) return "None of them has run here yet, so they cover the full codebase.";
  const titles = (passList) => titleList(passList.map(({ title }) => title));
  const reasons = [
    ...(neverRun.value.length ? [`${titles(neverRun.value)} never ran`] : []),
    ...(untold.value.length ? [`Vibe64 can't tell what changed since ${titles(untold.value)} last ran`] : [])
  ].join(" and ");
  const covers = `so ${wholeApp.value.length === 1 ? "it covers" : "they cover"} the full codebase.`;
  return wholeApp.value.length === runPasses.value.length ? `${reasons}, ${covers}`
    : `Each pass covers its changes since it last ran; ${reasons}, ${covers}`;
});

/** Passes in Genesis's order, as several run. */
function ordered(passList) {
  const order = props.passes.order.value;
  return [...passList].sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
}

/** Opens Run's dialog for the selected passes, or for one one-off pass from its row. */
function openRun(pass = null) {
  oneOff.value = pass;
  scope.value = "since-last";
  choosing.value = true;
}

/**
 * Runs the selected passes over what the dialog chose. One pass runs Genesis's own request for it: since its last run, or
 * the whole app when it never ran or Read every file again is chosen; every pass selected runs Genesis's Master pass so too.
 * Several run one after another in one request.
 */
async function runChosen() {
  if (runPasses.value.length > 1) return startSeries(scope.value);
  const [pass] = runPasses.value;
  const passRun = scopeRun(pass, scope.value);
  if (passRun) await start(pass, passRun);
}

/**
 * The bar's tick, as a mail list's: with anything selected it clears the selection, otherwise it selects every pass.
 * It is ticked while anything is selected (with some, it shows its dash), so each click flips it as the browser's
 * checkbox flips; ticked only with all selected, clearing some left the native box ticked and the next click lost.
 */
function toggleAll() {
  selected.value = selected.value.length ? [] : [...runnable.value];
}

/** A regular pass's line selects it, as its tick does; a one-off pass or one with no run can't be selected. */
function toggle(pass) {
  if (!runnable.value.includes(pass.id)) return;
  selected.value = selected.value.includes(pass.id) ? selected.value.filter((id) => id !== pass.id) : [...selected.value, pass.id];
}

/**
 * When a pass last completed, and the files changed since; no count when Genesis names no commit to count from.
 * @param {import("@/composables/useVibe64Passes.js").Vibe64Pass} pass
 */
function lastRunLabel(pass) {
  if (!pass.lastRun) return "Never completed";
  const since = Number.isInteger(pass.filesSince) ? ` · ${counted(pass.filesSince, "file")} changed since` : "";
  return `Last: ${runTime(pass.lastRun)}${since}`;
}

function onOpenChange(value) {
  if (value) void props.passes.reload();
  else about.value = "";
}

async function start(pass, passRun) {
  if (!await props.passes.run(pass, passRun)) return;
  if (!oneOff.value) selected.value = [];
  oneOff.value = null;
  choosing.value = false;
  opened.value = false;
}

async function startSuite() {
  if (!await props.passes.runFullTestSuite()) return;
  opened.value = false;
}

async function startSeries(runId) {
  if (!await props.passes.runSeries(selected.value, runId)) return;
  selected.value = [];
  choosing.value = false;
  opened.value = false;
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

/* The One-off passes heading: a list subheader, set apart from the regular passes above it. */
.vibe64-passes__group {
  color: rgb(var(--v-theme-on-surface-variant));
  margin: 0.75rem 0 0.25rem 0.25rem;
}

.vibe64-passes__run-list {
  color: rgb(var(--v-theme-on-surface-variant));
  margin-bottom: 0.5rem;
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

.vibe64-passes__line.vibe64-passes__running,
.vibe64-passes__line.vibe64-passes__suite {
  cursor: default;
  margin-bottom: 0.25rem;
  padding-left: 0.5rem;
}

.vibe64-passes__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

/* The selection bar: always one line, so selecting never moves the list; tinted while passes are selected. */
.vibe64-passes__bar {
  align-items: center;
  background: rgb(var(--v-theme-surface-container-high));
  border-radius: 0.5rem;
  display: flex;
  gap: 0.25rem;
  margin-bottom: 0.25rem;
  min-height: 2.75rem;
  padding: 0 0.25rem 0 0;
  position: sticky;
  top: 0;
  z-index: 1;
}

.vibe64-passes__bar--selecting {
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

.vibe64-passes__count {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vibe64-passes__check {
  flex: 0 0 auto;
}

.vibe64-passes__row {
  border-radius: 0.5rem;
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
}

.vibe64-passes__row--selected {
  background: rgb(var(--v-theme-secondary-container));
  border-top-color: transparent;
  color: rgb(var(--v-theme-on-secondary-container));
}

.vibe64-passes__row--selected + .vibe64-passes__row {
  border-top-color: transparent;
}

.vibe64-passes__row:first-child {
  border-top: 0;
}

/* One line per pass: its name and last run, its info button, then its runs; nothing wraps. */
.vibe64-passes__line {
  align-items: center;
  cursor: pointer;
  display: flex;
  gap: 0.25rem;
  min-height: 2.75rem;
  padding-right: 0.25rem;
}

.vibe64-passes__row--off .vibe64-passes__line {
  cursor: default;
}

.vibe64-passes__line:hover {
  background: rgba(var(--v-theme-on-surface), 0.04);
  border-radius: 0.5rem;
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

.vibe64-passes__about {
  padding: 0 0.5rem 0.375rem 2.5rem;
}

.vibe64-passes__about p {
  margin: 0.125rem 0;
}

.vibe64-passes__option {
  display: flex;
  flex-direction: column;
  line-height: 1.3;
  padding: 0.25rem 0;
}

.vibe64-passes__muted {
  color: rgb(var(--v-theme-on-surface-variant));
}

/* The files waiting for the person: a tinted block above the passes, one line a file with its two buttons. */
.vibe64-passes__waiting {
  background: rgb(var(--v-theme-error-container));
  border-radius: 0.5rem;
  color: rgb(var(--v-theme-on-error-container));
  margin-bottom: 0.5rem;
  padding: 0.5rem 0.25rem 0.25rem 0.5rem;
}

.vibe64-passes__waiting .vibe64-passes__muted {
  color: inherit;
}

.vibe64-passes__waiting p {
  margin: 0.125rem 0 0.25rem;
}

.vibe64-passes__line.vibe64-passes__waiting-file {
  cursor: default;
}

.vibe64-passes__waiting-all {
  display: flex;
  justify-content: flex-end;
}
</style>
