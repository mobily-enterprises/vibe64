<script setup>
import Vibe64DestinationButton from "./Vibe64DestinationButton.vue";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useQueryClient } from "@tanstack/vue-query";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { LongTextPreviewBlocks } from "@jskit-ai/assistant-core/client/conversation";
import { parseLongTextReviewBlocks } from "@jskit-ai/assistant-core/shared/conversation";
import Vibe64AssistantSessionDialog from "@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue";
import Vibe64CreatePullRequestDialog from "@/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue";
import { projectAppPath, projectSlugFromRoute } from "@/lib/vibe64ProjectScope.js";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { focusCreatedVibe64SessionTab } from "@/lib/vibe64SessionFocus.js";
import { vibe64SessionPullRequest } from "@/lib/vibe64SessionViewModel.js";
import { githubProjectAvailable, githubProjectRepositoryName } from "@/lib/vibe64GithubProject.js";
import GithubBrowserTabs from "./GithubBrowserTabs.vue";
import GithubPullRequestActions from "./GithubPullRequestActions.vue";
import { useRouteQueryNavigation } from "@/composables/useRouteQueryNavigation.js";

const props = defineProps({
  dashboardContext: {
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionToolPane.js").Vibe64DashboardContext>} */ (Object),
    required: true
  }
});
const route = useRoute();
const router = useRouter();
const { navigate } = useRouteQueryNavigation();
const queryClient = useQueryClient();
const projectSlug = computed(() => projectSlugFromRoute(route));
const repository = computed(() => githubProjectRepositoryName(props.dashboardContext.projectContext));
const available = computed(() => githubProjectAvailable(props.dashboardContext.projectContext));
const active = computed(() => available.value && props.dashboardContext.active !== false);
const number = computed(() => /^\d+$/u.test(String(route.query.pr || "")) ? String(route.query.pr) : "");
const state = computed(() => ["open", "closed", "merged", "all"].includes(route.query.prState) ? route.query.prState : "open");
const search = ref(String(route.query.prSearch || ""));
watch(() => route.query.prSearch, (value) => { search.value = String(value || ""); });
const basePath = computed(() => scopedDevelopmentApiUrl("/api/vibe64/pull-requests", projectSlug.value));
const listQuery = computed(() => ({ state: state.value, search: String(route.query.prSearch || ""),
  ...(route.query.prCursor ? { cursor: route.query.prCursor } : {}) }));
const list = useEndpointResource({
  path: basePath, readQuery: listQuery,
  queryKey: computed(() => ["vibe64.pullRequests", basePath.value, listQuery.value]),
  enabled: computed(() => active.value && !number.value), queryOptions: { retry: false },
  fallbackLoadError: "Pull requests could not load."
});
const detail = useEndpointResource({
  path: computed(() => `${basePath.value}/${number.value}`),
  queryKey: computed(() => ["vibe64.pullRequest", basePath.value, number.value]),
  enabled: computed(() => active.value && Boolean(number.value)), queryOptions: { retry: false },
  fallbackLoadError: "This pull request could not load."
});
const resource = computed(() => number.value ? detail : list);
const pr = computed(() => detail.data.value?.pullRequest);
const description = computed(() => parseLongTextReviewBlocks(pr.value?.body || ""));
const assistantDialog = ref(false);
const createDialog = ref(false);
const selectedSource = computed(() => vibe64SessionPullRequest(props.dashboardContext.session));
const createAvailable = computed(() => Boolean(props.dashboardContext.sessionId) && !selectedSource.value?.number);
const toolbar = computed(() => ({
  ...props.dashboardContext.sessionToolbar,
  repositoryBranchSelectionDisabled: true,
  createSession: (selection, options = {}) => props.dashboardContext.sessionToolbar.createSession(selection, {
    ...options,
    pullRequestNumber: Number(number.value)
  })
}));
watch(() => route.query.createPullRequest, (value) => {
  if (value && createAvailable.value) {
    createDialog.value = true;
  }
}, { immediate: true });

function filter(nextState = state.value) {
  return navigate({ prState: nextState, prSearch: String(search.value || "").trim() || undefined, prCursor: undefined, pr: undefined });
}
// A closed or merged list, or a search, can be empty while the repository has pull requests; Open and All empty means none yet.
const filtered = computed(() => state.value === "closed" || state.value === "merged" || Boolean(String(route.query.prSearch || "").trim()));
const total = computed(() => list.data.value?.total || 0);
function clearFilters() {
  search.value = "";
  return filter("open");
}
function status(item) {
  if (item.state === "MERGED") return "Merged";
  if (item.state === "CLOSED") return "Closed";
  return item.isDraft ? "Draft" : "Open";
}
function color(item) {
  if (item.state === "MERGED") return "primary";
  if (item.state === "CLOSED") return "error";
  return item.isDraft ? undefined : "success";
}
function icon(item) {
  if (item.state === "MERGED") return "$merge";
  return item.state === "CLOSED" ? "$cancelOutline" : "$callMerge";
}
function date(value) {
  return value ? new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
}
async function created(response) {
  if (!response?.sessionId) return;
  await router.push(projectAppPath(projectSlug.value, '/dashboard/changes'));
  void focusCreatedVibe64SessionTab(response.sessionId);
}
async function published(source) {
  await list.reload();
  await navigate({ pr: String(source.number), createPullRequest: undefined });
  await detail.reload();
}
async function actionFinished({ apiPath }) {
  await queryClient.invalidateQueries({ queryKey: ["vibe64.pullRequests", apiPath.replace(/\/\d+$/u, "")] });
  if (apiPath !== `${basePath.value}/${number.value}`) return;
  await detail.reload();
  // readable-check: allow optional-call - optional operation: the Dashboard without an open session has no session work to refresh
  void props.dashboardContext.refreshSessionWork?.();
}
</script>

<template>
  <section class="pull-requests d-flex flex-column ga-2">
    <div class="d-flex align-center flex-wrap ga-2">
      <Vibe64DestinationButton
        :place="available && number ? 'pull-request-list' : 'dashboard'"
        :to="available && number ? undefined : projectAppPath(projectSlug, '/dashboard/env')"
        @click="available && number && navigate({ pr: undefined })"
      />
      <v-spacer />
      <v-btn
        v-if="available" prepend-icon="$refresh" variant="text" size="small" :disabled="resource.isFetching.value"
        @click="resource.reload()"
      >
        {{ resource.isFetching.value ? 'Refreshing…' : 'Refresh' }}
      </v-btn>
      <v-btn
        v-if="available && createAvailable" color="primary" variant="tonal" rounded="pill" size="small" prepend-icon="$add"
        :disabled="dashboardContext.sourceOperationsSuspended" @click="createDialog = true"
      >
        Create from session
      </v-btn>
    </div>
    <v-alert v-if="!available" type="info" variant="tonal">Pull requests are available only for GitHub projects.</v-alert>
    <template v-else>
      <GithubBrowserTabs />
      <form v-if="!number" class="d-flex flex-wrap align-center ga-3" @submit.prevent="filter()">
        <v-btn-toggle
          :model-value="state" mandatory divided rounded="pill" color="primary" variant="outlined"
          aria-label="Pull request state" @update:model-value="filter($event)"
        >
          <v-btn v-for="value in ['open', 'closed', 'merged', 'all']" :key="value" :value="value">{{ value[0].toUpperCase() + value.slice(1) }}</v-btn>
        </v-btn-toggle>
        <v-text-field
          v-model="search" class="pull-requests__search" label="Search pull requests" prepend-inner-icon="$search"
          variant="outlined" rounded="pill" hide-details maxlength="200" clearable @keydown.enter.prevent="filter()" @click:clear="search = ''; filter()"
        >
          <template #append-inner><v-btn icon="$arrowForward" variant="text" size="48" aria-label="Search pull requests" @click="filter()" /></template>
        </v-text-field>
      </form>
      <v-sheet v-if="resource.isInitialLoading.value" rounded="xl" color="surface-container-low" class="pa-4" aria-label="Loading pull requests" aria-busy="true">
        <v-skeleton-loader v-for="index in 4" :key="index" :type="number ? 'paragraph' : 'list-item-two-line'" />
      </v-sheet>
      <v-alert v-else-if="resource.loadError.value" type="error" variant="tonal" rounded="lg">
        {{ resource.loadError.value }}
        <template #append><v-btn variant="text" @click="resource.reload()">Retry</v-btn></template>
      </v-alert>
      <template v-else-if="!number">
        <div class="d-flex justify-space-between px-2 text-label-large on-surface-variant">
          <span>{{ total }} {{ total === 1 ? 'pull request' : 'pull requests' }}</span><span>Recently updated</span>
        </div>
        <v-list v-if="list.data.value?.pullRequests?.length" class="pa-0" density="compact" rounded="xl" border slim aria-label="GitHub pull requests">
          <template v-for="(item, index) in list.data.value.pullRequests" :key="item.number">
            <v-divider v-if="index" />
            <v-list-item class="py-2" :active="false" :to="{ query: { ...$route.query, pr: String(item.number) } }">
              <template #prepend><v-icon :icon="icon(item)" :color="color(item)" /></template>
              <v-list-item-title class="text-title-medium text-wrap">{{ item.title }}</v-list-item-title>
              <div class="d-flex flex-wrap ga-2 text-body-small on-surface-variant mt-1">
                <span>#{{ item.number }} · {{ status(item) }} · {{ item.author?.login || 'Deleted user' }} · {{ date(item.updatedAt) }}</span>
                <span class="pull-requests__branch">{{ item.headRefName }} → {{ item.baseRefName }}</span>
              </div>
            </v-list-item>
          </template>
        </v-list>
        <v-sheet v-else-if="filtered" rounded="xl" color="surface-light" class="pa-8 text-center" data-test="pull-requests-nothing-matches">
          <v-icon icon="$callMerge" size="40" class="mb-3" />
          <h2 class="text-title-large mb-2">Nothing matches</h2>
          <p class="text-body-medium on-surface-variant mb-3">No pull requests match this search or state.</p>
          <v-btn variant="tonal" rounded="pill" data-test="pull-requests-clear-filters" @click="clearFilters">Clear filters</v-btn>
        </v-sheet>
        <v-sheet v-else rounded="xl" color="surface-light" class="pa-8 text-center" data-test="pull-requests-first-use">
          <v-icon icon="$callMerge" size="40" class="mb-3" />
          <h2 class="text-title-large mb-2">{{ state === 'all' ? 'No pull requests yet' : 'No open pull requests' }}</h2>
          <p class="text-body-medium on-surface-variant mb-3">Turn your session into a pull request to see it here.</p>
          <v-btn
            v-if="createAvailable" color="primary" variant="tonal" rounded="pill" data-test="pull-requests-create"
            :disabled="dashboardContext.sourceOperationsSuspended" @click="createDialog = true"
          >
            Create from session
          </v-btn>
        </v-sheet>
        <div class="d-flex justify-end ga-2">
          <v-btn v-if="$route.query.prCursor" variant="text" @click="navigate({ prCursor: undefined })">First page</v-btn>
          <v-btn
            v-if="list.data.value?.pageInfo?.hasNextPage" variant="tonal" append-icon="$arrowForward"
            @click="navigate({ prCursor: list.data.value.pageInfo.endCursor })"
          >
            Next page
          </v-btn>
        </div>
      </template>
      <template v-else-if="pr">
        <div class="px-2">
          <div class="d-flex align-center flex-wrap ga-2 mb-3">
            <v-chip :color="color(pr)" :prepend-icon="icon(pr)" variant="tonal">{{ status(pr) }}</v-chip>
            <span class="text-body-medium on-surface-variant">#{{ pr.number }} · {{ pr.author?.login || 'Deleted user' }}</span>
          </div>
          <h2 class="text-headline-small mb-3">{{ pr.title }}</h2>
          <div class="d-flex flex-wrap ga-3 text-body-small on-surface-variant">
            <span>{{ pr.changedFiles }} {{ pr.changedFiles === 1 ? 'file' : 'files' }} changed</span><span class="text-success">+{{ pr.additions }}</span><span class="text-error">−{{ pr.deletions }}</span>
          </div>
        </div>
        <v-sheet rounded="xl" color="surface-light" class="pa-5 d-flex flex-column ga-4">
          <div class="d-flex align-start ga-3">
            <v-icon icon="$forkRight" color="primary" class="mt-1" />
            <div class="pull-requests__branch">
              <div class="text-label-large">Session source · Save destination</div>
              <div class="text-body-medium mt-1">{{ pr.headRepository?.nameWithOwner || 'Deleted repository' }}:{{ pr.headRefName }}</div>
              <div class="text-body-small on-surface-variant mt-1">Proposed into {{ repository }}:{{ pr.baseRefName }}</div>
            </div>
          </div>
          <p v-if="pr.state === 'OPEN'" class="text-body-medium ma-0">Open an isolated session with this PR’s changes and description. Save pushes further work to its source branch.</p>
          <p v-if="pr.state === 'OPEN' && pr.unavailableReason" class="text-body-medium ma-0">{{ pr.unavailableReason }}</p>
          <p v-else-if="pr.state === 'OPEN' && !toolbar.canCreateSession" class="text-body-medium ma-0">{{ toolbar.createSessionTitle }}</p>
          <div class="d-flex flex-wrap ga-2">
            <v-btn
              v-if="pr.state === 'OPEN'" color="primary" rounded="pill" prepend-icon="$callMerge"
              :disabled="Boolean(pr.unavailableReason) || !toolbar.canCreateSession || toolbar.createSessionRunning"
              @click="assistantDialog = true"
            >
              Open as session
            </v-btn>
            <v-btn :href="pr.url" target="_blank" rel="noopener noreferrer" variant="text" append-icon="$openInNew">View on GitHub</v-btn>
          </div>
        </v-sheet>
        <GithubPullRequestActions
          :pull-request="pr" :api-path="`${basePath}/${number}`"
          :disabled="detail.isFetching.value" @changed="actionFinished"
        />
        <v-sheet rounded="xl" color="surface-container-low" class="pa-5 pull-requests__description">
          <h3 class="text-title-medium mb-4">Description</h3>
          <LongTextPreviewBlocks v-if="pr.body" :blocks="description" />
          <p v-else class="text-body-medium on-surface-variant ma-0">No description provided.</p>
        </v-sheet>
      </template>
    </template>
    <Vibe64AssistantSessionDialog v-if="available && assistantDialog" v-model="assistantDialog" :toolbar="toolbar" @created="created" />
    <Vibe64CreatePullRequestDialog v-if="available" v-model="createDialog" :dashboard-context="dashboardContext" @created="published" />
  </section>
</template>

<style scoped>
.pull-requests { width: 100%; min-width: 0; padding-bottom: 1rem; }
.pull-requests__search { flex: 1 1 16rem; min-width: 0; }
.pull-requests__branch, .pull-requests__description { min-width: 0; overflow-wrap: anywhere; }
.pull-requests__description { overflow: auto; }
</style>
