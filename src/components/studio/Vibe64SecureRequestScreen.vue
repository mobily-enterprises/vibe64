<script setup>
import { computed, ref, watch } from "vue";
import { requestStudio } from "@/lib/studioUrls.js";
import Vibe64SecureRequestCard from "./Vibe64SecureRequestCard.vue";

// A secure request's one-time page: the request's card while it waits for the signed-in person, then what became of
// it. Another person, an unknown request and one that ended long ago get the refusal's own words.
const props = defineProps({
  requestId: { type: String, required: true },
  send: { type: Function, default: requestStudio }
});
const secureRequest = ref(null);
const loadError = ref("");
const loading = ref(false);
const STATE_TEXT = Object.freeze({
  set: "Set.",
  confirmed: "Confirmed.",
  declined: "Declined.",
  failed: "It did not finish.",
  refused: "Refused.",
  expired: "Expired."
});
const ended = computed(() => secureRequest.value && secureRequest.value.state !== "pending");
// The page's one line fits what it asks: a secret goes to its destination, a confirmation (a save) is only answered.
const introduction = computed(() => {
  if (secureRequest.value?.kind === "secret") return "Answer it here: a secret goes straight to where it is kept, never to any AI.";
  if (secureRequest.value?.kind === "confirmation") return "Confirm it here: the AI is told only whether you confirmed.";
  return "";
});

async function load() {
  loading.value = true;
  loadError.value = "";
  try {
    const result = await props.send(`/api/vibe64/secure-requests/${encodeURIComponent(props.requestId)}`, { method: "GET" });
    if (result?.ok === false) throw new Error(result.error || result.message || "This request could not be read.");
    secureRequest.value = result?.request || null;
  } catch (failure) {
    secureRequest.value = null;
    loadError.value = String(failure?.message || failure || "This request could not be read.");
  } finally {
    loading.value = false;
  }
}

function answered(request) {
  if (request) secureRequest.value = request;
  else void load();
}

watch(() => props.requestId, load, { immediate: true });
</script>

<template>
  <section class="vibe64-secure-request-screen" data-testid="vibe64-secure-request-screen">
    <p v-if="introduction" class="text-body-medium mb-4">{{ introduction }}</p>
    <v-skeleton-loader v-if="loading && !secureRequest" aria-label="Reading the request" type="list-item-three-line" />
    <v-alert v-else-if="loadError" border="start" type="error" variant="tonal">{{ loadError }}</v-alert>
    <template v-else-if="secureRequest">
      <Vibe64SecureRequestCard v-if="!ended" :secure-request="secureRequest" :send="send" @answered="answered" />
      <v-alert v-else border="start" :type="['set', 'confirmed'].includes(secureRequest.state) ? 'success' : 'info'" variant="tonal">
        <p class="text-title-small">{{ STATE_TEXT[secureRequest.state] || secureRequest.state }}</p>
        <p class="text-body-medium">{{ secureRequest.outcome }}</p>
        <p class="text-body-small">{{ secureRequest.asker.name }} is told only this. You can close this page.</p>
      </v-alert>
    </template>
  </section>
</template>

<style scoped>
.vibe64-secure-request-screen {
  margin: 0 auto;
  max-width: 40rem;
  padding: 24px 16px;
}
</style>
