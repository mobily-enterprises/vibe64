<script setup>
import { computed, ref, useId } from "vue";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { SECRET_QUESTION_LIMITS } from "@local/vibe64-terminals/shared/secretQuestions";
import { secureRequestDestinationLabel } from "@local/vibe64-terminals/shared/secureRequests";
import { requestStudio } from "@/lib/studioUrls.js";

// One secure request an asker (Colleague, or an MCP client by its name) made of the signed-in person, as a tonal card
// like a session's secret question (Vibe64SecretQuestions.vue): what it asks and why, then for a secret a masked field
// and Decline and Set, for a confirmation what it will do and Decline and Confirm, the one filled button. The value
// goes from this field straight to its destination in the answer's body; the field forgets it once it is set, and the
// asker is told only the outcome. Only the signed-in person answers: the route takes who answers from their sign-in.
const props = defineProps({
  secureRequest: { type: Object, required: true },
  send: { type: Function, default: requestStudio }
});
const emit = defineEmits(["answered"]);
const titleId = `vibe64-secure-request-${useId()}`;
const value = ref("");
const pending = ref("");
const error = ref("");
const encoder = new TextEncoder();
const secret = computed(() => props.secureRequest.kind === "secret");
const tooLong = computed(() => encoder.encode(value.value).length > SECRET_QUESTION_LIMITS.valueBytes);
const ready = computed(() => Boolean(value.value.trim()) && !tooLong.value);
const title = computed(() => secret.value
  ? `${props.secureRequest.asker.name} asks for ${props.secureRequest.secret.name}`
  : `${props.secureRequest.asker.name} asks you to confirm Save`);
const expires = computed(() => new Date(props.secureRequest.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));

/** @param {"give" | "confirm" | "decline"} decision */
async function answer(decision) {
  if (pending.value || (decision === "give" && !ready.value)) return;
  pending.value = decision;
  error.value = "";
  try {
    const { id, projectSlug } = props.secureRequest;
    const result = await props.send(`/api/app/${encodeURIComponent(projectSlug)}/vibe64/secure-requests/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      body: decision === "give" ? { decision, value: value.value } : { decision }
    });
    if (result?.ok === false) throw new Error(result.error || result.message || "The answer was not taken.");
    value.value = "";
    emit("answered", result?.request || null);
  } catch (failure) {
    // The field keeps what was typed, to try again.
    error.value = String(failure?.message || failure || "The answer was not taken.");
  } finally {
    pending.value = "";
  }
}
</script>

<template>
  <form
    class="vibe64-secure-request mb-2"
    :aria-labelledby="titleId"
    data-vibe64-secure-request
    @submit.prevent="answer(secret ? 'give' : 'confirm')"
  >
    <v-icon class="vibe64-secure-request__icon" :icon="secret ? '$passkey' : '$check'" size="20" aria-hidden="true" />
    <div class="vibe64-secure-request__text">
      <p :id="titleId" class="text-title-small">{{ title }}</p>
      <p class="text-body-medium">{{ secureRequest.purpose }}</p>
      <template v-if="secret">
        <p class="text-body-small vibe64-secure-request__muted">
          It goes to {{ secureRequestDestinationLabel(secureRequest.secret.destination) }} for {{ secureRequest.projectSlug }},
          never into a chat or to any AI. {{ secureRequest.asker.name }} is told only whether it is set.
        </p>
        <v-text-field
          v-model="value"
          class="vibe64-secure-request__field"
          type="password"
          autocomplete="new-password"
          :name="`secure-${secureRequest.secret.name}`"
          :label="`Value for ${secureRequest.secret.name}`"
          variant="outlined"
          density="compact"
          spellcheck="false"
          :error-messages="tooLong ? [`Keep it to ${SECRET_QUESTION_LIMITS.valueBytes / 1024} KiB.`] : []"
          :disabled="Boolean(pending)"
        />
      </template>
      <p v-else class="text-body-small vibe64-secure-request__muted">
        Saves {{ secureRequest.confirmation.changes || "this session's work" }} of {{ secureRequest.projectSlug }} to
        {{ secureRequest.confirmation.destination }}. Nothing happens unless you confirm.
      </p>
      <p class="text-body-small vibe64-secure-request__muted">Expires at {{ expires }}.</p>
      <p v-if="error" class="text-body-small text-error" role="alert">{{ error }}</p>
    </div>
    <div class="vibe64-secure-request__actions">
      <v-btn v-pending="pending === 'decline'" size="small" variant="text" :disabled="Boolean(pending)" @click="answer('decline')">
        Decline
      </v-btn>
      <v-btn
        v-pending="pending === 'give' || pending === 'confirm'"
        type="submit"
        size="small"
        color="primary"
        variant="flat"
        :disabled="(secret && !ready) || Boolean(pending)"
      >
        {{ secret ? "Set" : "Confirm" }}
      </v-btn>
    </div>
  </form>
</template>

<style scoped>
.vibe64-secure-request {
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

.vibe64-secure-request__icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
  margin-top: 2px;
}

.vibe64-secure-request__text {
  flex: 1 1 14rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.vibe64-secure-request__text p {
  margin: 0;
}

.vibe64-secure-request__muted {
  color: rgb(var(--v-theme-on-surface-variant));
  margin-block-end: 8px !important;
}

.vibe64-secure-request__field {
  max-width: 28rem;
}

.vibe64-secure-request__actions {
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
