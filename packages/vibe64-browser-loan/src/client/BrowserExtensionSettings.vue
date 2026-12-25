<script setup>
import { computed } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { clockTime } from "./clockTime.js";
import { useBrowserExtension } from "./useBrowserLoan.js";

// Your browser, for the person the server lets lend (the site lists' read says so, canLend): where the Vibe64
// extension comes from, the sites the AI may and may not use in the lent browser, whether it asks before each new
// site, and where the browser is lent now. A session's top bar lends it.
const extension = useBrowserExtension();
const {
  allowText, askBeforeNewSites, blockText, canLend, listErrors, listsUnreadable, loadError, loading, loan, loanError, saveError, saved,
  saving, stopping
} = extension;

const STEPS = Object.freeze([
  "Unzip the download into a folder you keep.",
  "Open chrome://extensions in Chrome.",
  "Turn on Developer mode, at the top right.",
  "Press Load unpacked and pick the folder."
]);

const loanWords = computed(() => {
  const current = loan.value;
  if (!current && loanError.value) return "Could not check where your browser is lent.";
  if (!current?.active) return "Your browser is not lent to any session.";
  const until = current.endsAt ? `until ${clockTime(current.endsAt)}` : "until you stop it";
  return `Lent to a session of ${current.projectSlug} ${until}.`;
});
</script>

<template>
  <section class="browser-extension" aria-label="Your browser">
    <!-- The site lists' read says who may lend, and the form shows only once it answers: a failed read must never save
         empty lists over the person's. -->
    <v-skeleton-loader
      v-if="loading"
      aria-label="Reading your browser settings"
      type="list-item-avatar-two-line, paragraph, button"
      data-vibe64-browser-lists-loading
    />
    <v-alert v-else-if="loadError" border="start" type="error" variant="tonal" role="alert">
      <p class="mb-2">{{ loadError }}</p>
      <v-btn size="small" variant="text" @click="extension.load()">Try again</v-btn>
      <v-btn v-if="listsUnreadable" size="small" variant="text" @click="extension.startAgain()">Start with empty lists</v-btn>
    </v-alert>
    <v-alert v-else-if="!canLend" border="start" type="info" variant="tonal" data-vibe64-browser-not-lender>
      This account can't lend its browser to a session here.
    </v-alert>
    <template v-else>
      <v-card class="mb-4" rounded="xl" variant="flat">
        <v-card-item>
          <template #prepend>
            <v-avatar color="primary" variant="tonal"><v-icon icon="$webAsset" /></v-avatar>
          </template>
          <v-card-title class="text-wrap">Your browser</v-card-title>
          <v-card-subtitle class="text-wrap">Lend it to one session's AI, from that session's top bar.</v-card-subtitle>
        </v-card-item>
        <v-card-text>
          <p class="text-body-medium mb-3">
            The AI can open and use tabs in a Vibe64 tab group in your browser, signed in as you. It needs the Vibe64
            extension in Chrome.
          </p>
          <v-btn
            v-if="extension.storeUrl"
            color="primary"
            :href="extension.storeUrl"
            prepend-icon="$openInNew"
            rel="noopener"
            target="_blank"
            variant="flat"
            data-vibe64-browser-store
          >
            Add to Chrome
          </v-btn>
          <template v-else>
            <v-btn
              color="primary"
              :href="extension.downloadUrl"
              prepend-icon="$download"
              variant="flat"
              data-vibe64-browser-download
            >
              Download the extension
            </v-btn>
            <ol class="browser-extension__steps text-body-medium mt-3" data-vibe64-browser-steps>
              <li v-for="step in STEPS" :key="step">{{ step }}</li>
            </ol>
          </template>
        </v-card-text>
      </v-card>

      <v-card class="mb-4" rounded="xl" variant="flat" data-vibe64-browser-loan-state>
        <v-card-item>
          <v-card-title class="text-wrap">Now</v-card-title>
        </v-card-item>
        <v-card-text>
          <p class="text-body-medium mb-2">{{ loanWords }}</p>
          <v-chip
            v-if="loan?.active"
            class="mr-2"
            :color="loan.connected ? 'success' : 'warning'"
            size="small"
            variant="tonal"
          >
            {{ loan.connected ? "Connected" : "Waiting for the extension" }}
          </v-chip>
          <v-btn
            v-if="loan?.active"
            v-pending="stopping"
            color="error"
            size="small"
            variant="tonal"
            @click="extension.stopLoan()"
          >
            {{ stopping ? "Stopping…" : "Stop" }}
          </v-btn>
          <v-alert v-if="loanError" class="mt-3" density="compact" type="error" variant="tonal" role="alert">
            <p class="mb-2">{{ loanError }}</p>
            <v-btn size="small" variant="text" @click="extension.readLoan()">Try again</v-btn>
          </v-alert>
        </v-card-text>
      </v-card>

      <v-card rounded="xl" variant="flat">
        <v-card-item>
          <v-card-title class="text-wrap">Sites</v-card-title>
          <v-card-subtitle class="text-wrap">
            One per line, such as example.com or *.example.com. The blocked list always wins.
          </v-card-subtitle>
        </v-card-item>
        <v-card-text>
          <v-switch
            v-model="askBeforeNewSites"
            class="mb-2"
            color="primary"
            hide-details
            inset
            label="Ask me before the AI opens a new site"
            data-vibe64-browser-ask
          />
          <p class="text-body-medium mb-4">
            When it's off, the AI opens any site your lists allow without asking. It still asks before payments,
            passwords, downloads and authorization pages.
          </p>
          <v-textarea
            v-model="allowText"
            auto-grow
            :error-messages="listErrors.allow ? [listErrors.allow] : []"
            :hint="askBeforeNewSites ? 'Empty: any site, each asked for first.' : 'Empty: any site.'"
            label="Only these sites"
            persistent-hint
            rows="3"
            variant="outlined"
            data-vibe64-browser-allow
          />
          <v-textarea
            v-model="blockText"
            auto-grow
            class="mt-2"
            :error-messages="listErrors.block ? [listErrors.block] : []"
            label="Never these sites"
            rows="3"
            variant="outlined"
            data-vibe64-browser-block
          />
          <v-alert v-if="saveError" class="mb-3" density="compact" type="error" variant="tonal" role="alert">{{ saveError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <span v-if="saved" class="text-body-medium ml-2" role="status">Saved.</span>
          <v-spacer />
          <v-btn
            v-pending="saving"
            color="primary"
            variant="flat"
            data-vibe64-browser-save
            @click="extension.save()"
          >
            {{ saving ? "Saving…" : "Save" }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </template>
  </section>
</template>

<style scoped>
.browser-extension__steps {
  padding-left: 20px;
}
</style>
