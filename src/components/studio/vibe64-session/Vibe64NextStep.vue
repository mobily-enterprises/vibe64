<template>
  <section
    v-if="step"
    class="vibe64-next-step mb-2"
    :class="{ 'vibe64-next-step--line': line }"
    role="status"
    data-testid="vibe64-next-step"
    :data-state="step.state"
  >
    <v-icon class="vibe64-next-step__icon" :icon="step.icon" size="20" aria-hidden="true" />
    <div class="vibe64-next-step__text">
      <!-- The status is one line, cut with an ellipsis; its tooltip shows the whole of it (useTruncatedTooltip). -->
      <v-tooltip :model-value="headlineOpen" :text="step.headline" location="top" max-width="480" @update:model-value="requestHeadline">
        <template #activator="{ props: tooltip }">
          <p
            v-bind="headlineProps(tooltip)"
            class="text-title-small text-truncate vibe64-next-step__headline"
            :tabindex="headlineCut ? 0 : undefined"
            v-on="headlineEvents"
          >
            {{ step.headline }}
          </p>
        </template>
      </v-tooltip>
      <p v-if="step.supporting" class="text-body-small">{{ step.supporting }}</p>
      <p v-if="step.next" class="text-body-small vibe64-next-step__muted">{{ step.next }}</p>
      <!-- A held action says why it can't be pressed now, and when it can. -->
      <p v-if="waits" :id="waitsId" class="text-body-small vibe64-next-step__muted">{{ waits }}</p>
      <p v-if="actionError" class="text-body-small vibe64-next-step__error" role="alert">{{ actionError }}</p>
      <!-- What went wrong, closed until opened: the request's status, who it is for, and its error. -->
      <details v-if="step.details" :key="request?.messageId">
        <summary class="text-body-small">Details</summary>
        <p v-if="step.label" class="text-body-small">{{ step.label }}</p>
        <p class="text-body-small">{{ step.details }}</p>
      </details>
    </div>
    <div v-if="step.primary || step.secondary || reportable" class="vibe64-next-step__actions">
      <!-- A request that failed can be reported from where it shows, with this chat. -->
      <v-btn v-if="reportable" size="small" variant="text" data-vibe64-report-problem @click="problemReport.open({ includeChat: true })">
        Report a problem
      </v-btn>
      <!-- Stop, pressed, says Stopping… and keeps its focus (v-pending) until the stop settles. -->
      <v-btn
        v-if="step.secondary && !pending"
        v-pending="stoppingNow"
        size="small"
        variant="text"
        :disabled="step.secondary.kind === 'no' && !step.primary?.enabled"
        @click="emit('secondary', step.secondary.kind)"
      >
        {{ stoppingNow ? "Stopping…" : step.secondary.label }}
      </v-btn>
      <v-btn
        v-if="step.primary && !stoppingNow"
        v-pending="pending"
        class="vibe64-next-step__primary"
        color="primary"
        size="small"
        variant="flat"
        :disabled="!step.primary.enabled && !pending"
        :aria-describedby="waits ? waitsId : undefined"
        @click="emit('primary', step.primary.kind)"
      >
        <span :class="{ 'vibe64-next-step__label-pending': pending }">{{ step.primary.label }}</span>
        <span v-if="pending" class="position-absolute">{{ step.primary.progress }}</span>
      </v-btn>
    </div>
  </section>
</template>

<script setup>
import { computed, useId, watch } from "vue";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useProblemReport } from "@/composables/useProblemReport.js";
import { useTruncatedTooltip } from "@/composables/useTruncatedTooltip.js";

// The one next step above Main chat's message box (assistantNextStep): what waits or runs, and the one action that
// continues it, with the action that stops it starting by itself beside it. A tonal card: its icon, a title-small
// headline on one line, then body-small lines and its actions, the next step the one filled button; on a phone they
// take their own row. A long headline (a plan's item, say) is cut with an ellipsis and never takes over the chat's
// height; its tooltip shows the whole of it.
const props = defineProps({
  // assistantNextStep's step, null when nothing waits or runs.
  step: { type: Object, default: null },
  // The saved routing request it reads, for its Details and the snackbar a newly stopped request gives.
  request: { type: Object, default: null },
  active: Boolean,
  // A refused action, kept beside it until the person acts again or the request moves on.
  actionError: { type: String, default: "" },
  // The work's Stop is being pressed, here or beside the message box.
  stopping: Boolean
});
// primary: the filled action's kind; secondary: stop, skip, no or view-plan.
const emit = defineEmits(["primary", "secondary"]);
const feedback = useShellWebErrorRuntime();
const problemReport = useProblemReport();
const waitsId = `vibe64-next-step-waits-${useId()}`;
const pending = computed(() => Boolean(props.step?.primary?.progress));
// While its Stop goes, nothing else is offered.
const stoppingNow = computed(() => props.stopping && props.step?.secondary?.kind === "stop");
// A held action's reason: "Continue is available when this answer ends."
const waits = computed(() => props.step?.primary?.waits ? `${props.step.primary.label} is ${props.step.primary.waits}.` : "");
// A step with nothing to press and nothing more to say is one line.
const line = computed(() => !props.step?.primary && !props.step?.secondary && !props.step?.supporting && !props.step?.next);
const reportable = computed(() => Boolean(props.step?.report && problemReport.available));
const {
  activatorProps: headlineProps, truncated: headlineCut, open: headlineOpen, request: requestHeadline, on: headlineEvents
} = useTruncatedTooltip(() => props.step?.headline);
watch(() => [props.request?.messageId, props.request?.status], ([id, status], [previousId, previousStatus]) => {
  if (!props.active || !id || id !== previousId || status !== "waiting" || previousStatus === "waiting" || !props.request.stopped) return;
  feedback.report({ source: "vibe64.chat.review", message: "Paused at your request.", intent: "action-feedback",
    severity: "info", channel: "snackbar", dedupeKey: `vibe64.chat.review:${id}` });
});
</script>

<style scoped>
.vibe64-next-step {
  align-items: flex-start;
  background: rgb(var(--v-theme-surface-container-high));
  border-radius: 12px;
  color: rgb(var(--v-theme-on-surface));
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  max-width: 100%;
  min-width: 0;
  padding: 8px 12px;
}

.vibe64-next-step--line {
  align-items: center;
  padding-block: 4px;
}

.vibe64-next-step__icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
  margin-top: 2px;
}

.vibe64-next-step__text {
  flex: 1 1 14rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.vibe64-next-step__text p {
  margin: 0;
}

.vibe64-next-step__muted {
  color: rgb(var(--v-theme-on-surface-variant));
}

.vibe64-next-step__error {
  color: rgb(var(--v-theme-error));
}

.vibe64-next-step__actions {
  align-items: center;
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
  margin-inline-start: auto;
  max-width: 100%;
}

.vibe64-next-step__label-pending {
  visibility: hidden;
}

summary {
  align-content: center;
  cursor: pointer;
  min-height: 32px;
  text-decoration: underline;
}

/* A touch screen's targets are 48dp: the buttons' are JSKIT's own (a small button keeps it), and Details is given its.
   A long press on the status shows its tooltip, not the browser's text selection. */
@media (pointer: coarse) {
  summary {
    min-height: 48px;
  }

  .vibe64-next-step__headline {
    -webkit-touch-callout: none;
    user-select: none;
  }
}
</style>
