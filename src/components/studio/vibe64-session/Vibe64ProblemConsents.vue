<template>
  <div v-if="consents.length || answers.length" class="vibe64-problem-consents">
    <!-- Each question the host asked about a problem raised in this session, until the person answers it. -->
    <!-- Each card is named by its place: the host's id may hold spaces, which aria-labelledby reads as several ids. -->
    <section
      v-for="(consent, index) in consents"
      :key="consent.id"
      class="vibe64-problem-consent mb-2"
      :aria-labelledby="`${idPrefix}-${index}`"
      data-testid="vibe64-problem-consent"
    >
      <v-icon class="vibe64-problem-consent__icon" icon="$support" size="20" aria-hidden="true" />
      <div class="vibe64-problem-consent__text">
        <p :id="`${idPrefix}-${index}`" class="text-title-small">{{ consent.question }}</p>
        <p v-if="consent.reference" class="text-body-small vibe64-problem-consent__muted">
          About the problem raised as
          <a v-if="consent.link" :href="consent.link" rel="noopener noreferrer" target="_blank">{{ consent.reference }}</a>
          <template v-else>{{ consent.reference }}</template>.
        </p>
        <p v-if="errors[consent.id]" class="text-body-small vibe64-problem-consent__error" role="alert">{{ errors[consent.id] }}</p>
      </div>
      <div class="vibe64-problem-consent__actions">
        <v-btn
          v-pending="pending === `dismiss:${consent.id}`"
          size="small"
          variant="text"
          :disabled="Boolean(pending)"
          @click="run('dismiss', consent.id)"
        >
          Not now
        </v-btn>
        <v-btn
          v-pending="pending === `allow:${consent.id}`"
          size="small"
          color="primary"
          variant="flat"
          :disabled="Boolean(pending)"
          @click="run('allow', consent.id)"
        >
          Allow
        </v-btn>
      </div>
    </section>
    <!-- What the host said once the person allowed it, until they close it. -->
    <section
      v-for="answer in answers"
      :key="`answer:${answer.id}`"
      class="vibe64-problem-consent mb-2"
      role="status"
      data-testid="vibe64-problem-consent-answer"
    >
      <v-icon class="vibe64-problem-consent__icon" icon="$checkCircleFilled" size="20" aria-hidden="true" />
      <div class="vibe64-problem-consent__text">
        <p class="text-title-small">Allowed</p>
        <p v-if="answer.message" class="text-body-small">{{ answer.message }}</p>
      </div>
      <div class="vibe64-problem-consent__actions">
        <v-btn size="small" variant="text" @click="forget(answer.id)">Close</v-btn>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, reactive, ref, useId } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { readProblemConsents } from "@local/vibe64-terminals/shared/problemConsents";
import { VIBE64_SESSIONS_API_SUFFIX, VIBE64_SURFACE_ID, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";

// The questions a host asked about a problem raised in this session (shared/problemConsents.js), each a tonal card
// above the message box like the next step's: the question, then Not now and Allow, the one filled button. Allow tells
// the host and shows its words, or its refusal beside the card, which stays; Not now puts the card away and tells the
// host nothing. Only the signed-in person answers: the routes take who answers from their sign-in.
const props = defineProps({
  session: { type: Object, required: true },
  sessionsApiPath: { type: String, required: true }
});
const emit = defineEmits(["changed"]);
const idPrefix = `vibe64-problem-consent-${useId()}`;
// Each asking answered here, until the session's record drops it: the host asking the same question again later is a
// new asking, with its own time, and shows its card again.
const answered = reactive(new Set());
const asking = (consent) => `${consent.id}\n${consent.askedAt}`;
const consents = computed(() => readProblemConsents(props.session?.metadata).filter((consent) => !answered.has(asking(consent))));
// The host's words for each question the person allowed here.
const answers = ref([]);
// A refusal beside its card, until the person acts on it again.
const errors = reactive({});
// "allow:ID" or "dismiss:ID" while one is sent.
const pending = ref("");
let acting = "";

function command(placementSource, suffix, fallbackRunError) {
  return useCommand({
    access: "never", apiSuffix: VIBE64_SESSIONS_API_SUFFIX, placementSource, buildRawPayload: () => ({}),
    buildCommandOptions: () => ({
      method: "POST",
      path: vibe64SessionPath(props.sessionsApiPath, props.session.sessionId, `/problem-consents/${encodeURIComponent(acting)}${suffix}`)
    }),
    fallbackRunError, suppressSuccessMessage: true,
    ownershipFilter: ROUTE_VISIBILITY_PUBLIC, surfaceId: VIBE64_SURFACE_ID, writeMethod: "POST"
  });
}
const commands = {
  allow: command("vibe64.problem-report.consent.allow", "/allow", "Your answer could not be sent."),
  dismiss: command("vibe64.problem-report.consent.dismiss", "/dismiss", "The question could not be put away.")
};

async function run(kind, id) {
  const consent = consents.value.find((entry) => entry.id === id);
  if (pending.value || !consent) return;
  acting = id;
  pending.value = `${kind}:${id}`;
  delete errors[id];
  try {
    const answer = await commands[kind].run();
    answered.add(asking(consent));
    // A question asked again and allowed again replaces its earlier answer.
    if (kind === "allow") answers.value = [...answers.value.filter((entry) => entry.id !== id), { id, message: String(answer?.message || "") }];
    emit("changed");
  } catch (error) {
    errors[id] = String(error?.message || "The host could not take your answer.");
  } finally {
    pending.value = "";
    acting = "";
  }
}

function forget(id) {
  answers.value = answers.value.filter((answer) => answer.id !== id);
}
</script>

<style scoped>
.vibe64-problem-consent {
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

.vibe64-problem-consent__icon {
  color: rgb(var(--v-theme-primary));
  flex: 0 0 auto;
  margin-top: 2px;
}

.vibe64-problem-consent__text {
  flex: 1 1 14rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.vibe64-problem-consent__text p {
  margin: 0;
}

.vibe64-problem-consent__muted {
  color: rgb(var(--v-theme-on-surface-variant));
}

.vibe64-problem-consent__error {
  color: rgb(var(--v-theme-error));
}

.vibe64-problem-consent__actions {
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
