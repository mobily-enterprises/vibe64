<script setup>
import { computed } from "vue";

// A deep run's parts as Vibe64 counts them from its agents' recorded reads: each part's files, how many were read in
// full and how many are missing. A part with missing files is ticked only once they are read, or once the person accepts
// it as it is by answering the AI's question in the chat; the plan shows who accepted it and why, as information only.
const props = defineProps({
  deepRun: { type: Object, required: true }
});
const parts = computed(() => props.deepRun.parts || []);
const missingTotal = computed(() => parts.value.reduce((total, part) => total + (part.accepted ? 0 : part.missing), 0));
</script>

<template>
  <section class="deep-run mb-5" aria-label="Deep run parts" data-testid="vibe64-deep-run">
    <div class="d-flex align-center flex-wrap ga-2 mb-2">
      <v-icon icon="$checklist" size="20" color="primary" />
      <span class="text-title-small">Deep run</span>
      <span class="text-body-small on-surface-variant">{{ deepRun.inventory }} files in its inventory, without generated or vendored files, as .gitattributes marks them</span>
      <v-chip v-if="parts.length" :color="missingTotal ? 'warning' : 'success'" variant="tonal" size="small">
        <span class="text-high-emphasis">{{ missingTotal ? `${missingTotal} not read in full` : 'Every part read in full' }}</span>
      </v-chip>
    </div>
    <p class="text-body-small on-surface-variant mb-3">{{ deepRun.request }}</p>
    <v-alert v-if="deepRun.problem" type="warning" variant="tonal" density="compact" class="mb-3">{{ deepRun.problem }}</v-alert>
    <v-alert v-if="deepRun.unmeasured?.length" type="warning" variant="tonal" density="compact" class="mb-3">
      Vibe64 cannot measure what {{ deepRun.unmeasured.join(' and ') }} reads, so no part here can be proven read.
    </v-alert>
    <v-list v-if="parts.length" density="compact" class="pa-0 bg-transparent" aria-label="Parts">
      <v-list-item v-for="part in parts" :key="part.key" rounded="lg" border class="deep-run-part mb-2 px-3 py-2">
        <div class="d-flex align-start flex-wrap ga-2">
          <span class="deep-run-title text-body-medium">{{ part.title }}</span>
        </div>
        <div class="d-flex align-center flex-wrap ga-2 mt-1" role="status">
          <span class="text-body-small on-surface-variant">Files {{ part.files }}</span>
          <span class="text-body-small on-surface-variant">· Read in full {{ part.readInFull }}</span>
          <v-chip v-if="part.missing" :color="part.accepted ? undefined : 'warning'" variant="tonal" size="x-small">
            <span class="text-high-emphasis">Missing {{ part.missing }}</span>
          </v-chip>
          <v-chip v-if="part.accepted" color="primary" variant="tonal" size="x-small" prepend-icon="$checkCircle">
            <span class="text-high-emphasis">Accepted as is</span>
          </v-chip>
        </div>
        <p v-if="part.accepted" class="text-body-small mt-1">
          Accepted by {{ part.accepted.by }}: {{ part.accepted.reason }}
        </p>
        <details v-if="part.missing && part.missingFiles?.length" class="deep-run-missing mt-1">
          <summary class="text-body-small">Files not read in full</summary>
          <ul class="text-body-small">
            <li v-for="file in part.missingFiles" :key="file"><code>{{ file }}</code></li>
            <li v-if="part.missing > part.missingFiles.length">and {{ part.missing - part.missingFiles.length }} more</li>
          </ul>
        </details>
      </v-list-item>
    </v-list>
  </section>
</template>

<style scoped>
.deep-run-title { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.deep-run-missing ul { margin: 0.25rem 0 0 1.25rem; }
.deep-run-missing code { overflow-wrap: anywhere; }
</style>
