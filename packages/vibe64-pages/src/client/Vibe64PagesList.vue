<script setup>
// A project's pages, Current and Archived: open one beside the chat, star it
// (your starred pages come first), see and steer its refreshes, archive or
// restore it, and delete it once archived. It reads the list again when the
// project announces a page change and when the live connection comes back.
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { pageAppPath } from "../shared/pageLinks.js";
import { VIBE64_PAGES_CHANGED_EVENT, pagesChangedPayloadMatches } from "../shared/pagesChanged.js";
import { usePageStars } from "./pageStars.js";
import { archivePage, changeRefresh, deletePage, listPages, pageTime, refreshState, restorePage } from "./pagesRequests.js";
import Vibe64PageRefreshLog from "./Vibe64PageRefreshLog.vue";
import Vibe64PageStarButton from "./Vibe64PageStarButton.vue";

// While a refresh runs, the list looks again this often to show how it ended.
const RUNNING_RELOAD_MS = 5000;

const props = defineProps({
  projectSlug: { type: String, required: true }
});

const router = useRouter();
const pages = ref([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref("");
const tab = ref("current");
const busyPageId = ref("");
const deleting = ref(null);
const logPage = ref(null);
const stars = usePageStars(() => props.projectSlug);
let reloadTimer = null;
// Only the latest read shows its answer: an older one that arrives later is dropped.
let reading = 0;

const current = computed(() => {
  const pagesNow = pages.value.filter((page) => !page.archived);
  return [...pagesNow.filter((page) => stars.isStarred(page.id)), ...pagesNow.filter((page) => !stars.isStarred(page.id))];
});
const archived = computed(() => pages.value.filter((page) => page.archived));
const shown = computed(() => tab.value === "archived" ? archived.value : current.value);

async function refresh() {
  if (!props.projectSlug) return;
  const asked = ++reading;
  loading.value = true;
  void stars.refresh();
  try {
    const answer = await listPages(props.projectSlug);
    if (asked !== reading) return;
    pages.value = answer.pages || [];
    error.value = "";
    loaded.value = true;
  } catch (cause) {
    if (asked !== reading) return;
    error.value = cause?.message || "The pages could not load.";
  } finally {
    if (asked === reading) {
      loading.value = false;
      clearTimeout(reloadTimer);
      if (pages.value.some((page) => page.refresh?.running)) reloadTimer = setTimeout(refresh, RUNNING_RELOAD_MS);
    }
  }
}

async function change(page, operation) {
  busyPageId.value = page.id;
  try {
    await operation(props.projectSlug, page.id);
    error.value = "";
    await refresh();
  } catch (cause) {
    error.value = cause?.message || "The page could not change.";
  } finally {
    busyPageId.value = "";
  }
}

async function confirmDelete() {
  const page = deleting.value;
  deleting.value = null;
  if (page) await change(page, deletePage);
}

onMounted(refresh);
// A read still on its way when the list closes is dropped, so it schedules no more.
onBeforeUnmount(() => {
  reading += 1;
  clearTimeout(reloadTimer);
});
watch(() => props.projectSlug, refresh);
useRealtimeEvent({
  event: VIBE64_PAGES_CHANGED_EVENT,
  matches: ({ payload }) => pagesChangedPayloadMatches(payload, props.projectSlug),
  onEvent: refresh
});
useRealtimeEvent({ event: "connect", onEvent: refresh });
</script>

<template>
  <section class="vibe64-pages-list" data-test="pages-list">
    <div class="vibe64-pages-list__toolbar">
      <v-tabs v-model="tab" color="primary" density="compact" aria-label="Current and archived pages">
        <v-tab value="current" data-test="pages-tab-current">Current<template v-if="loaded"> ({{ current.length }})</template></v-tab>
        <v-tab value="archived" data-test="pages-tab-archived">Archived<template v-if="loaded"> ({{ archived.length }})</template></v-tab>
      </v-tabs>
      <v-btn icon="$refresh" :loading="loading" aria-label="Refresh pages" title="Refresh" variant="text" @click="refresh" />
    </div>
    <v-alert v-if="error" density="compact" type="error" variant="tonal" role="alert">{{ error }}</v-alert>
    <v-skeleton-loader v-if="!loaded && !error" type="table-row@3" data-test="pages-loading" />
    <p v-else-if="loaded && !shown.length" class="vibe64-pages-list__empty text-body-medium" data-test="pages-empty">
      <template v-if="tab === 'archived'">No archived pages.</template>
      <template v-else>
        No pages yet. Ask the AI in the chat to make one, for example:
        “Make a page summarising this project that my team can open.”
      </template>
    </p>
    <v-table v-else-if="shown.length" density="comfortable" class="vibe64-pages-list__table">
      <thead>
        <tr>
          <th scope="col">Page</th>
          <th scope="col">Refreshes</th>
          <th scope="col"><span class="v-sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="page in shown" :key="page.id" :data-page-id="page.id">
          <td class="vibe64-pages-list__page">
            <div class="vibe64-pages-list__page-row">
              <Vibe64PageStarButton v-if="!page.archived" :page="page" :project-slug="projectSlug" />
              <div class="vibe64-pages-list__page-copy">
                <router-link class="vibe64-pages-list__title" :to="pageAppPath(projectSlug, page.id)">{{ page.title }}</router-link>
                <span class="vibe64-pages-list__meta text-body-small">
                  Made by {{ page.createdBy?.name || page.createdBy?.id || "—" }} · updated {{ pageTime(page.updatedAt) }}
                </span>
              </div>
            </div>
          </td>
          <td class="vibe64-pages-list__refresh" :class="{ 'vibe64-pages-list__refresh--none': !page.refresh }" data-test="page-refresh">
            <template v-if="page.refresh">
              <span class="vibe64-pages-list__refresh-schedule">
                {{ page.refresh.schedule }}<template v-if="page.refresh.kind === 'prompt'"> · AI</template>
              </span>
              <span
                class="vibe64-pages-list__meta text-body-small"
                :class="{ 'vibe64-pages-list__refresh-alert': !page.archived && refreshState(page.refresh).alert }"
                data-test="page-refresh-state"
              >
                {{ page.archived ? "Stopped while archived" : refreshState(page.refresh).text }}
              </span>
              <div class="vibe64-pages-list__refresh-actions">
                <v-btn v-if="page.refresh.running" size="small" variant="text" @click="change(page, changeRefresh('cancel'))">
                  Cancel
                </v-btn>
                <template v-else-if="!page.archived">
                  <v-btn :disabled="Boolean(busyPageId)" size="small" variant="text" @click="change(page, changeRefresh('run'))">
                    Refresh now
                  </v-btn>
                  <v-btn
                    :disabled="Boolean(busyPageId)"
                    size="small"
                    variant="text"
                    @click="change(page, changeRefresh(page.refresh.paused ? 'resume' : 'pause'))"
                  >
                    {{ page.refresh.paused ? "Resume" : "Pause" }}
                  </v-btn>
                </template>
                <v-btn size="small" variant="text" @click="logPage = page">Log</v-btn>
              </div>
            </template>
            <span v-else class="on-surface-variant" title="This page has no refresh schedule">—</span>
          </td>
          <td class="vibe64-pages-list__row-actions">
            <div class="vibe64-pages-list__actions">
              <v-btn prepend-icon="$openInBrowser" size="small" variant="text" @click="router.push(pageAppPath(projectSlug, page.id))">
                Open
              </v-btn>
              <v-btn
                v-if="!page.archived"
                :disabled="Boolean(busyPageId)"
                :loading="busyPageId === page.id"
                prepend-icon="$archive"
                size="small"
                variant="text"
                @click="change(page, archivePage)"
              >
                Archive
              </v-btn>
              <template v-else>
                <v-btn
                  :disabled="Boolean(busyPageId)"
                  :loading="busyPageId === page.id"
                  prepend-icon="$unarchive"
                  size="small"
                  variant="text"
                  @click="change(page, restorePage)"
                >
                  Restore
                </v-btn>
                <v-btn
                  :disabled="Boolean(busyPageId)"
                  prepend-icon="$delete"
                  color="error"
                  size="small"
                  variant="text"
                  @click="deleting = page"
                >
                  Delete
                </v-btn>
              </template>
            </div>
          </td>
        </tr>
      </tbody>
    </v-table>
    <Vibe64PageRefreshLog :page="logPage" :project-slug="projectSlug" @close="logPage = null" />
    <v-dialog :model-value="Boolean(deleting)" max-width="440" @update:model-value="!$event && (deleting = null)">
      <v-card v-if="deleting" title="Delete this page?">
        <v-card-text>
          “{{ deleting.title }}” and all its kept versions will be deleted for everyone in the project. This cannot be undone.
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="deleting = null">Cancel</v-btn>
          <v-btn color="error" variant="flat" data-test="pages-delete-confirm" @click="confirmDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </section>
</template>

<style scoped>
.vibe64-pages-list {
  container-type: inline-size;
  display: grid;
  gap: 0.75rem;
  min-width: 0;
}

.vibe64-pages-list__toolbar {
  align-items: center;
  display: flex;
  gap: 0.5rem;
  justify-content: space-between;
}

.vibe64-pages-list__empty {
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
  margin: 0.5rem 0;
}

.vibe64-pages-list__table {
  overflow-x: auto;
}

.vibe64-pages-list__page {
  min-width: 10rem;
  padding-block: 0.5rem;
}

.vibe64-pages-list__page-row {
  align-items: center;
  display: flex;
  gap: 0.25rem;
  margin-inline-start: -0.5rem;
}

.vibe64-pages-list__page-copy {
  min-width: 0;
}

.vibe64-pages-list__title {
  display: block;
  font-weight: 500;
  overflow-wrap: break-word;
}

.vibe64-pages-list__meta {
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
  display: block;
}

.vibe64-pages-list__refresh {
  min-width: 9rem;
  padding-block: 0.5rem;
}

.vibe64-pages-list__refresh-schedule {
  display: block;
}

.vibe64-pages-list__refresh-alert {
  color: rgb(var(--v-theme-error));
}

.vibe64-pages-list__refresh-actions {
  display: flex;
  flex-wrap: wrap;
  margin-inline-start: -0.5rem;
}

/* Beside the chat the pane is narrow: the actions wrap rather than push the table sideways. */
.vibe64-pages-list__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  justify-content: flex-end;
}

/* On a phone, or in a narrow pane, a page's refresh takes its own line under its title and actions. */
@container (max-width: 599px) {
  .vibe64-pages-list__table thead {
    display: none;
  }

  .vibe64-pages-list__table tbody tr {
    border-bottom: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
    display: grid;
    grid-template-areas: "page actions" "refresh refresh";
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .vibe64-pages-list__table tbody td {
    border-bottom: 0 !important;
    height: auto !important;
  }

  .vibe64-pages-list__page {
    grid-area: page;
    min-width: 0;
  }

  .vibe64-pages-list__refresh {
    grid-area: refresh;
    min-width: 0;
    padding-block-start: 0;
  }

  .vibe64-pages-list__refresh--none {
    display: none;
  }

  .vibe64-pages-list__row-actions {
    align-self: center;
    grid-area: actions;
  }
}
</style>
