<template>
  <v-menu
    v-if="resultsButtonVisible"
    :close-on-content-click="false"
    location="bottom end"
  >
    <template #activator="{ props: menuProps }">
      <v-btn
        v-bind="menuProps"
        :aria-label="outputResultsLabel"
        icon="$download"
        size="small"
        :title="outputResultsLabel"
        variant="text"
      />
    </template>

    <v-card class="vibe64-launch-controls__results-card">
      <v-card-item
        prepend-icon="$download"
        subtitle="Immutable snapshots from this session"
        title="Build results"
      />

      <v-alert
        v-if="outputExecution.error"
        class="vibe64-launch-controls__results-error"
        density="compact"
        type="error"
        variant="tonal"
      >
        {{ outputExecution.error.message }}
      </v-alert>

      <p v-if="outputResults.length < 1 && !outputExecution.error" class="vibe64-launch-controls__results-empty">
        No build results yet. A finished build's downloads appear here.
      </p>

      <v-list v-if="outputResults.length" density="comfortable">
        <v-list-item
          v-for="result in outputResults"
          :key="result.id"
          :href="result.href"
          prepend-icon="$download"
          :subtitle="outputResultSubtitle(result)"
          :title="result.name"
        />
      </v-list>
    </v-card>
  </v-menu>
</template>

<script setup>
// The output's downloadable build results and the error of a failed build.
import { computed } from "vue";

const props = defineProps({
  surface: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64OutputControlsSurface.js").Vibe64OutputControlsSurface>} */ (Object)
  }
});

/** @type {import("@/composables/useVibe64OutputControlsSurface.js").Vibe64OutputControlsSurface} */
const {
  outputExecution,
  outputResults,
  outputTargets
} = props.surface;

const resultsButtonVisible = computed(() => Boolean(
  outputResults.value.length > 0 ||
  outputExecution.value.error ||
  outputTargets.value.some((target) => Array.isArray(target?.downloads) && target.downloads.length > 0)
));
const outputResultsLabel = computed(() => {
  const count = outputResults.value.length;
  if (count > 0) {
    return `${count} downloadable ${count === 1 ? "result" : "results"}`;
  }
  return outputExecution.value.error ? "Build results need attention" : "No build results yet";
});

// The unit is chosen from the rounded value, so 1,048,575 bytes reads "1.0 MB", never "1024.0 KB".
function outputResultSize(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (unit < units.length - 1 && Number(value.toFixed(1)) >= 1024);
  return `${value.toFixed(1)} ${units[unit]}`;
}

function outputResultSubtitle(result = {}) {
  const size = outputResultSize(Number(result.size || 0));
  const digest = String(result.sha256 || "");
  return digest ? `${size} · SHA-256 ${digest.slice(0, 12)}…` : size;
}
</script>

<style scoped>
.vibe64-launch-controls__results-card {
  max-width: min(30rem, calc(100vw - 1.5rem));
  min-width: min(22rem, calc(100vw - 1.5rem));
}

.vibe64-launch-controls__results-empty {
  margin: 0;
  padding: 0 1rem 1rem;
}

.vibe64-launch-controls__results-error {
  margin: 0 0.75rem 0.5rem;
  overflow-wrap: anywhere;
}
</style>
