<template>
  <Vibe64RepositoryBranches v-if="dashboardContext.active !== false" :dashboard-context="dashboardContext" />
</template>

<script setup>
import Vibe64RepositoryBranches from "@/components/studio/repository/Vibe64RepositoryBranches.vue";

defineProps({
  dashboardContext: { default: () => ({}), type: Object }
});
</script>
