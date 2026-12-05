<route lang="json">
{
  "meta": {
    "jskit": {
      "surface": "app"
    }
  }
}
</route>

<script setup>
import { computed } from "vue";
import { useRoute } from "vue-router";
import ShellLayout from "@/components/ShellLayout.vue";
import Vibe64SecureRequestScreen from "@/components/studio/Vibe64SecureRequestScreen.vue";

// /app/requests/<id> (both hosts): the one-time page where the signed-in person answers a secure request an asker
// outside the editor (an MCP client) made, by the link it showed them.
const route = useRoute();
const requestId = computed(() => String(route.params.id || ""));
</script>

<template>
  <ShellLayout title="Secure request">
    <Vibe64SecureRequestScreen :request-id="requestId" />
  </ShellLayout>
</template>
