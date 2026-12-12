<template>
  <section
    v-if="step"
    ref="card"
    class="vibe64-next-step mb-2"
    :class="{ 'vibe64-next-step--one-row': step.stopped, 'vibe64-next-step--failed': step.stopped && step.icon === '$stopCircle' }"
    role="status"
    data-testid="vibe64-next-step"
    :data-state="step.state"
  >
    <!-- A stopped plan, whatever stopped it, is one compact row: its icon, its headline (two lines at most, cut with an
         ellipsis; its tooltip and screen readers have the whole of it) and its actions (Fix it and Retry, or Retry
         alone), which wrap under the headline only where the row can't hold them; under it, why it stopped. A held
         action says why as its tooltip and accessible description, never as a line. A failed check's commands, check
         ids, file lists and error lines are the AI's to read, never the card's. -->
    <template v-if="step.stopped">
      <div class="vibe64-next-step__row vibe64-next-step__row--stopped" data-testid="vibe64-plan-stopped">
        <!-- A real failure (the stop circle: a final check that failed or couldn't run, 2 turns without progress) is on the
             error container, its icon in the error colour; a stop that only waits for the person ($pending: their Stop, a
             message, a question, a turn that ended or was interrupted) keeps the card's own look and icon colour. -->
        <v-icon
          class="vibe64-next-step__icon" :class="{ 'vibe64-next-step__icon--stopped': step.icon === '$stopCircle' }"
          :icon="step.icon" size="20" aria-hidden="true"
        />
        <v-tooltip :model-value="headlineOpen" :text="step.headline" location="top" max-width="480" @update:model-value="requestHeadline">
          <template #activator="{ props: tooltip }">
            <p
              v-bind="headlineProps(tooltip)"
              class="text-title-small vibe64-next-step__headline vibe64-next-step__headline--clamped"
              :tabindex="headlineFocusable ? 0 : undefined"
              v-on="headlineEvents"
            >
              {{ step.headline }}
            </p>
          </template>
        </v-tooltip>
        <div v-if="checksHostId || $slots['background-tasks'] || stoppedActions.length" class="vibe64-next-step__stopped-actions">
          <!-- The host's session-checks icon, teleported here (vibe64SessionChecks.js); empty, it takes no room. Among the
               actions, so where they wrap under the headline it goes with Retry. The chat's background tasks icon comes
               straight after it. -->
          <span v-if="checksHostId" :id="checksHostId" class="vibe64-next-step__checks" data-testid="vibe64-next-step-checks" />
          <slot name="background-tasks" />
          <v-tooltip v-for="entry in stoppedActions" :key="entry.place" :text="entry.reason" :disabled="!entry.reason" location="top">
            <!-- A disabled button takes no hover: the tooltip's activator is the button's own wrapper. -->
            <template #activator="{ props: tooltip }">
              <span class="vibe64-next-step__held" v-bind="entry.reason ? tooltip : {}">
                <v-btn
                  v-pending="entry.busy"
                  :color="entry.filled ? 'primary' : undefined"
                  size="small"
                  :variant="entry.filled ? 'flat' : 'text'"
                  :disabled="entry.disabled"
                  :aria-describedby="entry.reason ? entry.reasonId : undefined"
                  @click="press(entry.place)"
                >
                  {{ entry.label }}
                </v-btn>
                <span v-if="entry.reason" :id="entry.reasonId" class="d-sr-only">{{ entry.reason }}</span>
              </span>
            </template>
          </v-tooltip>
        </div>
      </div>
      <!-- Why it stopped, the stop's own message (planStopWhy), where no AI explains it: 2 turns without progress, a turn
           that ended or was interrupted, the person's Stop. Three lines at most, cut with an ellipsis, so the message box
           stays in view; its tooltip, screen readers and the plan view have the whole of it. A final check's card has
           none: its headline says it once, and the AI's reply in the chat says why (the owner, 9 Dec 2026). -->
      <v-tooltip v-if="step.supporting" :model-value="whyOpen" :text="step.supporting" location="top" max-width="480" @update:model-value="requestWhy">
        <template #activator="{ props: tooltip }">
          <p
            v-bind="whyProps(tooltip)"
            class="text-body-small text-on-surface-variant vibe64-next-step__stopped-why"
            data-testid="vibe64-plan-stopped-why"
            :tabindex="whyFocusable ? 0 : undefined"
            v-on="whyEvents"
          >
            {{ step.supporting }}
          </p>
        </template>
      </v-tooltip>
      <p v-if="actionError" class="text-body-small vibe64-next-step__error vibe64-next-step__stopped-error" role="alert">{{ actionError }}</p>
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
import { turnStopSentence } from "@local/vibe64-terminals/shared/turnStopText";

// The one next step above Main chat's message box (assistantNextStep): what waits or runs, and the one action that
// continues it, with the action that stops it starting by itself beside it. A tonal card that is one row however it
// waits or runs: its icon, a title-small headline cut with an ellipsis (its tooltip shows the whole of it), More, and
// its actions, the next step the one filled button. More opens the rest: its supporting line, what comes next, why an
// action waits, its Details and, on a phone or in a chat column too narrow for them, the secondary actions the row has
// no room for (Stop and No stay on it). It closes again whenever the step changes; an action's error stays in view as
// one cut line. A stopped plan (the owner's simple plan machine, 7 Dec 2026: "A failure in the tests should stop
// things, with the correct message, and then the retry is up to the user") is one compact row with nothing behind
// More: its headline, two lines at most, and Retry beside the filled Fix it, with why it stopped under it, three lines
// at most, where no AI explains it, so it never pushes the message box out of view (8 Dec 2026: "I just want to be able
// to *talk* about shit"). A final check's stop is said once, by its headline, and explained in the AI's reply (the
// owner, 9 Dec 2026); what the check printed stays in the plan's record, for the AI.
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
  pendingAction: { type: String, default: "" },
  // The id of the place, before the row's actions, where the host's session-checks icon goes; "" for none.
  checksHostId: { type: String, default: "" }
});
// primary: the filled action's kind; secondary: stop, view-plan, or a stopped plan's retry.
const emit = defineEmits(["primary", "secondary"]);
const feedback = useShellWebErrorRuntime();
const problemReport = useProblemReport();
const waitsId = `vibe64-next-step-waits-${useId()}`;
const pending = computed(() => Boolean(props.step?.primary?.progress));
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
/**
 * A held action's reason, "" when it isn't held: "Continue is available when this answer ends."
 * @param {{ label: string, waits?: string } | null | undefined} action
 */
function heldReason(action) {
  return action?.waits ? `${action.label} is ${action.waits}.` : "";
}
const waits = computed(() => heldReason(props.step?.primary));
// A stopped plan's actions on its row, Retry then the filled Fix it (or Retry or Resume alone): each with what its
// button says, whether it can be pressed, and why it waits (its tooltip and accessible description).
const stoppedActions = computed(() => {
  const step = props.step;
  if (!step?.stopped) return [];
  const entries = [];
  if (step.secondary) {
    entries.push({ place: "secondary", filled: false, busy: retrying.value, action: step.secondary,
      label: retrying.value ? step.secondary.progress || "Retrying…" : step.secondary.label,
      disabled: step.secondary.enabled === false && !retrying.value });
  }
  if (step.primary) {
    entries.push({ place: "primary", filled: true, busy: pending.value, action: step.primary,
      label: pending.value ? step.primary.progress : step.primary.label, disabled: !step.primary.enabled && !pending.value });
  }
  return entries.map(({ action, ...entry }) => ({ ...entry, reason: heldReason(action), reasonId: `${waitsId}-${entry.place}` }));
});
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
  activatorProps: headlineProps, focusable: headlineFocusable, open: headlineOpen, request: requestHeadline, on: headlineEvents
} = useTruncatedTooltip(() => props.step?.headline);
// A stopped plan's why, cut at its third line, has the same tooltip as its headline.
const {
  activatorProps: whyProps, focusable: whyFocusable, open: whyOpen, request: requestWhy, on: whyEvents
} = useTruncatedTooltip(() => (props.step?.stopped ? props.step.supporting : ""));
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

/* A real failure: the whole card on the error container (Material 3), its text and its why in the on-error-container
   colour. */
.vibe64-next-step--failed {
  background: rgb(var(--v-theme-error-container));
  color: rgb(var(--v-theme-on-error-container));
}

.vibe64-next-step--failed .vibe64-next-step__stopped-why {
  color: rgb(var(--v-theme-on-error-container)) !important;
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

.vibe64-next-step__icon--stopped {
  color: rgb(var(--v-theme-error));
}

/* A stopped plan's card is one row, padded as the composer it sits in is. */
.vibe64-next-step--one-row {
  padding: 4px;
}

/* Its actions sit beside the headline, and wrap under it, to the end, only where the row can't hold them. */
.vibe64-next-step__row--stopped {
  flex-wrap: wrap;
  row-gap: 0;
}

/* The headline wraps to two lines at most, cut with an ellipsis; the whole of it stays in the page. */
.vibe64-next-step__headline--clamped {
  -webkit-box-orient: vertical;
  display: -webkit-box;
  flex: 1 1 12rem;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  min-width: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.vibe64-next-step__stopped-actions {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  margin-inline-start: auto;
}

.vibe64-next-step__held {
  display: inline-flex;
}

.vibe64-next-step__stopped-error {
  overflow-wrap: anywhere;
  padding: 0 4px 4px 28px;
}

/* Why it stopped, under the headline, from the headline's start: three lines at most, cut with an ellipsis; the whole
   of it stays in the page. */
.vibe64-next-step__stopped-why {
  -webkit-box-orient: vertical;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  overflow: hidden;
  overflow-wrap: anywhere;
  padding: 0 4px 4px 28px;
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

  .vibe64-next-step__headline,
  .vibe64-next-step__stopped-why {
    -webkit-touch-callout: none;
    user-select: none;
  }
}
</style>
