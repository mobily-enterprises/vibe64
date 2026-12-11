<template>
  <v-alert
    class="vibe64-context-zap my-2"
    type="info"
    variant="tonal"
    density="compact"
    icon="$restartAlt"
    role="note"
    data-vibe64-context-zap
  >
    <p class="text-body-medium">{{ text }}</p>
  </v-alert>
</template>

<script setup>
import { computed } from "vue";
import { zapNoticeText } from "@local/vibe64-terminals/shared/conversationZap";

// A zap's permanent entry in the chat (serviceAgentConversations.js writes it), highlighted so the point where the AI's
// context was reset stands out, with its time on the viewer's own clock.
const props = defineProps({ entry: { type: Object, required: true } });

// Its time alone, as a restart's entry shows it: the Status line above it gives the day.
const localClock = (at) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};
const text = computed(() => zapNoticeText(props.entry.at, localClock));
</script>
