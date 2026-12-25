<script setup>
import Vibe64AssistantShellContext from "./components/Vibe64AssistantShellContext.vue";
import Vibe64LocalColleagueHost from "./components/Vibe64LocalColleagueHost.vue";
import Vibe64LocalVoiceHost from "./components/Vibe64LocalVoiceHost.vue";
import Vibe64LearningOverlay from "./components/learning/Vibe64LearningOverlay.vue";
import Vibe64LearningRouteHold from "./components/learning/Vibe64LearningRouteHold.vue";
import { RouterView } from "vue-router";
import ShellErrorHost from "@jskit-ai/shell-web/client/components/ShellErrorHost";
import { AiOnboardingHost } from "@local/vibe64-accounts/client";
import { useVibe64HiddenTabAnimationPause } from "./composables/useVibe64HiddenTabAnimationPause.js";
import { useVibe64InAppLinks } from "./composables/useVibe64InAppLinks.js";

useVibe64InAppLinks();
useVibe64HiddenTabAnimationPause();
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
/* A hidden tab shows nothing, so nothing animates there (useVibe64HiddenTabAnimationPause marks it). */
html[data-v64-hidden] *, html[data-v64-hidden] *::before, html[data-v64-hidden] *::after {
  animation-play-state: paused !important;
}

/* Vuetify's indeterminate spinners animate stroke-dash every frame on the main thread. The arc stays still here and
   only Vuetify's own rotation of the svg, a transform, moves it. */
.v-progress-circular--indeterminate .v-progress-circular__overlay {
  animation: none;
  stroke-dasharray: 80, 200;
  stroke-dashoffset: -15px;
}

/* Vuetify's indeterminate bar animates custom properties its bars' left and right follow, a layout every frame. The
   same sweep moves each full-width bar by translateX and scaleX instead; Vuetify's paused and running states still
   apply. Each keyframe is the bar's left edge and width from Vuetify's indeterminate-ltr and -rtl. */
.v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate {
  animation-name: none;
}

.v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate:is(.long, .short) {
  animation-duration: 2.2s;
  animation-iteration-count: infinite;
  left: 0;
  right: 0;
  transform-origin: left center;
  will-change: transform;
}

.v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate.long {
  animation-name: v64-progress-linear-long;
}

.v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate.short {
  animation-name: v64-progress-linear-short;
}

.v-progress-linear:not(.v-progress-linear--variant-split).v-progress-linear--reverse .v-progress-linear__indeterminate.long {
  animation-name: v64-progress-linear-long-reverse;
}

.v-progress-linear:not(.v-progress-linear--variant-split).v-progress-linear--reverse .v-progress-linear__indeterminate.short {
  animation-name: v64-progress-linear-short-reverse;
}

@keyframes v64-progress-linear-long {
  0%, 60% { transform: translateX(-90%) scaleX(0.83); }
  100% { transform: translateX(107%) scaleX(0.28); }
}

@keyframes v64-progress-linear-short {
  0% { transform: translateX(-200%) scaleX(1.93); }
  60%, 100% { transform: translateX(107%) scaleX(0.01); }
}

@keyframes v64-progress-linear-long-reverse {
  0%, 60% { transform: translateX(107%) scaleX(0.83); }
  100% { transform: translateX(-35%) scaleX(0.28); }
}

@keyframes v64-progress-linear-short-reverse {
  0% { transform: translateX(107%) scaleX(1.93); }
  60%, 100% { transform: translateX(-8%) scaleX(0.01); }
}

/* A person who asked for less motion sees no sweep: the long bar stays as a still partial bar, and the short one rests. */
@media (prefers-reduced-motion: reduce) {
  .v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate:is(.long, .short) {
    animation: none;
    will-change: auto;
  }

  .v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate.long {
    transform: scaleX(0.4);
  }

  .v-progress-linear:not(.v-progress-linear--variant-split) .v-progress-linear__indeterminate.short {
    transform: scaleX(0);
  }

  /* A reversed bar names its own animation, more specifically than the rule above: it stops here too. */
  .v-progress-linear:not(.v-progress-linear--variant-split).v-progress-linear--reverse .v-progress-linear__indeterminate:is(.long, .short) {
    animation: none;
  }

  .v-progress-linear:not(.v-progress-linear--variant-split).v-progress-linear--reverse .v-progress-linear__indeterminate.long {
    transform-origin: right center;
  }
}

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
