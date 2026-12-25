<template>
  <NativeProviderConnections
    v-if="!embedded && ['codex', 'claude'].includes(providerId)" v-model="selectedModelProviderId" :engine-id="providerId"
    :actions-enabled="actionsEnabled" :cli-account="nativeLogin ? {} : aiAccountRows[0]"
    :cli-checking="Boolean(accounts.isLoading.value)" @check-cli="accounts.refresh()"
  />
  <ProviderAccountsSetup
    v-if="nativeLogin"
    :accounts="accounts"
    :actions-disabled-message="actionsDisabledMessage"
    :actions-enabled="actionsEnabled"
    :account-rows="signInRows"
    :choose-another-label="chooseAnotherLabel"
    :continue-label="continueLabel"
    :embedded="embedded"
    :lede="embedded ? '' : lede"
    :needed-label="neededLabel"
    :ready-label="readyLabel"
    :show-continue="showContinue"
    :status-loaded="statusLoaded"
    :title="title"
    @choose-another="emit('choose-another')"
    @continue="emit('continue')"
    @connected="emit('connected', $event)"
  />
</template>

<script setup>
import { computed, ref, watch } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import NativeProviderConnections from "./NativeProviderConnections.vue";
import ProviderAccountsSetup from "./ProviderAccountsSetup.vue";
import { useVibe64Accounts } from "../composables/useVibe64Accounts.js";

const props = defineProps({
  actionsDisabledMessage: {
    default: "",
    type: String
  },
  actionsEnabled: {
    default: true,
    type: Boolean
  },
  accountsClient: {
    default: () => getHttpWebClient(),
    type: Object
  },
  providerId: { default: "codex", type: String },
  // Fixed model provider for a single-purpose setup, such as onboarding.
  modelProviderId: { default: "", type: String },
  embedded: Boolean,
  chooseAnotherLabel: {
    default: "",
    type: String
  },
  continueLabel: {
    default: "Continue",
    type: String
  },
  lede: {
    default: "Authenticate the shared AI accounts this Vibe64 environment uses.",
    type: String
  },
  neededLabel: {
    default: "AI accounts needed",
    type: String
  },
  readyLabel: {
    default: "AI accounts ready",
    type: String
  },
  showContinue: {
    default: true,
    type: Boolean
  },
  title: {
    default: "AI Accounts",
    type: String
  }
});

const selectedModelProviderId = ref("");
watch(() => [props.providerId, props.modelProviderId], ([id, fixed]) => {
  selectedModelProviderId.value = fixed || (id === "claude" ? "anthropic" : "openai");
}, { immediate: true });
// A native login shows the CLI's install notice in its own account row.
const nativeLogin = computed(() => ["openai", "anthropic"].includes(selectedModelProviderId.value));
const emit = defineEmits(["choose-another", "continue", "connected"]);
const accounts = useVibe64Accounts({
  client: props.accountsClient
});
const statusLoaded = computed(() => {
  return Boolean(accounts.status.value && Array.isArray(accounts.status.value.accounts));
});
const aiAccountRows = computed(() => {
  const rows = Array.isArray(accounts.status.value?.accounts) ? accounts.status.value.accounts : [];
  const account = rows.find((account) => String(account.id || "") === props.providerId);
  return [
    aiProviderRow(account || {
      connected: false,
      id: props.providerId,
      label: props.providerId === "claude" ? "Claude Code" : "Codex",
      message: "Account status has not loaded yet.",
      status: "unknown"
    })
  ];
});

// The sign-in shows its skeleton while the first status read is on its way; a read that failed keeps the
// placeholder row, with the error and Try again beside it.
const signInRows = computed(() => !statusLoaded.value && accounts.isLoading.value ? [] : aiAccountRows.value);

function aiProviderRow(account = {}) {
  if (account.id === "claude") {
    return { ...account, authLabel: "Sign in with Claude", authMode: "browser", deviceAuth: false };
  }
  return {
    ...account,
    authLabel: "Login with ChatGPT",
    authMode: "device",
    deviceAuth: true
  };
}
</script>
