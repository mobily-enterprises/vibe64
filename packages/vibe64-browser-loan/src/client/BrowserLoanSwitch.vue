<script setup>
import { computed, ref, watch } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";

import { UNTIL_STOPPED } from "../shared/browserExtension.js";

// The switch that lends the person's own browser to this session's AI (useBrowserLoan.js): it says what the AI can do
// there, lends it for one of the lengths the server offers (until the person stops it, where the host allows that),
// then hands the one-time code to the Vibe64 extension, which asks the person in the browser, or shows it to paste
// into the extension when the extension does not answer or refuses. While the extension asks, the code to paste and
// Stop are offered too; the banner's Pair by pasting opens the dialog again on the code. Someone the server does not
// let lend (canLend) never sees it.
const props = defineProps({
  browserLoan: {
    type: /** @type {import("vue").PropType<import("./useBrowserLoan.js").BrowserLoan>} */ (Object),
    required: true
  }
});


const open = computed({
  get: () => props.browserLoan.dialogOpen.value,
  set: (value) => props.browserLoan.setDialogOpen(value)
});
const minutes = ref(30);
const status = computed(() => props.browserLoan.status.value);
const canLend = computed(() => props.browserLoan.canLend.value);
const visible = computed(() => canLend.value && Boolean(status.value) && !props.browserLoan.loan.value);
const choices = computed(() => (Array.isArray(status.value?.durations) ? status.value.durations : []));
const stacked = computed(() => choices.value.length > 3);
const choiceLabel = (choice) => (choice === UNTIL_STOPPED ? "Until I stop it" : `${choice} min`);
const untilStopped = computed(() => minutes.value === UNTIL_STOPPED);
const lendLabel = computed(() => {
  if (untilStopped.value) return "Lend until I stop it";
  return choices.value.includes(minutes.value) ? `Lend for ${minutes.value} minutes` : "Lend";
});
// A loan until it is stopped has no time to be up.
const endsWhen = computed(() => `The loan ends when ${untilStopped.value ? "" : "its time is up, when "}you press Stop, ` +
  "when you close the tab group or the browser, or when the editor restarts.");
const elsewhere = computed(() => status.value?.elsewhere || null);
const lending = computed(() => props.browserLoan.busy.value === "lend");
const stopping = computed(() => props.browserLoan.busy.value === "stop");
const confirmation = computed(() => props.browserLoan.confirmation.value);
const pairing = computed(() => props.browserLoan.pairing.value);
// The extension is asking the person, in the browser being lent, to allow the pairing.
const asking = computed(() => Boolean(pairing.value && !pairing.value.pairing && pairing.value.pending));
// The extension did not take the code: the person pastes it into the extension's popup.
const pasteCode = computed(() => Boolean(pairing.value && !pairing.value.pairing && !pairing.value.paired && !pairing.value.pending));

// Paired, or the loan's extension connected: the banner says the rest, and the dialog closes.
watch(() => pairing.value?.paired === true || props.browserLoan.loan.value?.connected === true, (paired) => {
  if (paired) open.value = false;
});

function openDialog() {
  props.browserLoan.clearError();
  minutes.value = choices.value.includes(30) ? 30 : choices.value[0];
  open.value = true;
}

async function stopLoan() {
  await props.browserLoan.stop();
  if (!props.browserLoan.actionError.value) open.value = false;
}
</script>

<template>
  <template v-if="canLend">
    <v-btn
      v-if="visible"
      aria-label="Lend my browser"
      icon="$webAsset"
      size="small"
      variant="text"
      data-vibe64-browser-switch
      @click="openDialog"
    />
    <!-- Persistent while it shows the code: a click beside it must not lose what the person is copying. -->
    <v-dialog v-model="open" max-width="520" :persistent="pasteCode" scrollable>
      <v-card rounded="xl" data-vibe64-browser-dialog>
        <v-card-item>
          <template #prepend>
            <v-avatar color="primary" variant="tonal"><v-icon icon="$webAsset" /></v-avatar>
          </template>
          <v-card-title class="text-wrap">Lend my browser</v-card-title>
          <v-card-subtitle class="text-wrap">To this session's AI, for a while.</v-card-subtitle>
        </v-card-item>
        <v-card-text>
          <template v-if="!pairing">
            <p class="text-body-medium mb-3">
              The AI can open and use tabs in a Vibe64 tab group in your browser, signed in as you. It asks you before
              each new site, unless you turned that off.
            </p>
            <v-alert
              v-if="confirmation"
              class="mb-3"
              border="start"
              density="compact"
              type="info"
              variant="tonal"
              data-vibe64-browser-confirm
            >
              <p>{{ confirmation.message }}</p>
              <v-btn v-if="confirmation.url" class="mt-2" color="primary" :href="confirmation.url" variant="flat">
                Confirm it's you
              </v-btn>
            </v-alert>
            <v-alert v-if="elsewhere" class="mb-3" density="compact" type="info" variant="tonal">
              Your browser is lent to another session ({{ elsewhere.projectSlug }}). Stop it there first.
            </v-alert>
            <p id="vibe64-browser-minutes-label" class="text-body-medium mb-1">For how long</p>
            <!-- Four lengths don't fit a dialog's row as equal segments ("Until I stop it" was cut short): they stack,
                 the dialog's width, with a card's corners rather than a pill's and rows of the default height. -->
            <v-btn-toggle
              v-model="minutes"
              aria-labelledby="vibe64-browser-minutes-label"
              :class="{ 'w-100': stacked }"
              color="primary"
              :density="stacked ? 'default' : 'comfortable'"
              :direction="stacked ? 'vertical' : 'horizontal'"
              divided
              mandatory
              role="radiogroup"
              :rounded="stacked ? 'lg' : undefined"
              variant="outlined"
            >
              <v-btn v-for="choice in choices" :key="choice" :aria-checked="String(minutes === choice)" role="radio" :value="choice">
                {{ choiceLabel(choice) }}
              </v-btn>
            </v-btn-toggle>
            <p class="text-body-medium mt-3 mb-0">
              {{ endsWhen }} You need the Vibe64 extension, from the Your browser settings.
            </p>
          </template>
          <p v-else-if="pairing.pairing" class="text-body-medium" role="status">Handing the loan to your Vibe64 extension…</p>
          <div v-else-if="asking" data-vibe64-browser-asking>
            <p class="text-body-medium" role="status">
              Check your browser: the Vibe64 extension asks you to allow this pairing there. This closes once it is
              connected.
            </p>
            <p class="text-body-medium mt-3 mb-1">Lending another browser, or no question there?</p>
            <v-btn class="ml-n3" variant="text" data-vibe64-browser-paste-code @click="browserLoan.pasteCode()">
              Pair by pasting
            </v-btn>
          </div>
          <div v-else-if="pasteCode" data-vibe64-browser-paste>
            <v-alert class="mb-3" density="compact" type="info" variant="tonal">
              <template v-if="!pairing.chosen">{{ pairing.error || "The Vibe64 extension didn't answer this page." }}</template>
              Open the extension's popup in the browser you are lending, and paste these two there.
            </v-alert>
            <v-text-field label="Editor address" :model-value="pairing.socketUrl" readonly variant="outlined" />
            <v-text-field label="Pairing code" :model-value="pairing.code" readonly variant="outlined" />
            <p class="text-body-medium mb-0">The code works once, until the loan ends.</p>
          </div>
          <v-alert v-if="browserLoan.actionError.value" class="mt-3" density="compact" type="error" variant="tonal" role="alert">
            {{ browserLoan.actionError.value }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <template v-if="!pairing">
            <v-btn variant="text" @click="open = false">Cancel</v-btn>
            <v-btn
              v-pending="lending"
              color="primary"
              :disabled="Boolean(elsewhere) || !choices.length"
              variant="flat"
              data-vibe64-browser-lend
              @click="browserLoan.lend(minutes)"
            >
              {{ lending ? "Lending…" : lendLabel }}
            </v-btn>
          </template>
          <template v-else>
            <v-btn
              v-if="asking || pasteCode"
              v-pending="stopping"
              color="error"
              variant="text"
              data-vibe64-browser-dialog-stop
              @click="stopLoan"
            >
              {{ stopping ? "Stopping…" : "Stop" }}
            </v-btn>
            <v-btn variant="text" @click="open = false">Done</v-btn>
          </template>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </template>
</template>
