<template>
  <section
    v-if="step"
    ref="card"
    class="vibe64-next-step mb-2"
    role="status"
    data-testid="vibe64-next-step"
    :data-state="step.state"
  >
    <!-- A stopped plan is one message, all of it in view: what stopped it, the failing part's first error lines, where
         the full log is, and its actions (Fix it and Retry, or Retry alone). Nothing else is offered. -->
    <template v-if="step.stopped">
      <div class="vibe64-next-step__row">
        <v-icon class="vibe64-next-step__icon vibe64-next-step__icon--stopped" :icon="step.icon" size="20" aria-hidden="true" />
        <p class="text-title-small vibe64-next-step__headline vibe64-next-step__headline--whole">{{ step.headline }}</p>
      </div>
      <div class="vibe64-next-step__stopped" data-testid="vibe64-plan-stopped">
        <p v-if="step.stopped.message" class="text-body-small">{{ step.stopped.message }}</p>
        <pre v-if="firstLines" class="vibe64-next-step__lines" aria-label="First error lines">{{ firstLines }}</pre>
        <template v-if="step.stopped.log">
          <p class="text-body-small vibe64-next-step__muted">Full log:</p>
          <Vibe64CopyCommand :command="step.stopped.log" label="Copy the log command" />
        </template>
        <p v-if="waits" :id="waitsId" class="text-body-small vibe64-next-step__muted">{{ waits }}</p>
        <p v-if="actionError" class="text-body-small vibe64-next-step__error" role="alert">{{ actionError }}</p>
        <div class="vibe64-next-step__stopped-actions">
          <v-btn
            v-if="step.secondary"
            v-pending="retrying"
            size="small"
            variant="text"
            :disabled="step.secondary.enabled === false && !retrying"
            @click="press('secondary')"
          >
            {{ retrying ? step.secondary.progress || "Retrying…" : step.secondary.label }}
          </v-btn>
          <v-btn
            v-if="step.primary"
            v-pending="pending"
            color="primary"
            size="small"
            variant="flat"
            :disabled="!step.primary.enabled && !pending"
            :aria-describedby="waits ? waitsId : undefined"
            @click="press('primary')"
          >
            {{ pending ? step.primary.progress : step.primary.label }}
          </v-btn>
        </div>
      </div>
    </template>
    <!-- Closed, the card is one row: icon, headline cut with an ellipsis, More, and its actions. Nothing on it wraps. -->
    <div v-else class="vibe64-next-step__row">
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
      <div v-if="rowSecondary || step.primary || reportOnRow" class="vibe64-next-step__actions">
        <v-btn v-if="reportOnRow" size="small" variant="text" data-vibe64-report-problem @click="problemReport.open({ includeChat: true })">
          Report a problem
        </v-btn>
        <!-- Stop, pressed, says Stopping… and keeps its focus (v-pending) until the stop settles. -->
        <v-btn
          v-if="rowSecondary"
          v-pending="stoppingNow"
          size="small"
          variant="text"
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
    </div>
    <!-- Opened: the rest of what the card says, and the actions the row has no room for on a phone or a narrow column. -->
    <v-expand-transition v-if="!step.stopped">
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
import Vibe64CopyCommand from "@/components/common/Vibe64CopyCommand.vue";

// The one next step above Main chat's message box (assistantNextStep): what waits or runs, and the one action that
// continues it, with the action that stops it starting by itself beside it. A tonal card that is one row however it
// waits or runs: its icon, a title-small headline cut with an ellipsis (its tooltip shows the whole of it), More, and
// its actions, the next step the one filled button. More opens the rest: its supporting line, what comes next, why an
// action waits, its Details and, on a phone or in a chat column too narrow for them, the secondary actions the row has
// no room for (Stop and No stay on it). It closes again whenever the step changes; an action's error stays in view as
// one cut line. A stopped plan is the one card that is not a row (the owner's simple plan machine, 7 Dec 2026: "A
// failure in the tests should stop things, with the correct message, and then the retry is up to the user"): its
// headline, what stopped it, the failing part's first error lines in monospace, the command that follows the full log,
// and Retry beside the filled Fix it, all in view, with nothing behind More.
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
  // The action being sent (the chat's routingActionSending): a stopped plan's Retry says Retrying… meanwhile.
  pendingAction: { type: String, default: "" }
});
// primary: the filled action's kind; secondary: stop, view-plan, or a stopped plan's retry.
const emit = defineEmits(["primary", "secondary"]);
const feedback = useShellWebErrorRuntime();
const problemReport = useProblemReport();
const waitsId = `vibe64-next-step-waits-${useId()}`;
const pending = computed(() => Boolean(props.step?.primary?.progress));
// A stopped plan shows only the first few lines of its failing part's output: the full log is where it says.
const FIRST_LINES = 6;
const firstLines = computed(() => (props.step?.stopped?.firstLines || []).slice(0, FIRST_LINES).join("\n"));
const retrying = computed(() => props.step?.secondary?.kind === "retry" && props.pendingAction === "retry");
/**
 * A stopped plan's Fix it or Retry, by where the step puts it: its primary action or its secondary one.
 * @param {"primary" | "secondary"} place
 */
function press(place) {
  emit(place, props.step[place].kind);
}
// While its Stop goes, nothing else is offered.
const stoppingNow = computed(() => props.stopping && props.step?.secondary?.kind === "stop");
// A held action's reason: "Continue is available when this answer ends."
const waits = computed(() => props.step?.primary?.waits ? `${props.step.primary.label} is ${props.step.primary.waits}.` : "");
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
// No secondary action is offered while the primary is submitted. Stop stays one tap away on the row; any other
// (View plan), and Report a problem, move behind More when the row has no room for them.
const pinned = computed(() => props.step?.secondary?.kind === "stop");
const offersSecondary = computed(() => Boolean(props.step?.secondary) && !pending.value);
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

.vibe64-next-step__icon--stopped {
  color: rgb(var(--v-theme-error));
}

/* The stopped plan's headline is short ("Plan stopped: unit tests failed") and wraps rather than being cut. */
.vibe64-next-step__headline--whole {
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 6px 0;
}

.vibe64-next-step__stopped {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 0 0 4px 28px;
}

/* The first error lines keep the browser's monospace and wrap, so a phone never scrolls sideways. */
.vibe64-next-step__lines {
  background: rgb(var(--v-theme-surface-container-highest));
  border-radius: 8px;
  font-size: 0.75rem;
  line-height: 1.5;
  margin: 0;
  max-width: 100%;
  padding: 8px 12px;
  white-space: pre-wrap;
}

.vibe64-next-step__stopped-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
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
