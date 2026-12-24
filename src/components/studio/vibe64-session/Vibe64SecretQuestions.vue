<script setup>
import { computed, reactive, ref, useId } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { SECRET_QUESTION_LIMITS } from "@local/vibe64-terminals/shared/secretQuestions";
import { VIBE64_SESSIONS_API_SUFFIX, VIBE64_SURFACE_ID, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { vibe64SessionSecretQuestions } from "@/lib/vibe64SecretQuestions.js";

// The private values a session's AI asks for, each a tonal card in the chat above the message box like a host's
// question (Vibe64ProblemConsents.vue): its name and what it is for, a masked field, then Decline and Give, the one
// filled button. A given value goes to the session's private file, never into the chat; the field forgets it once it
// is given. Only the signed-in person answers: the routes take who answers from their sign-in.
const props = defineProps({
  session: { type: Object, required: true },
  sessionsApiPath: { type: String, required: true }
});
const emit = defineEmits(["changed"]);
const idPrefix = `vibe64-secret-question-${useId()}`;
// Each asking answered here, until the session's record says it is answered: a name the AI asks for again is a new
// asking, with its own time, and shows its card again.
const answered = reactive(new Set());
const asking = (question) => `${question.name}\n${question.askedAt}`;
const questions = computed(() => vibe64SessionSecretQuestions(props.session).filter((question) => !answered.has(asking(question))));
const values = reactive({});
// "give:NAME" or "decline:NAME" while one is sent.
const pending = ref("");
let acting = "";
const encoder = new TextEncoder();
const tooLong = (name) => encoder.encode(values[name] || "").length > SECRET_QUESTION_LIMITS.valueBytes;
const ready = (name) => Boolean((values[name] || "").trim()) && !tooLong(name);

function command(placementSource, suffix, buildRawPayload, fallbackRunError) {
  return useCommand({
    access: "never", apiSuffix: VIBE64_SESSIONS_API_SUFFIX, placementSource, buildRawPayload,
    buildCommandOptions: () => ({
      method: "POST",
      path: vibe64SessionPath(props.sessionsApiPath, props.session.sessionId, `/secrets/${encodeURIComponent(acting)}${suffix}`)
    }),
    fallbackRunError, suppressSuccessMessage: true,
    ownershipFilter: ROUTE_VISIBILITY_PUBLIC, surfaceId: VIBE64_SURFACE_ID, writeMethod: "POST"
  });
}
const commands = {
  give: command("vibe64.sessions.secret.give", "", () => ({ value: values[acting] || "" }), "The value could not be given."),
  decline: command("vibe64.sessions.secret.decline", "/decline", () => ({}), "The request could not be declined.")
};

async function run(kind, name) {
  const question = questions.value.find((entry) => entry.name === name);
  if (pending.value || !question || (kind === "give" && !ready(name))) return;
  acting = name;
  pending.value = `${kind}:${name}`;
  try {
    await commands[kind].run();
    delete values[name];
    answered.add(asking(question));
    emit("changed");
  } catch {
    // useCommand has already shown the failure; the field keeps what was typed, to try again.
  } finally {
    pending.value = "";
    acting = "";
  }
}
</script>

<template>
  <div v-if="questions.length" class="vibe64-secret-questions">
    <!-- Each private value the session's AI asks for, until the person gives or declines it. -->
    <form
      v-for="question in questions"
      :key="question.name"
      class="vibe64-secret-question mb-2"
      :aria-labelledby="`${idPrefix}-${question.name}`"
      data-vibe64-secret-question
      @submit.prevent="run('give', question.name)"
    >
      <v-icon class="vibe64-secret-question__icon" icon="$passkey" size="20" aria-hidden="true" />
      <div class="vibe64-secret-question__text">
        <p :id="`${idPrefix}-${question.name}`" class="text-title-small">The AI asks for {{ question.name }}</p>
        <p class="text-body-medium">{{ question.label }}</p>
        <p class="text-body-small vibe64-secret-question__muted">
          It goes to a private file for the AI, never into the chat. Never give a Production value here: type it into
          the Production Env form on the Production page.
        </p>
        <v-text-field
          v-model="values[question.name]"
          class="vibe64-secret-question__field"
          type="password"
          autocomplete="new-password"
          :name="`secret-${question.name}`"
          :label="`Value for ${question.name}`"
          variant="outlined"
          density="compact"
          spellcheck="false"
          :error-messages="tooLong(question.name) ? [`Keep it to ${SECRET_QUESTION_LIMITS.valueBytes / 1024} KiB.`] : []"
          :disabled="Boolean(pending)"
        />
      </div>
      <div class="vibe64-secret-question__actions">
        <v-btn
          v-pending="pending === `decline:${question.name}`"
          size="small"
          variant="text"
          :disabled="Boolean(pending)"
          @click="run('decline', question.name)"
        >
          Decline
        </v-btn>
        <v-btn
          v-pending="pending === `give:${question.name}`"
          type="submit"
          size="small"
          color="primary"
          variant="flat"
          :disabled="!ready(question.name) || Boolean(pending)"
        >
          Give
        </v-btn>
      </div>
    </form>
  </div>
</template>

<style scoped>
.vibe64-secret-question {
  align-items: flex-start;
  background: rgb(var(--v-theme-surface-container-high));
  border-radius: 12px;
  color: rgb(var(--v-theme-on-surface));
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  max-width: 100%;
  min-width: 0;
  padding: 8px 12px;
}

.vibe64-secret-question__icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
  margin-top: 2px;
}

.vibe64-secret-question__text {
  flex: 1 1 14rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.vibe64-secret-question__text p {
  margin: 0;
}

.vibe64-secret-question__muted {
  color: rgb(var(--v-theme-on-surface-variant));
  margin-block-end: 8px !important;
}

.vibe64-secret-question__field {
  max-width: 28rem;
}

.vibe64-secret-question__actions {
  align-items: center;
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
  margin-inline-start: auto;
  max-width: 100%;
}
</style>
