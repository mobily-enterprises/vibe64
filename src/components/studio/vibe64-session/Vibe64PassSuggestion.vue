<template>
  <v-alert class="vibe64-pass-suggestion mb-2 px-2 py-1" density="compact" :icon="false" role="status" type="info" variant="tonal">
    <p class="text-body-small vibe64-pass-suggestion__text">
      {{ headline }} {{ detail }}
    </p>
    <p v-if="passes.error.value" class="text-body-small vibe64-pass-suggestion__text" role="alert">{{ passes.error.value }}</p>
    <div class="vibe64-pass-suggestion__actions">
      <v-btn
        v-if="startKey"
        v-pending="passes.starting.value === startKey"
        :aria-label="`Run ${pass.title}`"
        color="primary"
        density="compact"
        :disabled="Boolean(passes.changing.value) || (Boolean(passes.starting.value) && passes.starting.value !== startKey)"
        size="small"
        variant="flat"
        @click="runNow()"
      >
        Run
      </v-btn>
      <v-btn density="compact" :disabled="Boolean(passes.starting.value || passes.changing.value)" size="small" variant="text" @click="passes.snooze(pass)">
        Later
      </v-btn>
      <v-btn density="compact" :disabled="Boolean(passes.starting.value || passes.changing.value)" size="small" variant="text" @click="passes.dismiss(pass)">
        Dismiss
      </v-btn>
    </div>
  </v-alert>
</template>

<script setup>
// The one pass suggested now, above the composer: Run starts it since its last completed run (the full codebase when it
// never completed), Later hides it for a week and Dismiss until it completes again. It only offers; the pass starts on
// Run alone. The full test suite, which the server may suggest in place of a pass, has words of its own, and its Run
// sends Main chat's full test suite request.
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { FULL_TEST_SUITE_ID, counted, runKey, scopeRun } from "@/composables/useVibe64Passes.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_MS = 60_000;

const props = defineProps({
  passes: { type: /** @type {import("vue").PropType<import("@/types.js").Vibe64Passes>} */ (Object), required: true },
  pass: { type: /** @type {import("vue").PropType<import("@/composables/useVibe64Passes.js").Vibe64Pass>} */ (Object), required: true }
});
const suite = computed(() => props.pass.id === FULL_TEST_SUITE_ID);
const usualRun = computed(() => scopeRun(props.pass, "since-last"));
// What starting holds while Run is being sent; empty when there is nothing to run.
const startKey = computed(() => (suite.value ? FULL_TEST_SUITE_ID : usualRun.value ? runKey(props.pass, usualRun.value) : ""));
// What changed: a pass counts files (since it last completed, or in all), the full test suite commits.
const changes = computed(() => (suite.value ? counted(props.pass.commitsSince, "commit") : counted(props.pass.filesSince, "file")));
// The day count reads `now`, never Date.now(), so a suggestion left open counts on as days pass without a new read.
const now = ref(Date.now());
let clock = null;
onMounted(() => {
  clock = setInterval(() => { now.value = Date.now(); }, CLOCK_MS);
});
onBeforeUnmount(() => clearInterval(clock));
const days = computed(() => {
  const count = Math.max(1, Math.floor((now.value - Date.parse(props.pass.lastRun)) / DAY_MS));
  return `${count} ${count === 1 ? "day" : "days"}`;
});
const headline = computed(() => {
  if (suite.value) {
    return props.pass.lastRun
      ? `The full test suite hasn't passed on this app for ${days.value} and ${changes.value}.`
      : "Vibe64 has no record of the full test suite passing on this app. Run it?";
  }
  return props.pass.lastRun
    ? `Your app has changed a lot since ${props.pass.title} was last completed. Run it again?`
    : `${props.pass.title} has never been completed on this app. Run it?`;
});
const detail = computed(() => {
  if (suite.value && props.pass.lastRun) return "Run it?";
  if (suite.value || !props.pass.lastRun) return `${changes.value} so far.`;
  return `${changes.value} changed in ${days.value}.`;
});

function runNow() {
  return suite.value ? props.passes.runFullTestSuite() : props.passes.run(props.pass, usualRun.value);
}
</script>

<style scoped>
.vibe64-pass-suggestion :deep(.v-alert__content) {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
}

.vibe64-pass-suggestion__text {
  flex: 1 1 14rem;
  margin: 0;
  min-width: 0;
}

.vibe64-pass-suggestion__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
</style>
