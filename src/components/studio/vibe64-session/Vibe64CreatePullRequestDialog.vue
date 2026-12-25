<script setup>
import { computed, ref, watch } from "vue";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import { vibe64SessionDisplayTitle, vibe64SessionPullRequest } from "@/lib/vibe64SessionViewModel.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import { vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { GITHUB_BODY_MAX_LENGTH, githubProjectRepositoryName } from "@/lib/vibe64GithubProject.js";
import { createPullRequestFollowed } from "@/lib/vibe64PullRequestCreate.js";
import { pageRandomUUID } from "@local/vibe64-core/shared/pageRandomUUID";

const props = defineProps({
  modelValue: Boolean,
  dashboardContext: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionToolPane.js").Vibe64DashboardContext>} */ (Object)
  }
});
const emit = defineEmits(["update:modelValue", "created"]);
const title = ref("");
const body = ref("");
const draft = ref(true);
const pending = ref(false);
// The destination the dialog shows, which Create sends for the server to check against its own: the session's
// destination when the dialog opens, or the first one read while it is open (Create waits until then). One that changes
// after it was shown is not taken, as in Save's dialog: the server refuses the stale review.
const destinationReview = ref(null);
const feedback = useUiFeedback({ source: "vibe64.pullRequests.create" });
const session = computed(() => props.dashboardContext.session || {});
const source = computed(() => vibe64SessionPullRequest(session.value));
const repository = computed(() => githubProjectRepositoryName(props.dashboardContext.projectContext));
const branch = computed(() => {
  if (source.value?.headBranch) return source.value.headBranch;
  const destination = destinationReview.value;
  if (destination?.mode === "github" && destination.branch !== props.dashboardContext.projectContext?.repository?.defaultBranch) {
    return destination.branch;
  }
  return `vibe64/pr-${props.dashboardContext.sessionId}`;
});
const base = computed(() => source.value?.baseBranch || props.dashboardContext.projectContext?.repository?.defaultBranch || "");
const path = computed(() => vibe64SessionPath(
  readRefOrGetterValue(props.dashboardContext.sessionsApiPath),
  props.dashboardContext.sessionId,
  "/pull-request"
));
const resource = useEndpointResource({ path, queryKey: computed(() => ["vibe64.createPullRequest", path.value]), enabled: false });
watch(() => [props.modelValue, props.dashboardContext.workState?.destination], ([open, destination]) => {
  if (!open) destinationReview.value = null;
  else if (!destinationReview.value && destination) destinationReview.value = { ...destination };
}, { immediate: true });
watch(() => props.dashboardContext.sessionId, () => {
  title.value = source.value?.title || vibe64SessionDisplayTitle(session.value);
  body.value = source.value?.body || "";
  draft.value = true;
}, { immediate: true });
const checkingStatus = ref(false);
// The same check the session header's Save offers, for a destination not read yet.
async function checkRepositoryStatus() {
  if (checkingStatus.value) return;
  checkingStatus.value = true;
  try {
    await props.dashboardContext.sessionToolbar.refreshRepositoryState(props.dashboardContext.sessionId);
  } finally { checkingStatus.value = false; }
}
async function submit() {
  if (pending.value || !title.value.trim()) return;
  pending.value = true;
  try {
    // One request id per Create: its repeats, while the server answers that it is creating or after a lost answer,
    // join that creation and never start one.
    const request = { title: title.value.trim(), body: body.value, draft: draft.value, destinationReview: destinationReview.value,
      requestId: pageRandomUUID() };
    const result = await createPullRequestFollowed(repeat => resource.save(repeat ? { ...request, repeat } : request,
      { method: "POST" }));
    feedback.success("Pull request created. Future commits update its source branch.");
    emit("created", result.pullRequest);
    emit("update:modelValue", false);
    // readable-check: allow optional-call - optional operation: the session panel's empty-state Dashboard context has no session work to refresh
    void props.dashboardContext.refreshSessionWork?.();
  } catch (error) {
    feedback.error(error, "The pull request could not be confirmed. Retry to check GitHub and continue.");
  } finally { pending.value = false; }
}
</script>

<template>
  <v-dialog :model-value="modelValue" aria-label="Create pull request" max-width="38rem" scrollable :persistent="pending" @update:model-value="emit('update:modelValue', $event)">
    <v-card rounded="xl">
      <div class="d-flex align-center justify-space-between ga-2 pa-5 pb-2">
        <div class="d-flex align-center ga-3"><v-icon icon="$callMerge" color="primary" /><h2 class="text-title-large">Create pull request</h2></div>
        <v-btn icon="$close" size="48" variant="text" aria-label="Close pull request dialog" :disabled="pending" @click="emit('update:modelValue', false)" />
      </div>
      <v-card-text class="d-flex flex-column ga-3">
        <v-sheet color="surface-light" rounded="lg" class="pa-3 pr-destination">
          <div class="text-label-large">{{ repository }}</div>
          <div class="text-body-medium mt-1">{{ branch }} → {{ base }}</div>
          <p class="text-body-small on-surface-variant mt-2 mb-0">The base branch stays unchanged.</p>
        </v-sheet>
        <p class="text-body-small ma-0">Save open file edits first.</p>
        <div v-if="!destinationReview" class="d-flex align-center flex-wrap ga-2" role="status">
          <span class="text-body-medium">The repository status has not been read yet, and a pull request needs it.</span>
          <v-btn
            :aria-busy="checkingStatus ? 'true' : undefined" :disabled="checkingStatus || dashboardContext.sourceOperationsSuspended"
            size="small" variant="tonal" @click="checkRepositoryStatus"
          >
            {{ checkingStatus ? "Checking…" : "Check repository status" }}
          </v-btn>
        </div>
        <p v-if="dashboardContext.sourceOperationsSuspended" role="status" class="text-body-medium ma-0">
          Wait for the session renewal to finish before creating a pull request.
        </p>
        <v-text-field v-model="title" label="Title" variant="outlined" maxlength="256" :disabled="pending" hide-details />
        <v-textarea
          v-model="body" label="Description" placeholder="What changed, and how did you check it?" variant="outlined"
          rows="3" auto-grow :maxlength="GITHUB_BODY_MAX_LENGTH" :disabled="pending" hide-details
        />
        <v-switch v-model="draft" color="primary" label="Create as draft" :disabled="pending" hide-details />
        <details class="pr-details text-body-small">
          <summary class="py-3">What gets pushed</summary>
          <p>All saved file changes are committed and pushed to the PR branch. Database data and chat history are separate. GitHub automation may run; this does not publish to staging or deploy to production.</p>
        </details>
        <p v-if="pending" role="status" class="text-body-small ma-0">
          Saving this session's work and creating the pull request on GitHub. A large change can take a few minutes.
        </p>
      </v-card-text>
      <v-card-actions class="pa-5 pt-2">
        <v-spacer />
        <v-btn variant="text" :disabled="pending" @click="emit('update:modelValue', false)">Cancel</v-btn>
        <v-btn
          color="primary" variant="flat" rounded="pill" :disabled="pending || !title.trim() || !destinationReview || dashboardContext.sourceOperationsSuspended"
          :aria-busy="pending" @click="submit"
        >
          {{ pending ? 'Creating…' : draft ? 'Create draft PR' : 'Create pull request' }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
<style scoped>
.pr-destination { overflow-wrap: anywhere; }
.pr-details summary { min-height: 48px; cursor: pointer; }
</style>
