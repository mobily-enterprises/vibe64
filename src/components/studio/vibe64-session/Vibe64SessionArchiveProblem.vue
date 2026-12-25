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
      <!-- A closed session has no AI of its own: its fix runs as an AI task of another open session. -->
      <v-btn
        v-if="state.archiveHalted"
        data-vibe64-archive-fix-elsewhere
        :disabled="!props.fixAllowed || !props.archive?.fixClosed || fixing"
        :loading="fixing"
        prepend-icon="$smartToy"
        size="small"
        :title="props.fixAllowed ? 'Fix what stops this archive with the AI, from another open session' : props.fixRestriction"
        variant="tonal"
        @click="fixFromAnotherSession"
      >
        Fix it with AI
      </v-btn>
      <Vibe64AiTaskButton
        v-else
        :allowed="props.fixAllowed"
        :input="{}"
        kind="session-archive"
        :title="props.fixAllowed ? 'Fix what stops this archive with the AI' : props.fixRestriction"
      />
      <v-btn data-vibe64-archive-report size="small" variant="text" @click="reportProblem">
        Report a problem
      </v-btn>
    </div>
    <!-- A disabled button shows no title, so why Fix it with AI is unavailable is said as text. -->
    <p
      v-if="!props.fixAllowed && props.fixRestriction"
      class="text-body-small mt-2 mb-0"
      data-vibe64-archive-fix-restriction
    >{{ props.fixRestriction }}</p>
    <p v-if="fixError" class="text-body-small mt-2 mb-0" role="status" data-vibe64-archive-fix-error>{{ fixError }}</p>
  </v-alert>
</template>

<script setup>
import { computed, ref } from "vue";
import { Vibe64AiTaskButton } from "@local/vibe64-ai-tasks/client";
import { useProblemReport } from "@/composables/useProblemReport.js";
import { sessionArchiveReportNote, sessionArchiveState } from "@/lib/vibe64SessionArchiveState.js";

// A session whose archive stopped, failed or was refused: the saved reason in plain words, Retry archive, Fix it with
// AI, which reads the same saved reason on the server (from another open session when the archive keeps this one
// closed), and Report a problem with the details filled in, for a cause neither can reach.
const props = defineProps({
  // The archive's page actions (useVibe64SessionDialogs): Retry archive, the fix of a closed session's archive from
  // another session, and its running command.
  archive: {
    type: /** @type {import("vue").PropType<{ command?: { isRunning: boolean },
      fixClosed?: (sessionId: string) => Promise<{ ok: boolean, error?: string }>,
      retry?: (sessionId: string) => unknown }>} */ (Object),
    required: true
  },
  fixAllowed: { type: Boolean, default: false },
  fixRestriction: { type: String, default: "" },
  session: { type: Object, default: null }
});
const state = computed(() => sessionArchiveState(props.session));
const problemReport = useProblemReport();
const fixing = ref(false);
const fixError = ref("");

async function fixFromAnotherSession() {
  fixing.value = true;
  fixError.value = "";
  try {
    const started = await props.archive.fixClosed(props.session.sessionId);
    if (started?.ok === false) fixError.value = started.error;
  } finally {
    fixing.value = false;
  }
}

/** What went wrong, filled in: the archive's saved reason and where it stopped. */
function reportProblem() {
  problemReport.open({ note: sessionArchiveReportNote(props.session) });
}
</script>
