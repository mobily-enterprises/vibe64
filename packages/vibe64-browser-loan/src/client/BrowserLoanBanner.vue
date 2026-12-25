<script setup>
import { computed, ref, watch } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { clockTime } from "./clockTime.js";

// A browser lent to this session (useBrowserLoan.js): while it is, everyone who opens the session sees it here, until
// when (or until its lender stops it) and whose, whether the extension is connected and the AI's newest command; only
// someone the server lets lend (canLend) can stop it, and, while it waits for the extension in the browser that lent
// it, open the code to paste again (Pair by pasting). Its lines keep their place as the loan's state changes, so
// nothing below it moves. A screen reader hears only whether the extension is connected and when the loan ends, never
// each command.
const props = defineProps({
  browserLoan: {
    type: /** @type {import("vue").PropType<import("./useBrowserLoan.js").BrowserLoan>} */ (Object),
    required: true
  }
});

const feedback = useShellWebErrorRuntime();
const loan = computed(() => props.browserLoan.loan.value);
// A loan without an end lasts until it is stopped: "you" only for someone who can stop it here.
const until = computed(() => {
  if (props.browserLoan.endsAt.value) return `until ${props.browserLoan.endsAt.value}`;
  return props.browserLoan.canLend.value ? "until you stop it" : `until ${loan.value?.lentByName} stops it`;
});
// A first read that failed says so: the banner is how everyone in the session learns the browser is lent.
const unchecked = computed(() => !props.browserLoan.status.value && props.browserLoan.loadError.value);
// The reason as the end of a sentence of its own, whatever punctuation it came with ("Failed to fetch", "It failed.").
const uncheckedReason = computed(() => String(unchecked.value || "").replace(/[\s.!?]+$/u, ""));
const stopping = computed(() => props.browserLoan.busy.value === "stop");
// Only this browser's page has the code Lend answered, and only until the extension connects.
const canPaste = computed(() => Boolean(loan.value && !loan.value.connected && props.browserLoan.pairing.value?.code));
const retrying = computed(() => props.browserLoan.loading.value);
// Whether this banner has shown a loan, so its end is announced and a session never lent says nothing.
const shown = ref(false);
// A loan that ended leaves a line saying so and why, until it is dismissed or the browser is lent here again.
const dismissed = ref(false);
watch(loan, (current) => {
  if (!current) return;
  shown.value = true;
  dismissed.value = false;
}, { immediate: true });
// Why a loan ended (the server's lastEnd, which only someone who may lend is told), as the end of "The browser loan ended: ".
const END_REASONS = Object.freeze({
  stopped: "it was stopped.",
  expired: "it ran out of time.",
  disconnected: "the browser disconnected.",
  "editor-restart": "the editor restarted.",
  "session-archived": "the session was archived."
});
const ended = computed(() => {
  if (loan.value || !shown.value || dismissed.value || !props.browserLoan.status.value) return "";
  const why = END_REASONS[props.browserLoan.status.value.lastEnd?.reason];
  return why ? `The browser loan ended: ${why}` : "The browser loan has ended.";
});
const announced = computed(() => {
  if (loan.value) return `Lent browser: ${loan.value.connected ? "Connected" : "Waiting for the extension"}.`;
  return shown.value ? "The browser loan has ended." : "";
});
// A Stop that failed is said in the shell's snackbar, so no line grows the banner and moves the session below it.
async function stopLoan() {
  await props.browserLoan.stop();
  const message = props.browserLoan.actionError.value;
  if (message) {
    feedback.report({ source: "vibe64.browser-loan.stop", intent: "action-feedback", severity: "error", channel: "snackbar", message });
  }
}

const newest = computed(() => {
  const command = loan.value?.lastCommand;
  if (!command) return "No command yet.";
  const what = command.op === "cdp" && command.method ? `cdp ${command.method}` : command.op;
  return `Newest command: ${what} at ${clockTime(command.at)}.`;
});
</script>

<template>
  <div class="d-sr-only" role="status" data-vibe64-browser-live>{{ announced }}</div>
  <v-alert
    v-if="loan"
    aria-label="Lent browser"
    class="vibe64-browser-banner"
    border="start"
    density="compact"
    icon="$webAsset"
    role="region"
    type="info"
    variant="tonal"
    data-vibe64-browser-banner
  >
    <div class="vibe64-browser-banner__row">
      <div class="vibe64-browser-banner__words">
        <div class="text-title-small">Using {{ loan.lentByName }}'s browser {{ until }}</div>
        <div class="text-body-medium">
          <v-chip
            class="mr-2 text-label-large"
            :color="loan.connected ? 'success' : 'warning'"
            size="small"
            variant="tonal"
            data-vibe64-browser-connection
          >
            {{ loan.connected ? "Connected" : "Waiting for the extension" }}
          </v-chip>
          <span aria-live="off" data-vibe64-browser-newest>{{ newest }}</span>
        </div>
      </div>
      <div v-if="browserLoan.canLend.value" class="vibe64-browser-banner__actions">
        <v-btn
          v-if="canPaste"
          size="small"
          variant="text"
          data-vibe64-browser-banner-paste
          @click="browserLoan.pasteCode()"
        >
          Pair by pasting
        </v-btn>
        <v-btn
          v-pending="stopping"
          color="error"
          size="small"
          variant="tonal"
          data-vibe64-browser-stop
          @click="stopLoan"
        >
          {{ stopping ? "Stopping…" : "Stop" }}
        </v-btn>
      </div>
    </div>
  </v-alert>
  <v-alert
    v-else-if="ended"
    class="vibe64-browser-banner"
    :closable="true"
    close-label="Dismiss"
    density="compact"
    type="info"
    variant="tonal"
    data-vibe64-browser-ended
    @click:close="dismissed = true"
  >
    {{ ended }}
  </v-alert>
  <v-alert
    v-else-if="unchecked"
    class="vibe64-browser-banner"
    density="compact"
    role="status"
    type="info"
    variant="tonal"
    data-vibe64-browser-unchecked
  >
    <div class="vibe64-browser-banner__row">
      <div class="vibe64-browser-banner__words text-body-medium">
        Vibe64 couldn't check whether a browser is lent to this session: {{ uncheckedReason }}. It tries again every 30 seconds.
      </div>
      <div class="vibe64-browser-banner__actions">
        <v-btn v-pending="retrying" size="small" variant="text" data-vibe64-browser-retry @click="browserLoan.load()">
          {{ retrying ? "Trying again…" : "Try again" }}
        </v-btn>
      </div>
    </div>
  </v-alert>
</template>

<style scoped>
/* As root's banner: a v-alert grows in the session screen's flex column (flex: 1 1) unless told not to. */
.vibe64-browser-banner {
  flex: 0 0 auto;
}

.vibe64-browser-banner__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}

.vibe64-browser-banner__words {
  flex: 1 1 240px;
  min-width: 0;
}

.vibe64-browser-banner__actions {
  display: flex;
  gap: 8px;
}
</style>
