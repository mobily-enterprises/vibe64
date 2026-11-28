<script setup>
import { computed, ref, watch } from "vue";
import { CURATED_CODEX_PROVIDERS, CUSTOM_AI_PROVIDER_ID, curatedCodexProvider } from "@local/vibe64-core/shared/curatedCodexProviders";
import { useCodexProviderConnections } from "../composables/useCodexProviderConnections.js";
import CliInstallNotice, { cliProblem } from "./CliInstallNotice.vue";
import CustomEndpointAdvanced from "./CustomEndpointAdvanced.vue";
import CustomEndpointForm from "./CustomEndpointForm.vue";
import ModelRoutingForm from "./ModelRoutingForm.vue";
import AiPersonalUse from "./AiPersonalUse.vue";
import AiWaitStatus from "./AiWaitStatus.vue";

const props = defineProps({
  actionsEnabled: { type: Boolean, default: true },
  adding: Boolean,
  // The engine CLI's account status. Every provider here runs through that CLI,
  // so a missing CLI is shown before the key form.
  cliAccount: { type: Object, default: () => ({}) },
  cliChecking: Boolean,
  // Inside onboarding: only the key form under `title`, without the engine
  // header, model chips, check note, key link or Disconnect; the host reviews
  // routing, so a successful save closes unless routing failed.
  embedded: Boolean,
  title: { type: String, default: "" },
  engineId: { type: String, default: "codex" },
  selectProvider: { type: Boolean, default: true },
  showChooseAnother: Boolean,
  showClose: Boolean
});
const providerId = defineModel({ type: String, default: "openai" });
const emit = defineEmits(["changed", "close", "choose-another", "busy", "check-cli"]);
const { connections, resource, busy, change, loadError } = useCodexProviderConnections({
  enabled: computed(() => props.actionsEnabled)
});
watch(busy, (value) => emit("busy", value), { immediate: true });
const cliBlocked = computed(() => cliProblem(props.cliAccount));
const provider = computed(() => curatedCodexProvider(providerId.value));
const connection = computed(() => connections.value.find(({ id }) => id === providerId.value));
const engineLabel = computed(() => ({ claude: "Claude Code", opencode: "OpenCode" })[props.engineId] || "Codex");
const engineState = computed(() => connection.value?.engineStates?.[props.engineId]);
const connected = computed(() => props.engineId === "opencode" ? engineState.value?.connected === true
  : props.engineId === "claude" ? connection.value?.claudeReady : connection.value?.connected);
const connectionStatus = computed(() => engineState.value?.status || "not_connected");
// A custom endpoint shows the one model its saved connection names.
const models = computed(() => provider.value?.custom
  ? engineState.value?.endpoint ? [{ id: engineState.value.endpoint.model, label: engineState.value.endpoint.model }] : []
  : provider.value?.models || []);
const useExistingKey = computed(() => props.adding && connectionStatus.value === "connected");
const providerChoices = computed(() => CURATED_CODEX_PROVIDERS.map(({ id, label, custom }) => {
  const row = connections.value.find((row) => row.id === id);
  const ready = props.engineId === "claude" ? row?.claudeReady : row?.connected;
  // A custom endpoint is for advanced users: it joins the list once it is set up, and until then waits under Advanced.
  const listed = !custom || row?.configuredEngines?.includes(props.engineId) || providerId.value === id;
  return { id, label: `${engineLabel.value} - ${label}${ready ? " · Connected" : ""}`, custom, listed };
}));
const choices = computed(() => [
  props.engineId === "claude" ? { id: "anthropic", label: "Claude Code - Claude · Claude subscription" }
    : { id: "openai", label: "Codex - OpenAI · ChatGPT or OpenAI API key" },
  ...providerChoices.value.filter(({ listed }) => listed).map(({ id, label }) => ({ id, label }))
]);
const customUnlisted = computed(() => providerChoices.value.some(({ custom, listed }) => custom && !listed));
const apiKey = ref("");
const visible = ref(false);
const confirmRemove = ref(false);
const waitLabel = computed(() => confirmRemove.value ? `Disconnecting ${provider.value?.label}…`
  : provider.value?.custom ? "Checking your model server. Loading the model can take up to 2 minutes."
    : `Checking the key with ${provider.value?.label}. This can take up to a minute.`);
const routingProposal = ref(false);
const routingSetupError = ref("");
watch([providerId, () => props.engineId], () => {
  apiKey.value = "";
  visible.value = false;
  confirmRemove.value = false;
  routingProposal.value = false;
  routingSetupError.value = "";
}, { immediate: true });
async function save({ remove = false, useSavedKey = false, endpoint = null, key = apiKey.value } = {}) {
  try {
    const result = await change({ modelProviderId: providerId.value, engineId: props.engineId,
      apiKey: key, remove, useSavedKey: useSavedKey || (!endpoint && useExistingKey.value), ...(endpoint ? { endpoint } : {}) });
    if (result?.ok !== true) return;
    apiKey.value = "";
    visible.value = false;
    confirmRemove.value = false;
    emit("changed");
    if (remove) return;
    routingSetupError.value = result.routing?.ok === false ? result.routing.error : "";
    if (props.embedded && !routingSetupError.value) emit("close");
    else routingProposal.value = true;
  } catch {
    // The shared command feedback owns errors; retain the form for retry.
  }
}
</script>

<template>
  <section :aria-label="`${engineLabel} providers`" class="native-providers">
    <ModelRoutingForm
      v-if="routingProposal" :connection-id="providerId" :connection-label="provider?.label || providerId" :setup-error="routingSetupError"
      @busy="emit('busy', $event)" @close="routingProposal = false; emit('close')"
      @saved="routingProposal = false; emit('changed'); emit('close')"
    />
    <template v-else>
      <div v-if="selectProvider" class="mb-3">
        <!-- readable-check: allow selection-field - data: the curated provider catalogue, a constant whose entries are all listed before connections load (a custom endpoint once set up or chosen), each labelled with its connection state -->
        <v-select
          v-model="providerId" :items="choices" item-title="label" item-value="id"
          :label="`Use ${engineLabel} with`" variant="outlined" hide-details :disabled="busy"
        />
        <CustomEndpointAdvanced
          v-if="customUnlisted" :engine-id="engineId" :disabled="!actionsEnabled || busy" @choose="providerId = CUSTOM_AI_PROVIDER_ID"
        />
      </div>
      <template v-if="provider">
        <h2 v-if="embedded" class="text-title-large mt-0 mb-3">{{ title }}</h2>
        <div v-else class="d-flex align-center flex-wrap ga-2 mb-2">
          <h2 class="text-title-large">{{ engineLabel }} - {{ provider.label }}</h2>
          <v-chip v-if="connected" color="success" size="small" prepend-icon="$checkCircle">Connected</v-chip>
          <v-spacer />
          <v-btn v-if="showChooseAnother" variant="text" :disabled="busy" @click="emit('choose-another')">Choose another provider</v-btn>
          <v-btn v-if="showClose" icon="$close" :aria-label="`Close ${engineLabel} setup`" variant="text" :disabled="busy" @click="emit('close')" />
        </div>
        <p v-if="!embedded" class="text-body-medium mb-3">{{ provider.description }}.</p>
        <p v-if="provider.setupNote" class="text-body-small mb-3">{{ provider.setupNote }}</p>
        <p v-if="connectionStatus === 'connected' && !embedded" class="text-body-small mb-3">
          Saved for {{ engineLabel }} only. Each tool has its own connection.
        </p>
        <div v-if="!embedded && models.length" class="d-flex flex-wrap ga-1 mb-4" aria-label="Available models">
          <v-chip v-for="model in models" :key="model.id" size="small" variant="tonal">{{ model.label }}</v-chip>
        </div>
        <v-alert v-if="loadError" type="error" variant="tonal" class="mb-3">
          {{ loadError }} <v-btn variant="text" @click="resource.reload()">Retry</v-btn>
        </v-alert>
        <CliInstallNotice :account="cliAccount" :checking="cliChecking" class="mb-3" @check="emit('check-cli')" />
        <v-skeleton-loader v-if="resource.isInitialLoading.value" type="article, actions" />
        <template v-else-if="!cliBlocked && provider.custom">
          <CustomEndpointForm
            :engine-id="engineId" :endpoint="engineState?.endpoint || null" :connected="connectionStatus === 'connected'"
            :busy="busy && !confirmRemove" :disabled="!actionsEnabled || (busy && confirmRemove)"
            @submit="save({ endpoint: $event.endpoint, key: $event.apiKey, useSavedKey: $event.useSavedKey })"
          />
          <v-btn
            v-if="!adding && !embedded && connectionStatus !== 'not_connected'" variant="text" class="mt-2"
            :disabled="!actionsEnabled || busy" @click="confirmRemove = true"
          >
            Disconnect
          </v-btn>
        </template>
        <v-form v-else-if="!cliBlocked" :disabled="!actionsEnabled || busy" @submit.prevent="save()">
          <v-text-field
            v-if="!useExistingKey"
            v-model="apiKey" :label="connectionStatus === 'connected' ? 'Replace API key' : 'API key'" :type="visible ? 'text' : 'password'"
            :append-inner-icon="visible ? '$visibilityOff' : '$visibility'" autocomplete="new-password" spellcheck="false"
            variant="outlined" hint="Stored privately outside your projects. Existing keys are never shown." persistent-hint
            @click:append-inner="visible = !visible"
          />
          <p v-if="!embedded" class="text-body-small my-3">Checks {{ engineLabel }} only. This small request uses API credit or plan quota.</p>
          <div class="d-flex flex-wrap ga-2 align-center" :class="{ 'mt-4': embedded }">
            <v-btn
              type="submit" color="primary" variant="flat" :loading="busy && !confirmRemove"
              :disabled="!actionsEnabled || (!busy && !useExistingKey && !apiKey.trim()) || (busy && confirmRemove)"
            >
              {{ useExistingKey || connectionStatus !== 'connected' ? 'Check and connect' : 'Check and replace key' }}
            </v-btn>
            <v-btn v-if="!adding && connectionStatus === 'connected'" variant="outlined" :disabled="busy || !actionsEnabled" @click="save({ useSavedKey: true })">Check saved key</v-btn>
            <v-btn v-if="!embedded" :href="provider.keyUrl" target="_blank" rel="noopener noreferrer" variant="text" append-icon="$openInNew">Get API key</v-btn>
            <v-btn
              v-if="!adding && !embedded && connectionStatus !== 'not_connected'" variant="text"
              :disabled="!actionsEnabled || busy" @click="confirmRemove = true"
            >
              Disconnect
            </v-btn>
          </div>
        </v-form>
        <AiWaitStatus class="mt-3" :active="busy" :label="waitLabel" :slow-after-ms="provider.custom ? 60_000 : 20_000" />
        <AiPersonalUse v-if="provider.ownerOnly" :provider-id="providerId" variant="note" class="text-body-small mt-3" />
        <v-alert v-if="confirmRemove" variant="tonal" class="mt-3">
          Disconnect {{ provider.label }} from {{ engineLabel }}? Work using this connection will stop. Your conversations and files remain.
          <div class="d-flex ga-2 mt-2">
            <v-btn :disabled="busy" @click="confirmRemove = false">Keep connected</v-btn>
            <v-btn color="error" :loading="busy" @click="save({ remove: true })">Disconnect</v-btn>
          </div>
        </v-alert>
      </template>
    </template>
  </section>
</template>

<style scoped>
.native-providers { min-width: 0; }
</style>
