<script setup>
import Vibe64AssistantShellContext from "./components/Vibe64AssistantShellContext.vue";
import Vibe64LocalColleagueHost from "./components/Vibe64LocalColleagueHost.vue";
import Vibe64LocalVoiceHost from "./components/Vibe64LocalVoiceHost.vue";
import Vibe64LearningOverlay from "./components/learning/Vibe64LearningOverlay.vue";
import Vibe64LearningRouteHold from "./components/learning/Vibe64LearningRouteHold.vue";
import { RouterView } from "vue-router";
import ShellErrorHost from "@jskit-ai/shell-web/client/components/ShellErrorHost";
import { AiOnboardingHost } from "@local/vibe64-accounts/client";
import { useVibe64FileLinks } from "./composables/useVibe64FileLinks.js";
import { useVibe64InAppLinks } from "./composables/useVibe64InAppLinks.js";

// File links in a chat open in Files first; other in-app links follow the router.
useVibe64FileLinks();
useVibe64InAppLinks();
</script>

<template>
  <v-app>
    <Vibe64AssistantShellContext local>
      <Vibe64LocalVoiceHost><Vibe64LearningRouteHold><RouterView /></Vibe64LearningRouteHold><Vibe64LocalColleagueHost /><Vibe64LearningOverlay /></Vibe64LocalVoiceHost>
      <!-- Its account reads are scoped to the page's project, so it waits with the page. -->
      <Vibe64LearningRouteHold><AiOnboardingHost can-configure actor-key="local" /></Vibe64LearningRouteHold>
    </Vibe64AssistantShellContext>
    <ShellErrorHost />
  </v-app>
</template>

<style>
/* Notice colours and disabled controls use the shared semantic theme. */
:is(.bg-surface-variant, [role="status"], [role="alert"]) .v-btn--disabled {
  color: inherit !important;
  opacity: 0.65;
}

:is(.bg-surface-variant, [role="status"], [role="alert"])
  .v-btn--disabled:is(.v-btn--variant-flat, .v-btn--variant-elevated) {
  color: rgb(var(--v-theme-on-surface)) !important;
}

/* The shared goal control has no color prop for its hard-coded paused indicator. */
.v-application .assistant-goal .assistant-goal__light--paused {
  background: rgb(var(--v-theme-warning));
  box-shadow: 0 0 0 3px rgba(var(--v-theme-warning), 0.12);
}

.v-application .v-btn.v-btn--variant-outlined.text-primary:not(.v-btn--disabled) {
  background: rgba(var(--v-theme-primary), 0.1) !important;
  border-color: rgba(var(--v-theme-primary), 0.32) !important;
  color: rgb(var(--v-theme-primary)) !important;
}

.v-application .v-btn.v-btn--variant-outlined.text-primary:not(.v-btn--disabled):hover {
  background: rgba(var(--v-theme-primary), 0.14) !important;
}

.v-application .v-field--variant-outlined .v-field__outline {
  --v-field-border-opacity: 1;
  color: rgba(var(--v-theme-on-surface), 0.42);
}

.v-application .v-field--variant-outlined.v-field--focused {
  box-shadow: 0 0 0 2px rgba(var(--v-theme-primary), 0.28);
}

.v-application .v-field--variant-outlined.v-field--focused .v-field__outline {
  color: rgb(var(--v-theme-primary));
}
</style>
