<script setup>
import { onMounted, ref } from "vue";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { SECURE_REQUEST_CHANGED_EVENT } from "@local/vibe64-terminals/shared/secureRequests";
import { requestStudio } from "@/lib/studioUrls.js";
import Vibe64SecureRequestCard from "./Vibe64SecureRequestCard.vue";

// The signed-in person's secure requests from one asker (Colleague's chat shows Colleague's), each a card until they
// answer it or it expires. The list is read again whenever one of the person's requests changes.
const props = defineProps({
  asker: { type: String, default: "colleague" },
  send: { type: Function, default: requestStudio }
});
const requests = ref([]);
// Reads answer in any order: only the newest one decides the list.
let reading = 0;

async function refresh() {
  const current = ++reading;
  try {
    const result = await props.send(`/api/vibe64/secure-requests?asker=${encodeURIComponent(props.asker)}`, { method: "GET" });
    if (current !== reading) return;
    requests.value = Array.isArray(result?.requests) ? result.requests : [];
  } catch {
    // The next change reads them again; a card already shown stays until then.
  }
}

function answered(id) {
  requests.value = requests.value.filter((request) => request.id !== id);
}

onMounted(refresh);
useRealtimeEvent({ event: SECURE_REQUEST_CHANGED_EVENT, onEvent: () => { void refresh(); } });
defineExpose({ refresh });
</script>

<template>
  <div v-if="requests.length" class="vibe64-secure-requests" aria-label="Secure requests">
    <Vibe64SecureRequestCard
      v-for="secureRequest in requests"
      :key="secureRequest.id"
      :secure-request="secureRequest"
      :send="send"
      @answered="answered(secureRequest.id)"
    />
  </div>
</template>
