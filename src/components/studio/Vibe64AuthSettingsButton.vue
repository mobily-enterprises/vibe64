<template>
  <div ref="root" class="vibe64-auth-settings">
    <AiOnboardingSetUpPill />
    <v-menu location="bottom end">
      <template #activator="{ props: menuProps }">
        <v-btn
          v-bind="menuProps"
          :class="[
            'vibe64-auth-settings__button',
            credentialsNeedAttention ? 'vibe64-auth-settings__button--needs-attention' : ''
          ]"
          density="comfortable"
          icon="$manageAccounts"
          size="large"
          title="Account"
          type="button"
          variant="tonal"
          :aria-label="accountButtonLabel"
          data-vibe64-guide="account-menu"
        />
      </template>
      <v-list class="vibe64-auth-settings__menu" density="comfortable">
        <v-list-item
          prepend-icon="$manageAccounts"
          title="Account settings"
          data-vibe64-guide="account-settings"
          @click="openDialog()"
        />
        <v-list-item
          v-if="aiOnboardingAvailable"
          prepend-icon="$autoFix"
          subtitle="Choose or switch your AI"
          title="Redo onboarding"
          data-vibe64-guide="ai-setup"
          @click="redoOnboarding"
        />
        <v-list-item
          prepend-icon="$route"
          subtitle="A short lesson on the screens around you"
          title="Take the tour"
          data-test="take-the-tour"
          @click="learning.openOrientation()"
        />
        <v-list-item
          v-if="problemReport.available"
          prepend-icon="$bugReport"
          subtitle="Tell us what went wrong here"
          title="Report a problem"
          data-vibe64-guide="report-a-problem"
          @click="problemReport.open()"
        />
      </v-list>
    </v-menu>

    <v-dialog
      v-model="dialogOpen"
      :fullscreen="smAndDown"
      :persistent="aiConnectionsBusy"
      max-width="1120"
      scrollable
    >
      <v-card
        :class="['vibe64-auth-settings__dialog', { 'vibe64-auth-settings__dialog--fullscreen': smAndDown }]"
        :rounded="smAndDown ? 0 : 'lg'"
      >
        <v-card-title class="vibe64-auth-settings__dialog-title">
          <div>
            <h2>Account settings</h2>
            <p>Choose how Vibe64 identifies you and connect its coding tools.</p>
          </div>
          <v-btn
            density="comfortable"
            icon="$close"
            title="Close account settings"
            :disabled="aiConnectionsBusy"
            type="button"
            variant="text"
            aria-label="Close account settings"
            @click="dialogOpen = false"
          />
        </v-card-title>
        <v-tabs
          v-model="selectedProviderId"
          class="vibe64-auth-settings__provider-tabs"
          color="primary"
          density="comfortable"
          :grow="xs"
          :show-arrows="!xs"
          :stacked="xs"
        >
          <v-tab
            v-for="provider in providerOptions"
            :key="provider.id"
            class="vibe64-auth-settings__provider-tab"
            :prepend-icon="provider.icon"
            :value="provider.id"
            :disabled="aiConnectionsBusy"
          >
            {{ provider.label }}
            <span
              v-if="providerNeedsAttention(provider.id)"
              class="vibe64-auth-settings__provider-attention"
              role="img"
              aria-label="Needs attention"
            />
          </v-tab>
        </v-tabs>
        <v-divider />
        <v-card-text class="vibe64-auth-settings__dialog-body">
          <section
            v-if="selectedProviderId === 'profile'"
            class="vibe64-personal-profile"
            aria-labelledby="vibe64-personal-profile-title"
          >
            <div class="vibe64-personal-profile__heading">
              <h3 id="vibe64-personal-profile-title">Your profile</h3>
              <p>You — all projects</p>
            </div>
            <v-text-field
              ref="preferredNameField"
              v-model="preferredNameDraft"
              data-vibe64-personal-profile
              density="comfortable"
              :error-messages="preferredNameValidation.error"
              hide-details="auto"
              label="What should Vibe64 call you?"
              variant="outlined"
              @keydown.enter.prevent="savePreferredName"
            />
            <p class="vibe64-personal-profile__supporting-text">
              This name is used in Vibe64 welcomes and collaboration cues across this installation. Leave it blank to use your computer account name.
            </p>
            <div class="vibe64-personal-profile__actions">
              <v-btn
                class="vibe64-personal-profile__save"
                color="primary"
                :disabled="preferredNameSaving || !preferredNameChanged || !preferredNameValidation.valid"
                type="button"
                variant="flat"
                @click="savePreferredName"
              >
                {{ preferredNameSaving ? "Saving…" : "Save name" }}
              </v-btn>
            </div>
            <div class="vibe64-personal-profile__heading vibe64-personal-profile__appearance">
              <h3 id="vibe64-appearance-title">Appearance</h3>
              <p>This browser</p>
            </div>
            <v-btn-toggle
              :model-value="appearance"
              aria-labelledby="vibe64-appearance-title"
              class="vibe64-personal-profile__appearance-choice"
              color="primary"
              data-vibe64-appearance
              density="comfortable"
              divided
              mandatory
              rounded="xl"
              variant="outlined"
              @update:model-value="chooseAppearance"
            >
              <v-btn
                v-for="choice in appearanceChoices"
                :key="choice.value"
                :prepend-icon="choice.icon"
                :value="choice.value"
              >
                {{ choice.label }}
              </v-btn>
            </v-btn-toggle>
            <p class="vibe64-personal-profile__supporting-text">
              System follows your device's light or dark setting.
            </p>
          </section>
          <AiSetup
            v-if="selectedProviderId === 'ai'"
            ref="aiSetup"
            inline
            can-configure
            :focus="aiFocus"
            @busy="aiConnectionsBusy = $event"
          />
          <ProviderAccountsSetup
            v-if="selectedProviderId === 'github'"
            :accounts="accounts"
            :account-rows="selectedAccountRows"
            :status-loaded="statusLoaded"
            :title="selectedProviderTitle"
            :lede="selectedProviderLede"
            needed-label="Connection needed"
            ready-label="Connection ready"
            :show-continue="false"
          />
          <BrowserExtensionSettings v-if="selectedProviderId === 'browser'" />
        </v-card-text>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useDisplay, useTheme } from "vuetify";
import { readAppearance, writeAppearance } from "@/lib/appearance.js";
import { useVibe64Learning } from "@/composables/useVibe64Learning.js";
import { useProblemReport } from "@/composables/useProblemReport.js";
import {
  accountRowsForStatus,
  ProviderAccountsSetup,
  AiSetup,
  AiOnboardingSetUpPill,
  aiOnboardingAvailable,
  aiOnboardingBlocked,
  aiOnboardingNeeded,
  onVibe64AiOnboardingRequested,
  requestVibe64AiOnboarding,
  useVibe64Accounts
} from "@local/vibe64-accounts/client";
import { BrowserExtensionSettings } from "@local/vibe64-browser-loan/client";
import {
  onVibe64AccountConnectionsDialogRequested
} from "@/lib/vibe64AccountConnectionsDialog.js";
import {
  preferredNameDraftState
} from "@/lib/vibe64PersonalAiProfile.js";

const props = defineProps({
  // The account status the page already holds for its sessions too (the project page's): shown, never read again.
  // A page without one (the projects list) leaves the account settings their own read.
  accounts: { type: Object, default: null }
});
const accountProviderOptions = Object.freeze([
  {
    icon: "$smartToy",
    id: "ai",
    label: "AI Accounts"
  },
  {
    icon: "$github",
    id: "github",
    label: "GitHub"
  },
  // Lending this browser to a session's AI: the extension, the sites it may use and where it is lent.
  {
    icon: "$webAsset",
    id: "browser",
    label: "Your browser"
  }
]);
const providerOptions = computed(() => [
  ...(personalProfileAvailable.value ? [{
    icon: "$person",
    id: "profile",
    label: "You"
  }] : []),
  ...accountProviderOptions
]);
const dialogOpen = ref(false);
const root = ref(null);
// Take the tour starts the installed course's orientation lesson.
const learning = useVibe64Learning();
const problemReport = useProblemReport();
const theme = useTheme();
// Phones get the full screen, like the app's other dialogs, and equal tabs
// with the icon above the label, so all four fit without scrolling.
const { smAndDown, xs } = useDisplay();
const appearance = ref(readAppearance());
const appearanceChoices = Object.freeze([
  { icon: "$lightMode", label: "Light", value: "light" },
  { icon: "$darkMode", label: "Dark", value: "dark" },
  { icon: "$desktopWindows", label: "System", value: "system" }
]);

function chooseAppearance(value) {
  if (!value) return;
  appearance.value = value;
  theme.change(value);
  writeAppearance(value);
}
const selectedProviderId = ref("ai");
const aiSetup = ref(null);
// "team" when opened by Set up team AI: AI setup leads with the team setup.
const aiFocus = ref("");
const aiConnectionsBusy = ref(false);
const accounts = props.accounts || useVibe64Accounts();
const preferredNameField = ref(null);
const preferredNameDraft = ref("");
const preferredNameSaving = computed(() => accounts.savePersonalAiProfileCommand.isRunning === true);
const personalProfile = computed(() => accounts.status.value?.personalProfile || null);
const personalProfileAvailable = computed(() => personalProfile.value?.available === true);
const preferredNameValidation = computed(() => preferredNameDraftState(preferredNameDraft.value));
const preferredNameChanged = computed(() => (
  preferredNameValidation.value.preferredName !== String(personalProfile.value?.preferredName || "")
));
const statusLoaded = computed(() => {
  return Boolean(accounts.status.value && Array.isArray(accounts.status.value.accounts));
});
const allAccountRows = computed(() => {
  return accountRowsForStatus(accounts.status.value, ["github"], {
    includeFallbackRows: false
  });
});
const selectedAccountRows = computed(() => {
  return accountRowsForStatus(accounts.status.value, [selectedProviderId.value], {
    includeFallbackRows: true
  });
});
const selectedProvider = computed(() => {
  return providerOptions.value.find((provider) => provider.id === selectedProviderId.value) || providerOptions.value[0];
});
const selectedProviderTitle = computed(() => {
  return `${selectedProvider.value.label} Connection`;
});
const selectedProviderLede = computed(() => {
  if (selectedProvider.value.id === "github") {
    return "Configure the GitHub account and Git identity used by this local Vibe64 editor.";
  }
  return "Connect the AI accounts used by this Vibe64 editor.";
});
// The Set up AI pill carries the attention while it shows; the button stays neutral.
const credentialsNeedAttention = computed(() => {
  if (!statusLoaded.value || aiOnboardingNeeded.value) {
    return false;
  }
  return allAccountRows.value.some((account) => account.connected !== true);
});
// The button's name says when a connection needs attention, as its colour and pulse do.
const accountButtonLabel = computed(() => (
  credentialsNeedAttention.value ? "Account menu, a connection needs attention" : "Account menu"
));

function normalizeProviderId(providerId = "") {
  const normalized = String(providerId || "").trim();
  return providerOptions.value.some((provider) => provider.id === normalized) ? normalized : "";
}

async function openDialog(options = {}) {
  const profileRequested = String(options.section || "").trim() === "profile";
  const requestedAi = options.codexReconnectRequired === true ? "codex" : String(options.providerId || "").trim();
  const requestedProviderId = normalizeProviderId(requestedAi) || (requestedAi ? "ai" : "");
  aiFocus.value = "";
  if (requestedProviderId) {
    selectedProviderId.value = requestedProviderId;
  }
  dialogOpen.value = true;
  if (profileRequested) {
    await accounts.reloadLocalStatus();
  } else if (options.codexReconnectRequired === true) {
    await accounts.reloadLocalStatus();
  } else if (options.refresh !== false) {
    await accounts.refresh();
  }
  if (profileRequested && personalProfileAvailable.value) {
    selectedProviderId.value = "profile";
    await focusPreferredName();
    return;
  }
  if (requestedProviderId) {
    selectedProviderId.value = requestedProviderId;
    await nextTick();
    if (requestedProviderId === "ai" && String(options.section || "") === "team") aiFocus.value = "team";
    if (requestedProviderId === "ai" && requestedAi !== "ai") aiSetup.value?.openProvider(requestedAi, options);
    return;
  }
  selectedProviderId.value = "ai";
}

async function focusPreferredName() {
  await nextTick();
  preferredNameField.value?.focus();
}

async function savePreferredName() {
  if (
    preferredNameSaving.value ||
    !preferredNameChanged.value ||
    !preferredNameValidation.value.valid
  ) {
    return;
  }
  await accounts.savePersonalAiProfile({
    preferredName: preferredNameValidation.value.preferredName
  });
}

function providerNeedsAttention(providerId = "") {
  return allAccountRows.value.some((account) => account.id === providerId && account.connected !== true);
}

function handleAccountConnectionsDialogRequest(event) {
  void openDialog(event?.detail || {});
}

function activatorElement() {
  return root.value?.querySelector(".vibe64-auth-settings__button") || null;
}

function redoOnboarding() {
  requestVibe64AiOnboarding({ start: "choose", redo: true, returnFocus: activatorElement() });
}

// The flow replaces this dialog; focus returns to the menu, not a closed tab.
// While AI Accounts is busy, aiOnboardingBlocked stops requests reaching here.
function handleAiOnboardingRequest(event) {
  if (!dialogOpen.value) return;
  dialogOpen.value = false;
  if (event?.detail && !event.detail.returnFocus) event.detail.returnFocus = activatorElement();
}

let disposeAccountConnectionsDialogRequest = () => null;
let disposeAiOnboardingRequest = () => null;

onMounted(() => {
  disposeAccountConnectionsDialogRequest = onVibe64AccountConnectionsDialogRequested(handleAccountConnectionsDialogRequest);
  disposeAiOnboardingRequest = onVibe64AiOnboardingRequested(handleAiOnboardingRequest);
});

onBeforeUnmount(() => {
  disposeAccountConnectionsDialogRequest();
  disposeAiOnboardingRequest();
  aiOnboardingBlocked.value = false;
});

watch(() => dialogOpen.value && aiConnectionsBusy.value, (blocked) => {
  aiOnboardingBlocked.value = blocked;
});

watch(
  () => personalProfile.value?.preferredName,
  (preferredName) => {
    preferredNameDraft.value = String(preferredName || "");
  },
  { immediate: true }
);
</script>

<style scoped>
.vibe64-auth-settings {
  align-items: center;
  display: inline-flex;
  flex: 0 0 auto;
  justify-content: center;
  margin-inline-end: 0.75rem;
}

.vibe64-auth-settings__button {
  background: var(--studio-control-rest-bg, rgb(var(--v-theme-surface-variant))) !important;
  border: 1px solid var(--studio-control-border, rgba(var(--v-theme-on-surface), 0.12));
  box-shadow: none;
  color: var(--studio-control-text, rgb(var(--v-theme-on-surface))) !important;
  height: 2.75rem;
  min-height: 2.75rem;
  min-width: 2.75rem;
  overflow: visible;
  position: relative;
  width: 2.75rem;
}

/* overflow: visible lets the pulse ring out, so the state layers need the circle too. */
.vibe64-auth-settings__button :deep(.v-btn__overlay),
.vibe64-auth-settings__button :deep(.v-btn__underlay) {
  border-radius: 50%;
}

.vibe64-auth-settings__button--needs-attention {
  background: rgba(var(--v-theme-warning), 0.18) !important;
  border-color: rgb(var(--v-theme-warning));
  color: rgb(var(--v-theme-warning)) !important;
}

.vibe64-auth-settings__button--needs-attention::after {
  /* Three rings call attention, then the button rests. */
  animation: vibe64-auth-settings-pulse 6s ease-out 3;
  border: 2px solid currentColor;
  border-radius: inherit;
  content: "";
  inset: -0.2rem;
  opacity: 0;
  pointer-events: none;
  position: absolute;
  transform: scale(1) translateZ(0);
  transform-origin: center;
  will-change: opacity, transform;
}

.vibe64-auth-settings__dialog {
  display: flex;
  flex-direction: column;
  max-height: min(88vh, 54rem);
  overflow: hidden;
}

.vibe64-auth-settings__dialog--fullscreen {
  max-height: none;
}

.vibe64-auth-settings__dialog-title {
  align-items: start;
  display: flex;
  gap: 1rem;
  justify-content: flex-end;
  overflow: visible;
  padding: 1rem 1rem 0.75rem;
  white-space: normal;
}

.vibe64-auth-settings__dialog-title > div {
  flex: 1 1 auto;
  min-width: 0;
}

.vibe64-auth-settings__dialog-title h2 {
  font-size: 1.08rem;
  font-weight: 760;
  letter-spacing: 0;
  line-height: 1.2;
  margin: 0;
}

.vibe64-auth-settings__dialog-title p {
  color: rgba(var(--v-theme-on-surface), 0.66);
  font-size: 0.86rem;
  font-weight: 400;
  line-height: 1.35;
  margin: 0.18rem 0 0;
}

.vibe64-auth-settings__provider-tabs {
  flex: 0 0 auto;
  padding-inline: 0.75rem;
}

.vibe64-auth-settings__provider-tab {
  min-width: 8.5rem;
}

.vibe64-auth-settings__provider-attention {
  background: rgb(var(--v-theme-warning));
  border-radius: 999px;
  display: inline-block;
  height: 0.48rem;
  margin-inline-start: 0.45rem;
  width: 0.48rem;
}

.vibe64-auth-settings__dialog-body {
  flex: 1 1 auto;
  overflow: auto;
  padding: 1rem;
}

.vibe64-personal-profile__appearance {
  margin-top: 1.5rem;
}

.vibe64-personal-profile__appearance-choice {
  margin-top: 0.5rem;
}

.vibe64-personal-profile {
  display: grid;
  gap: 1rem;
  max-width: 38rem;
}

.vibe64-personal-profile__heading h3 {
  font-size: 1rem;
  font-weight: 720;
  line-height: 1.35;
  margin: 0;
}

.vibe64-personal-profile__heading p,
.vibe64-personal-profile__supporting-text {
  color: rgba(var(--v-theme-on-surface), 0.66);
  font-size: 0.82rem;
  line-height: 1.4;
  margin: 0.2rem 0 0;
}

.vibe64-personal-profile__actions {
  display: flex;
  justify-content: flex-end;
}

.vibe64-personal-profile__save {
  min-width: 7.5rem;
}

@media (pointer: coarse) {
  .vibe64-auth-settings__button,
  .vibe64-auth-settings__provider-tab {
    min-height: 3rem;
  }
}

@keyframes vibe64-auth-settings-pulse {
  0% {
    opacity: 0.5;
    transform: scale(1) translateZ(0);
  }

  14% {
    opacity: 0;
    transform: scale(1.34) translateZ(0);
  }

  100% {
    opacity: 0;
    transform: scale(1.34) translateZ(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .vibe64-auth-settings__button--needs-attention::after {
    animation: none;
  }
}

@media (max-width: 720px) {
  .vibe64-auth-settings__dialog {
    max-height: 100vh;
  }

  .vibe64-auth-settings__provider-tab {
    min-width: 7.25rem;
  }

  .vibe64-auth-settings__dialog-body {
    padding: 0.85rem;
  }
}

/* Vuetify's xs breakpoint: the stacked, equal tabs share the width. */
@media (max-width: 599.98px) {
  .vibe64-auth-settings__provider-tabs {
    padding-inline: 0;
  }

  .vibe64-auth-settings__provider-tab {
    min-width: 0;
    position: relative;
  }

  .vibe64-auth-settings__provider-attention {
    left: calc(50% + 0.6rem);
    margin: 0;
    position: absolute;
    top: 0.55rem;
  }
}
</style>
