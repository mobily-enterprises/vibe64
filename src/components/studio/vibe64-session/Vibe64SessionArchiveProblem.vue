<template>
  <v-alert
    v-if="state.archiveError"
    class="studio-autopilot__archive-problem"
    type="error"
    variant="tonal"
    density="compact"
    role="alert"
    data-vibe64-archive-problem
  >
    <strong class="text-body-medium">Archiving this session stopped</strong>
    <p class="text-body-small mb-1" data-vibe64-archive-error>{{ state.archiveError }}</p>
    <p class="text-body-small mb-2" data-vibe64-archive-next>
      {{ state.archiveSourceRemoved
        ? "The archive had already saved this session's recovery and removed its files, so the session can't be worked in. Retry archive finishes it from that recovery."
        : state.archiveHalted
          ? "The archive had already saved this session's recovery, so the session stays closed. Retry archive goes on from there."
          : "This session's files are still here. Resolve the reason, or let the AI do it, then choose Retry archive." }}
    </p>
    <div class="d-flex flex-wrap align-center ga-2">
      <v-btn
        color="primary"
        data-vibe64-archive-retry
        :disabled="!props.archive?.retry || props.archive.command?.isRunning"
        size="small"
        variant="flat"
        @click="props.archive.retry(props.session.sessionId)"
      >
        Retry archive
      </v-btn>
      <Vibe64AiTaskButton
        :allowed="props.fixAllowed"
        :input="{}"
        kind="session-archive"
        :title="props.fixAllowed ? 'Fix what stops this archive with the AI' : props.fixRestriction"
      />
    </div>
  </v-alert>
</template>

<script setup>
import { computed } from "vue";
import { Vibe64AiTaskButton } from "@local/vibe64-ai-tasks/client";
import { sessionArchiveState } from "@/lib/vibe64SessionArchiveState.js";

// A session whose archive stopped, failed or was refused: the saved reason in plain words, Retry archive, and Fix it
// with AI, which reads the same saved reason on the server. Neither depends on the other, so the person can always
// get past it.
const props = defineProps({
  // The archive's page actions: retry(sessionId) and its running command.
  archive: { type: Object, default: null },
  fixAllowed: { type: Boolean, default: false },
  fixRestriction: { type: String, default: "" },
  session: { type: Object, default: null }
});
const state = computed(() => sessionArchiveState(props.session));
</script>
