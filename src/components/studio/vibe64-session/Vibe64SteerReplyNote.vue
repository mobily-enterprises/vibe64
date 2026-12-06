<template>
  <!-- The AI's reply to a message the person sent while it worked: which message it answers. -->
  <p
    v-if="message.replyTo"
    class="vibe64-steer-reply-note text-label-medium"
    :data-reply-to="message.replyTo.messageId"
  >
    Reply to your message {{ steerReplyExcerpt(message.replyTo) }}
  </p>
  <!-- A message the person sent while the AI worked, not answered yet by its reply or a final message after it. -->
  <p
    v-else-if="message.role === 'user' && turn.steerReply === 'waiting'"
    class="vibe64-steer-reply-note vibe64-steer-reply-note--waiting text-label-small"
    role="status"
  >
    {{ STEER_REPLY_WAITING }}
  </p>
</template>
<script setup>
import { STEER_REPLY_WAITING, steerReplyExcerpt } from "@/lib/vibe64SteerReplies.js";

defineProps({
  message: { type: Object, required: true },
  turn: { type: Object, required: true }
});
</script>
<style scoped>
.vibe64-steer-reply-note {
  align-items: center;
  color: rgb(var(--v-theme-on-surface-variant));
  display: flex;
  gap: 0.25rem;
  margin: 0.25rem 0 0;
  overflow-wrap: anywhere;
}
.vibe64-steer-reply-note--waiting {
  align-self: flex-end;
}
</style>
