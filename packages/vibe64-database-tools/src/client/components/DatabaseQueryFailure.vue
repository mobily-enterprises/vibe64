<template>
  <section class="database-query-failure" aria-label="Query results">
    <header><strong>Results</strong></header>
    <div class="database-query-failure__body" role="alert">
      <v-icon icon="$databaseOff" size="34" />
      <strong>{{ message }}</strong>
      <span>Check that the table still exists and that you may read it, then try again. Your SQL above is kept.</span>
      <v-btn
        :aria-busy="running ? 'true' : undefined"
        :disabled="running"
        prepend-icon="$refresh"
        type="button"
        variant="tonal"
        @click="emit('retry')"
      >
        Retry
      </v-btn>
    </div>
  </section>
</template>

<script setup>
defineProps({
  message: { type: String, required: true },
  running: { type: Boolean, default: false }
});
const emit = defineEmits(["retry"]);
</script>

<style scoped>
.database-query-failure { display: grid; grid-template-rows: auto minmax(0, 1fr); min-height: 0; overflow: hidden; }
.database-query-failure > header { display: flex; align-items: center; min-height: 3.1rem; padding: 0.45rem 0.75rem; border-bottom: 1px solid rgb(var(--v-theme-outline-variant)); }
.database-query-failure__body { display: grid; align-content: center; justify-items: center; gap: 0.4rem; padding: 2rem; color: rgba(var(--v-theme-on-surface), 0.62); text-align: center; }
.database-query-failure__body strong { color: rgb(var(--v-theme-on-surface)); }
.database-query-failure__body span { max-width: 30rem; font-size: 0.74rem; }
</style>
