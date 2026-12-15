<template>
  <section
    v-if="step"
    ref="card"
    class="vibe64-next-step mb-2"
    role="status"
    data-testid="vibe64-next-step"
    :data-state="step.state"
  >
    <!-- Closed, the card is one row: icon, headline cut with an ellipsis, More, and its actions. Nothing on it wraps. -->
    <div class="vibe64-next-step__row">
      <v-icon class="vibe64-next-step__icon" :icon="step.icon" size="20" aria-hidden="true" />
      <div class="vibe64-next-step__text">
        <!-- The status is one line, cut with an ellipsis; its tooltip shows the whole of it (useTruncatedTooltip). -->
        <v-tooltip :model-value="headlineOpen" :text="step.headline" location="top" max-width="480" @update:model-value="requestHeadline">
          <template #activator="{ props: tooltip }">
            <p
              v-bind="headlineProps(tooltip)"
              class="text-title-small text-truncate vibe64-next-step__headline"
              :tabindex="headlineFocusable ? 0 : undefined"
              v-on="headlineEvents"
            >
              {{ step.headline }}
            </p>
          </template>
        </v-tooltip>
        <!-- An action's error stays in view while the card is closed, cut to one line; More shows the whole of it. -->
        <p v-if="actionError && !open" class="text-body-small text-truncate vibe64-next-step__error" role="alert">{{ actionError }}</p>
      </div>
      <v-btn
        v-if="hasMore"
        :aria-controls="moreId"
        :aria-expanded="String(open)"
        :aria-label="open ? 'Show less' : 'Show more'"
        class="vibe64-next-step__more"
        :icon="open ? '$collapse' : '$expand'"
        size="small"
        variant="text"
        @click="open = !open"
      />
      <div v-if="checksHostId || $slots['background-tasks'] || rowSecondary || step.primary || reportOnRow" class="vibe64-next-step__actions">
        <!-- The host's session-checks icon, teleported here (vibe64SessionChecks.js); empty, it takes no room. The chat's
             background tasks icon comes straight after it. -->
        <span v-if="checksHostId" :id="checksHostId" class="vibe64-next-step__checks" data-testid="vibe64-next-step-checks" />
        <slot name="background-tasks" />
        <v-btn v-if="reportOnRow" size="small" variant="text" data-vibe64-report-problem @click="problemReport.open({ includeChat: true })">
          Report a problem
        </v-btn>
        <!-- Stop, pressed, says Stopping… and keeps its focus (v-pending) until the stop settles; a waiting plan's Pause
             says Pausing… the same way. -->
        <v-btn
          v-if="rowSecondary"
          v-pending="stoppingNow || secondaryPending"
          size="small"
          variant="text"
          @click="emit('secondary', step.secondary.kind)"
        >
          {{ stoppingNow ? "Stopping…" : secondaryPending ? step.secondary.progress : step.secondary.label }}
        </v-btn>
        <!-- The next step is the one filled button. Pause beside Stop (a working or checking plan) is a text button as Stop
             is: neither is the step that goes on. -->
        <v-btn
          v-if="step.primary && !stoppingNow"
          v-pending="pending"
          class="vibe64-next-step__primary"
          :color="primaryQuiet ? undefined : 'primary'"
          size="small"
          :variant="primaryQuiet ? 'text' : 'flat'"
          :disabled="!step.primary.enabled && !pending"
          :aria-describedby="waits ? waitsId : undefined"
          @click="emit('primary', step.primary.kind)"
        >
          <span :class="{ 'vibe64-next-step__label-pending': pending }">{{ step.primary.label }}</span>
          <span v-if="pending" class="position-absolute">{{ step.primary.progress }}</span>
        </v-btn>
      </div>
    </div>
    <!-- Opened: the rest of what the card says, and the actions the row has no room for on a phone or a narrow column. -->
    <v-expand-transition>
      <div v-show="open" :id="moreId" class="vibe64-next-step__more-text">
        <p v-if="step.supporting" class="text-body-small">{{ step.supporting }}</p>
        <p v-if="step.next" class="text-body-small vibe64-next-step__muted">{{ step.next }}</p>
        <!-- A held action says why it can't be pressed now, and when it can. -->
        <p v-if="waits" :id="waitsId" class="text-body-small vibe64-next-step__muted">{{ waits }}</p>
        <p v-if="actionError" class="text-body-small vibe64-next-step__error">{{ actionError }}</p>
        <!-- What went wrong, closed until opened: the request's status, who it is for, and its error. -->
        <details v-if="step.details" :key="request?.messageId">
          <summary class="text-body-small">Details</summary>
          <p v-if="step.label" class="text-body-small">{{ step.label }}</p>
          <p class="text-body-small">{{ step.details }}</p>
        </details>
        <div v-if="movedSecondary || reportMoved" class="vibe64-next-step__moved">
          <v-btn v-if="reportMoved" size="small" variant="text" data-vibe64-report-problem @click="problemReport.open({ includeChat: true })">
            Report a problem
          </v-btn>
          <v-btn v-if="movedSecondary" size="small" variant="text" @click="emit('secondary', step.secondary.kind)">
            {{ step.secondary.label }}
          </v-btn>
        </div>
      </div>
    </v-expand-transition>
  </section>
</template>

<script setup>
import { computed, ref, useId, useTemplateRef, watch } from "vue";
import { useDisplay } from "vuetify";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useProblemReport } from "@/composables/useProblemReport.js";
import { useTruncatedTooltip } from "@/composables/useTruncatedTooltip.js";
import { turnStopSentence } from "@local/vibe64-terminals/shared/turnStopText";

// The one next step above Main chat's message box (assistantNextStep): what waits or runs, and the one action that
// continues it, with the action that stops it starting by itself beside it. A tonal card that is one row however it
// waits or runs: its icon, a title-small headline cut with an ellipsis (its tooltip shows the whole of it), More, and
// its actions, the next step the one filled button. More opens the rest: its supporting line, what comes next, why an
// action waits, its Details and, on a phone or in a chat column too narrow for them, the secondary actions the row has
// no room for (Stop and Pause stay on it). It closes again whenever the step changes; an action's error stays in view
// as one cut line. A plan waiting for the person, or paused, is this same one-row card: its line, Pause or Resume, and
// behind More how it goes on.
const props = defineProps({
  // assistantNextStep's step, null when nothing waits or runs.
  step: { type: Object, default: null },
  // The saved routing request it reads, for its Details and the snackbar a newly stopped request gives.
  request: { type: Object, default: null },
  active: Boolean,
  // A refused action, kept beside it until the person acts again or the request moves on.
  actionError: { type: String, default: "" },
  // The work's Stop is being pressed, here or beside the message box.
  stopping: Boolean,
  // The action being sent (the chat's routingActionSending): a waiting plan's Pause says Pausing… meanwhile.
  pendingAction: { type: String, default: "" },
  // The id of the place, before the row's actions, where the host's session-checks icon goes; "" for none.
  checksHostId: { type: String, default: "" }
});
// primary: the action's kind; secondary: stop, view-plan, or a waiting plan's pause.
const emit = defineEmits(["primary", "secondary"]);
const feedback = useShellWebErrorRuntime();
const problemReport = useProblemReport();
const waitsId = `vibe64-next-step-waits-${useId()}`;
const pending = computed(() => Boolean(props.step?.primary?.progress));
// A secondary action being sent (a waiting plan's Pause): it says so, as Stop says Stopping….
const secondaryPending = computed(() => Boolean(props.step?.secondary?.progress));
// Pause beside a running plan's Stop is drawn as Stop is: a text button, never the filled next step.
const primaryQuiet = computed(() => props.step?.primary?.kind === "pause");
// While its Stop goes, nothing else is offered.
const stoppingNow = computed(() => props.stopping && props.step?.secondary?.kind === "stop");
/**
 * A held action's reason, "" when it isn't held: "Continue is available when this answer ends."
 * @param {{ label: string, waits?: string } | null | undefined} action
 */
function heldReason(action) {
  return action?.waits ? `${action.label} is ${action.waits}.` : "";
}
const waits = computed(() => heldReason(props.step?.primary));
const reportable = computed(() => Boolean(props.step?.report && problemReport.available));
const { xs: phone } = useDisplay();
// The card's own content width: on a computer the chat's column can be narrowed to 320 px (useVibe64ChatColumnResize),
// narrower than a phone's screen, so the window alone can't say whether the row has room.
const cardElement = useTemplateRef("card");
const cardWidth = ref(0);
watch(cardElement, (element, _previous, onCleanup) => {
  if (!element || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(([entry]) => { cardWidth.value = entry.contentRect.width; });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});
// The widest row (Report a problem, View plan and Implement plan, with the icon and More) takes about 442 px: below
// 28rem the card is laid out as on a phone.
const ROW_ROOM_PX = 448;
const compact = computed(() => phone.value || cardWidth.value > 0 && cardWidth.value < ROW_ROOM_PX);
const moreId = `vibe64-next-step-more-${useId()}`;
const open = ref(false);
// No secondary action is offered while the primary is submitted, but Stop beside a Pause being sent, which stays where
// it was. Stop and Pause stay one tap away on the row; any other (View plan), and Report a problem, move behind More when
// the row has no room for them.
const pinned = computed(() => ["stop", "pause"].includes(props.step?.secondary?.kind));
const offersSecondary = computed(() => Boolean(props.step?.secondary) && (!pending.value || primaryQuiet.value));
const rowSecondary = computed(() => offersSecondary.value && (pinned.value || !compact.value));
const movedSecondary = computed(() => offersSecondary.value && !pinned.value && compact.value);
const reportOnRow = computed(() => reportable.value && !compact.value);
const reportMoved = computed(() => reportable.value && compact.value);
const hasMore = computed(() => Boolean(props.step?.supporting || props.step?.next || waits.value || props.actionError ||
  props.step?.details || movedSecondary.value || reportMoved.value));
// Closed again whenever the step changes: nothing of an earlier step's opening is kept.
watch(() => [props.step?.state, props.step?.headline, props.request?.messageId], () => {
  open.value = false;
});
const {
  activatorProps: headlineProps, focusable: headlineFocusable, open: headlineOpen, request: requestHeadline, on: headlineEvents
} = useTruncatedTooltip(() => props.step?.headline);
watch(() => [props.request?.messageId, props.request?.status], ([id, status], [previousId, previousStatus]) => {
  if (!props.active || !id || id !== previousId || status !== "complete" || previousStatus === "complete" || !props.request.stopped) return;
  // Who stopped it, as its chat's stop entry says, never "you": a teammate may be the one reading.
  feedback.report({ source: "vibe64.chat.review", message: turnStopSentence(props.request.stoppedBy) || "Stopped.", intent: "action-feedback",
    severity: "info", channel: "snackbar", dedupeKey: `vibe64.chat.review:${id}` });
});
</script>

<style scoped>
.vibe64-next-step {
  background: rgb(var(--v-theme-surface-container-high));
  border-radius: 12px;
  color: rgb(var(--v-theme-on-surface));
  max-width: 100%;
  min-width: 0;
  padding: 4px 8px 4px 12px;
}

.vibe64-next-step__row {
  align-items: center;
  display: flex;
  gap: 8px;
  min-width: 0;
}

.vibe64-next-step__icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
}

.vibe64-next-step__text {
  flex: 1 1 auto;
  min-width: 0;
}

.vibe64-next-step p {
  margin: 0;
}

.vibe64-next-step__more,
.vibe64-next-step__actions {
  flex: 0 0 auto;
}

.vibe64-next-step__actions {
  align-items: center;
  display: flex;
  gap: 4px;
}

.vibe64-next-step__checks {
  align-items: center;
  display: inline-flex;
}

.vibe64-next-step__more-text {
  overflow-wrap: anywhere;
  padding: 2px 0 4px 28px;
}

.vibe64-next-step__moved {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
}

.vibe64-next-step__muted {
  color: rgb(var(--v-theme-on-surface-variant));
}

.vibe64-next-step__error {
  color: rgb(var(--v-theme-error));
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
