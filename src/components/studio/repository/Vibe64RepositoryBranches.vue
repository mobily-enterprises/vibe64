<template>
  <section class="vibe64-branches">
    <Vibe64DashboardPageHeader
      :description="description"
      icon="$accountTree"
      title="Branches"
    />

    <v-text-field
      v-model="search"
      class="vibe64-branches__search"
      clearable
      density="comfortable"
      hide-details
      label="Search branches"
      prepend-inner-icon="$search"
      variant="outlined"
    />

    <v-alert v-if="broughtIn" closable type="success" variant="tonal" @click:close="broughtIn = ''">
      {{ broughtIn }}
    </v-alert>

    <v-skeleton-loader v-if="overview.isInitialLoading.value" type="list-item-three-line@3" />
    <v-alert v-else-if="overview.loadError.value" type="error" variant="tonal">
      {{ overview.loadError.value }}
      <template #append>
        <v-btn variant="text" @click="overview.reload()">Try again</v-btn>
      </template>
    </v-alert>
    <p v-else-if="!overview.items.value.length" class="vibe64-branches__empty text-body-medium">
      {{ searchAsked ? `No branch matches “${searchAsked}”.` : `The repository has no branch but ${base}.` }}
    </p>
    <v-list v-else class="vibe64-branches__list" lines="three" rounded="lg">
      <v-list-item
        v-for="branch in overview.items.value"
        :key="branch.name"
        :aria-label="`Open branch ${branch.name}`"
        append-icon="$chevronRight"
        @click="openBranch(branch)"
      >
        <v-list-item-title class="vibe64-branches__name">
          <span>{{ branch.name }}</span>
          <v-chip v-if="branch.ahead" color="primary" label size="x-small" variant="tonal">
            {{ countWords(branch.ahead, "ahead") }}
          </v-chip>
          <v-chip v-if="branch.behind" label size="x-small" variant="outlined">
            {{ countWords(branch.behind, "behind") }}
          </v-chip>
        </v-list-item-title>
        <v-list-item-subtitle>
          <span class="vibe64-branches__subject">{{ branch.subject || "No commit message" }}</span>
          <span>{{ branch.author || "Unknown author" }} · {{ formatVersionDate(branch.committedAt) }}</span>
        </v-list-item-subtitle>
      </v-list-item>
    </v-list>
    <p v-if="listHint" class="vibe64-branches__hint text-body-small">{{ listHint }}</p>
    <v-btn
      v-if="overview.hasMore.value"
      class="vibe64-branches__more"
      :loading="overview.isLoadingMore.value"
      variant="text"
      @click="overview.loadMore()"
    >
      Load more branches
    </v-btn>

    <v-dialog v-model="detailOpen" :aria-labelledby="detailTitleId" max-width="48rem" scrollable>
      <v-card v-if="selected" class="vibe64-branches__detail" rounded="xl">
        <v-card-title class="vibe64-branches__detail-title">
          <span class="vibe64-branches__detail-copy">
            <strong :id="detailTitleId" class="text-title-large">{{ selected.name }}</strong>
            <small class="text-body-small">{{ aheadBehindWords(selected) }}</small>
          </span>
          <v-btn aria-label="Close branch" icon="$close" title="Close" variant="text" @click="detailOpen = false" />
        </v-card-title>
        <v-card-text class="vibe64-branches__detail-body">
          <v-skeleton-loader v-if="compare.isInitialLoading.value" type="list-item-two-line@3" />
          <v-alert v-else-if="compare.loadError.value" type="error" variant="tonal">
            {{ compare.loadError.value }}
            <template #append>
              <v-btn variant="text" @click="compare.reload()">Try again</v-btn>
            </template>
          </v-alert>
          <template v-else-if="compared">
            <h3 class="text-title-small">Commits {{ base }} lacks</h3>
            <p v-if="!compared.commits.length" class="text-body-medium">None: {{ base }} has every commit of this branch.</p>
            <ol v-else class="vibe64-branches__commits" aria-label="Commits">
              <li v-for="commit in compared.commits" :key="commit.commit">
                <strong>{{ commit.subject || "No commit message" }}</strong>
                <span>{{ commit.author || "Unknown author" }} · {{ formatVersionDate(commit.committedAt) }} · <code>{{ commit.shortCommit }}</code></span>
              </li>
            </ol>
            <p v-if="compared.commitsTruncated" class="text-body-small">Showing the newest {{ compared.commits.length }} commits.</p>
            <h3 class="text-title-small">Files it changes</h3>
            <p v-if="!compared.files.length" class="text-body-medium">No file differs.</p>
            <ul v-else class="vibe64-branches__files" aria-label="Files">
              <li v-for="file in compared.files" :key="file.path">
                <v-chip label size="x-small" variant="outlined">{{ FILE_STATUS[file.status] || file.status }}</v-chip>
                <code>{{ file.previousPath ? `${file.previousPath} → ${file.path}` : file.path }}</code>
              </li>
            </ul>
            <p v-if="compared.filesTruncated" class="text-body-small">Showing the first {{ compared.files.length }} files.</p>
          </template>
          <v-alert v-if="bringInRefusal" class="mt-3" type="error" variant="tonal">{{ bringInRefusal }}</v-alert>
        </v-card-text>
        <v-card-actions v-if="bringInShown" class="vibe64-branches__detail-actions">
          <p v-if="bringInWaitReason" :id="bringInWaitId" class="vibe64-branches__wait text-body-small">{{ bringInWaitReason }}</p>
          <!-- A disabled button shows no tooltip, so its wrapper carries the title. -->
          <span :title="bringInWaitReason || undefined">
            <v-btn
              v-pending="bringingIn"
              :aria-describedby="bringInWaitReason ? bringInWaitId : undefined"
              color="primary"
              :disabled="!bringInReady"
              prepend-icon="$merge"
              variant="flat"
              @click="bringIn"
            >
              {{ bringingIn ? "Bringing in…" : `Bring ${selected.name} into this session` }}
            </v-btn>
          </span>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </section>
</template>

<script setup>
// The project's branches, read only: each one's last commit, author and date, and how far it is ahead of and behind
// the open session's branch (the project's branch with none open), searched and paged on the server. A branch opens
// to its own commits and the files it changes; with a session open, one that has commits the session lacks can be
// brought in, through the session's Update.
import { computed, onBeforeUnmount, ref, useId, watch } from "vue";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { usePagedCollection } from "@jskit-ai/http-web/client/composables/usePagedCollection";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import Vibe64DashboardPageHeader from "@/components/studio/Vibe64DashboardPageHeader.vue";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { formatVersionDate } from "@/lib/vibe64RepositoryVersionLabels.js";
import { VIBE64_SESSIONS_API_SUFFIX, vibe64RepositoryApiPath } from "@/lib/vibe64SessionRequestConfig.js";

const props = defineProps({
  dashboardContext: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionToolPane.js").Vibe64DashboardContext>} */ (Object)
  }
});

const BRANCH_PAGE = 20;
const TYPING_PAUSE_MS = 300;
const FILE_STATUS = Object.freeze({ A: "Added", D: "Deleted", M: "Modified", R: "Renamed", C: "Copied", T: "Type changed" });

const search = ref("");
const searchAsked = ref("");
const selected = ref(null);
const detailOpen = ref(false);
const bringingIn = ref(false);
const bringInRefusal = ref("");
const broughtIn = ref("");
let searchTimer;

const projectContext = computed(() => props.dashboardContext.projectContext || {});
const sessionOpen = computed(() => Boolean(props.dashboardContext.sessionId));
// The open session's branch, which every branch is compared with; the project's branch while none is open. Until the
// session's work has loaded, its record names the branch it was created on, or the one it started from.
const sessionBranch = computed(() => {
  if (!sessionOpen.value) return "";
  const metadata = props.dashboardContext.session?.metadata || {};
  return String(props.dashboardContext.workState?.destination?.branch || metadata.repository_branch || metadata.base_branch || "").trim();
});
const apiPath = (suffix) => scopedDevelopmentApiUrl(
  `${vibe64RepositoryApiPath(`/api${VIBE64_SESSIONS_API_SUFFIX}`)}/branches/${suffix}`, projectContext.value.slug);
const overviewPath = computed(() => apiPath("overview"));
const comparePath = computed(() => apiPath("compare"));

const overview = usePagedCollection({
  queryKey: computed(() => ["vibe64.branches.overview", overviewPath.value, sessionBranch.value, searchAsked.value]),
  // With a session open, its record names the branch to compare with: read once it has loaded.
  enabled: computed(() => Boolean(projectContext.value.slug) && (!sessionOpen.value || Boolean(props.dashboardContext.session))),
  initialPageParam: 0,
  queryFn: ({ pageParam, signal }) => getHttpWebClient().request(`${overviewPath.value}?${new URLSearchParams({
    limit: String(BRANCH_PAGE),
    offset: String(pageParam || 0),
    ...(sessionBranch.value ? { base: sessionBranch.value } : {}),
    ...(searchAsked.value ? { search: searchAsked.value } : {})
  })}`, { signal }),
  getNextPageParam: (page) => page?.nextOffset ?? null,
  selectItems: (page) => page?.branches || [],
  fallbackLoadError: "Repository branches could not load."
});
const firstPage = computed(() => overview.pages.value[0] || null);
const base = computed(() => firstPage.value?.base || sessionBranch.value || projectContext.value.repository?.defaultBranch || "main");
const description = computed(() => sessionOpen.value
  ? `Every branch of the repository compared with ${base.value}, this session’s branch. Open one to see its commits and files.`
  : `Every branch of the repository compared with ${base.value}. Open one to see its commits and files.`);
const listHint = computed(() => {
  const total = firstPage.value?.total;
  const shown = overview.items.value.length;
  return Number.isSafeInteger(total) && total > shown ? `Showing ${shown} of ${total.toLocaleString()} branches.` : "";
});

const compare = useEndpointResource({
  path: comparePath,
  queryKey: computed(() => ["vibe64.branches.compare", comparePath.value, base.value, selected.value?.name || ""]),
  readQuery: computed(() => ({ branch: selected.value?.name || "", base: base.value })),
  enabled: computed(() => detailOpen.value && Boolean(selected.value?.name)),
  queryOptions: { retry: false },
  fallbackLoadError: "This branch could not be compared."
});
const compared = computed(() => compare.data.value?.branch === selected.value?.name ? compare.data.value : null);

// Bring in, with a session open (whose context carries its Update), a branch that has commits the session lacks.
const bringInShown = computed(() => sessionOpen.value && Number(selected.value?.ahead) > 0);
const bringInReady = computed(() => !bringingIn.value && !props.dashboardContext.sourceOperationsSuspended);
// Why Bring in waits, said on the screen: a disabled button never shows its tooltip.
const bringInWaitReason = computed(() => !bringingIn.value && props.dashboardContext.sourceOperationsSuspended
  ? "Wait for the session’s current repository operation to finish."
  : "");
const detailTitleId = `vibe64-branch-detail-${useId()}`;
const bringInWaitId = `vibe64-branch-bring-in-wait-${useId()}`;

function countWords(count, side) {
  return `${count.toLocaleString()} ${count === 1 ? "commit" : "commits"} ${side}`;
}
function aheadBehindWords(branch) {
  const parts = [];
  if (branch.ahead) parts.push(`${countWords(branch.ahead, "ahead of")} ${base.value}`);
  if (branch.behind) parts.push(`${countWords(branch.behind, "behind")} ${base.value}`);
  return parts.length ? parts.join(", ") : `Level with ${base.value}`;
}
function openBranch(branch) {
  selected.value = branch;
  bringInRefusal.value = "";
  detailOpen.value = true;
}
async function bringIn() {
  const branch = selected.value?.name;
  if (!branch || !bringInShown.value || !bringInReady.value) return;
  bringingIn.value = true;
  bringInRefusal.value = "";
  try {
    const result = await props.dashboardContext.requestUpdateWork({ fromBranch: branch });
    // False: the Update did not finish here (no session selected, or the person left it before its task ended).
    if (result === false || result?.ok === false) {
      bringInRefusal.value = `${branch} was not brought in: the session's Update did not finish here.`;
      return;
    }
    // A bring-in records the merge commit it made; with none, the session already had every commit of the branch.
    broughtIn.value = result?.broughtIn && !result.broughtIn.mergeCommit
      ? `This session already has ${branch}: nothing was brought in.`
      : `Brought ${branch} into this session. Save takes the merge to ${base.value}.`;
    detailOpen.value = false;
    await overview.reload();
  } catch (error) {
    // A conflict shows in the session's chat with its review; its words say so here too.
    bringInRefusal.value = String(error?.message || "").trim() || "This branch could not be brought in.";
  } finally {
    bringingIn.value = false;
  }
}

watch(search, (value) => {
  clearTimeout(searchTimer);
  const words = String(value || "").trim().slice(0, 255);
  searchTimer = setTimeout(() => { searchAsked.value = words; }, TYPING_PAUSE_MS);
});
onBeforeUnmount(() => {
  clearTimeout(searchTimer);
});
</script>

<style scoped>
.vibe64-branches {
  display: grid;
  gap: 0.75rem;
  margin-inline: auto;
  max-width: 68rem;
  min-width: 0;
  width: 100%;
}

.vibe64-branches__list {
  border: 1px solid rgb(var(--v-theme-outline-variant));
  padding-block: 0;
}

.vibe64-branches__name {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  overflow-wrap: anywhere;
  white-space: normal;
}

.vibe64-branches__subject {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vibe64-branches__empty,
.vibe64-branches__hint {
  color: rgba(var(--v-theme-on-surface), 0.66);
  margin: 0;
}

.vibe64-branches__more {
  justify-self: center;
}

.vibe64-branches__detail {
  border: 1px solid rgb(var(--v-theme-outline-variant));
}

.vibe64-branches__detail-title {
  align-items: center;
  display: flex;
  gap: 0.5rem;
  justify-content: space-between;
  padding: 1rem 1.25rem 0.75rem;
}

.vibe64-branches__detail-copy {
  display: grid;
  gap: 0.15rem;
  min-width: 0;
  overflow-wrap: anywhere;
  white-space: normal;
}

.vibe64-branches__detail-body {
  display: grid;
  gap: 0.5rem;
  padding: 0.25rem 1.25rem 1rem !important;
}

.vibe64-branches__commits,
.vibe64-branches__files {
  display: grid;
  gap: 0.5rem;
  list-style: none;
  margin: 0;
  padding: 0;
}

.vibe64-branches__commits li {
  display: grid;
  gap: 0.1rem;
  overflow-wrap: anywhere;
}

.vibe64-branches__commits span {
  color: rgba(var(--v-theme-on-surface), 0.66);
  font-size: 0.8125rem;
}

.vibe64-branches__files li {
  align-items: center;
  display: flex;
  gap: 0.5rem;
  overflow-wrap: anywhere;
}

.vibe64-branches__detail-actions {
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  flex-wrap: wrap;
  justify-content: flex-end;
  padding: 0.75rem 1.25rem;
}

.vibe64-branches__wait {
  color: rgb(var(--v-theme-on-surface-variant));
  flex: 1 1 14rem;
  margin: 0;
}

@media (max-width: 600px) {
  .vibe64-branches__detail-title,
  .vibe64-branches__detail-body,
  .vibe64-branches__detail-actions {
    padding-inline: 1rem !important;
  }
}
</style>
