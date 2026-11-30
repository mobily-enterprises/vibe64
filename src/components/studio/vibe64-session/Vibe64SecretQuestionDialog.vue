<script setup>
import { computed, reactive, ref } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { SECRET_QUESTION_LIMITS } from "@local/vibe64-terminals/shared/secretQuestions";
import { VIBE64_SESSIONS_API_SUFFIX, VIBE64_SURFACE_ID, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { vibe64SessionSecretQuestions } from "@/lib/vibe64SecretQuestions.js";

// The private values a session's AI asks for: each one's name and what it is for, a masked field, and Give or Decline.
// A given value goes to the session's private file, never into the chat; the field forgets it once it is given.
const props = defineProps({
  session: { type: Object, required: true },
  sessionsApiPath: { type: String, required: true }
});
const emit = defineEmits(["close", "changed"]);
const answered = reactive(new Set());
const questions = computed(() => vibe64SessionSecretQuestions(props.session).filter((question) => !answered.has(question.name)));
const values = reactive({});
// "give:NAME" or "decline:NAME" while one is sent.
const pending = ref("");
let acting = "";
// Capture the session and project for the lifetime of this dialog.
const path = vibe64SessionPath(props.sessionsApiPath, props.session.sessionId, "/secrets");
const encoder = new TextEncoder();
const tooLong = (name) => encoder.encode(values[name] || "").length > SECRET_QUESTION_LIMITS.valueBytes;
const ready = (name) => Boolean((values[name] || "").trim()) && !tooLong(name);

function command(placementSource, suffix, buildRawPayload, fallbackRunError) {
  return useCommand({
    access: "never", apiSuffix: VIBE64_SESSIONS_API_SUFFIX, placementSource, buildRawPayload,
    buildCommandOptions: () => ({ method: "POST", path: `${path}/${encodeURIComponent(acting)}${suffix}` }),
    fallbackRunError, suppressSuccessMessage: true,
    ownershipFilter: ROUTE_VISIBILITY_PUBLIC, surfaceId: VIBE64_SURFACE_ID, writeMethod: "POST"
  });
}
const commands = {
  give: command("vibe64.sessions.secret.give", "", () => ({ value: values[acting] || "" }), "The value could not be given."),
  decline: command("vibe64.sessions.secret.decline", "/decline", () => ({}), "The request could not be declined.")
};

async function run(kind, name) {
  if (pending.value || (kind === "give" && !ready(name))) return;
  acting = name;
  pending.value = `${kind}:${name}`;
  try {
    await commands[kind].run();
    delete values[name];
    answered.add(name);
    emit("changed");
    if (!questions.value.length) emit("close");
  } catch {
    // useCommand has already shown the failure; the field keeps what was typed, to try again.
  } finally {
    pending.value = "";
    acting = "";
  }
}
</script>

<template>
  <v-dialog
    aria-label="Private values asked"
    :model-value="true"
    max-width="36rem"
    scrollable
    :persistent="Boolean(pending)"
    @update:model-value="!$event && emit('close')"
  >
    <v-card rounded="xl" data-vibe64-secret-questions-dialog>
      <v-card-title class="pa-6 pb-2">
        <h2 class="text-title-large">Private values asked</h2>
      </v-card-title>
      <v-card-text class="px-6">
        <p class="text-body-medium mb-2">
          This session's AI asks for values it needs for its own work. Each one you give goes to a private file for the
          AI, never into the chat. Decline any you'd rather not give.
        </p>
        <p class="text-body-medium mb-4">
          Never give a Production value here: type it into the Production Env form on the Deploy page.
        </p>
        <p v-if="!questions.length" class="text-body-medium">Nothing is waiting.</p>
        <form
          v-for="question in questions"
          :key="question.name"
          class="studio-secret-question"
          :aria-label="question.name"
          @submit.prevent="run('give', question.name)"
        >
          <div class="text-label-large studio-secret-question__name">{{ question.name }}</div>
          <p class="text-body-medium studio-secret-question__label">{{ question.label }}</p>
          <v-text-field
            v-model="values[question.name]"
            type="password"
            autocomplete="new-password"
            :name="`secret-${question.name}`"
            :label="`Value for ${question.name}`"
            variant="outlined"
            density="comfortable"
            spellcheck="false"
            :error-messages="tooLong(question.name) ? [`Keep it to ${SECRET_QUESTION_LIMITS.valueBytes / 1024} KiB.`] : []"
            :disabled="Boolean(pending)"
          />
          <div class="studio-secret-question__actions">
            <v-btn
              variant="text"
              :disabled="Boolean(pending)"
              :loading="pending === `decline:${question.name}`"
              @click="run('decline', question.name)"
            >
              Decline
            </v-btn>
            <v-btn
              type="submit"
              color="primary"
              variant="flat"
              rounded="pill"
              :disabled="!ready(question.name) || Boolean(pending)"
              :loading="pending === `give:${question.name}`"
            >
              Give
            </v-btn>
          </div>
        </form>
      </v-card-text>
      <v-card-actions class="pa-6 pt-2">
        <v-spacer />
        <v-btn variant="text" :disabled="Boolean(pending)" @click="emit('close')">Close</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.studio-secret-question {
  border-inline-start: 3px solid rgb(var(--v-theme-outline-variant));
  margin: 0 0 1rem;
  padding-inline-start: 0.75rem;
}

.studio-secret-question__name {
  overflow-wrap: anywhere;
}

.studio-secret-question__label {
  margin: 0.25rem 0 0.75rem;
  overflow-wrap: anywhere;
}

.studio-secret-question__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  justify-content: flex-end;
}
</style>
