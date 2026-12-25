<script setup>
// One page beside the chat, as Preview shows an app: a sandboxed frame on a
// short-lived viewing link, with its star, Open in new tab, its kept versions,
// how its refresh stands (a failed one keeps the version shown, with its log),
// and archive or restore. A page opened from the Starred menu shows at once:
// its title from the starred list and the viewing link the menu asked for.
// It opens the page again when the project announces a change to it and when
// the live connection comes back, since it may have missed one meanwhile; the
// frame loads again only for a new version, so what the person typed into the
// page survives a reconnect.
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { createHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { pageAppPath } from "../shared/pageLinks.js";
import { VIBE64_PAGES_CHANGED_EVENT, pagesChangedPayloadMatches } from "../shared/pagesChanged.js";
import { pageLinkAnswers } from "./pageLinkAnswers.js";
import { starredPageSummary, takePreparedPageView, usePageViewTheme } from "./pageStars.js";
import { archivePage, openPageView, pageTime, refreshState, restorePage, restorePageVersion } from "./pagesRequests.js";
import Vibe64PageRefreshLog from "./Vibe64PageRefreshLog.vue";
import Vibe64PageStarButton from "./Vibe64PageStarButton.vue";

// The page's frame may run its own scripts and forms, never as Vibe64.
const PAGE_SANDBOX = "allow-scripts allow-forms allow-modals";
// A viewing link lapses after 15 minutes without a request: asking for it every 5 keeps it for as long as the page is
// open, and a link that has lapsed anyway (a computer that slept) is replaced at once, not found out by the page.
const LINK_KEEP_MS = 5 * 60 * 1000;

const props = defineProps({
  pagesPath: { type: String, required: true },
  pageId: { type: String, required: true },
  projectSlug: { type: String, required: true }
});

const themeName = usePageViewTheme();
const page = ref(null);
const viewPath = ref("");
const error = ref("");
const busy = ref(false);
const frameKey = ref(0);
const logOpen = ref(false);
// Only the latest opening shows its answer: an older one that arrives later is dropped.
let opening = 0;
// The page (project, id and theme) and version the frame shows.
let framed = { view: "", version: 0 };

const versions = computed(() => [...(page.value?.versions || [])].reverse());
const refresh = computed(() => page.value?.archived ? null : page.value?.refresh || null);

// What is already known of the page while its viewing link is on its way.
function knownPage() {
  return starredPageSummary(props.projectSlug, props.pageId)
    || pageLinkAnswers[pageAppPath(props.projectSlug, props.pageId)]?.page
    || null;
}

// The frame loads again only for another page, version or theme, or when the
// person asks; otherwise it keeps its link, which serves the current version.
function show(answer, view, reload) {
  page.value = answer.page;
  error.value = "";
  if (viewPath.value && framed.view === view && framed.version === answer.page.version && !reload) return;
  framed = { view, version: answer.page.version };
  viewPath.value = answer.viewPath;
  frameKey.value += 1;
}

async function open({ reload = false } = {}) {
  if (!props.projectSlug || !props.pageId) return;
  const asked = ++opening;
  const theme = themeName.value;
  const view = `${props.projectSlug}/${props.pageId}/${theme}`;
  const prepared = takePreparedPageView(props.projectSlug, props.pageId, theme);
  if (prepared?.answer) {
    show(prepared.answer, view, reload);
    return;
  }
  if (page.value?.id !== props.pageId) {
    page.value = knownPage();
    viewPath.value = "";
  }
  const fresh = () => openPageView(props.projectSlug, props.pageId, theme);
  try {
    const answer = await (prepared ? prepared.promise.catch(fresh) : fresh());
    if (asked === opening) show(answer, view, reload);
  } catch (cause) {
    if (asked !== opening) return;
    // A frame already showing this page stays, with the error above it.
    if (framed.view !== view) viewPath.value = "";
    error.value = cause?.message || "The page could not open.";
  }
}

// A new tab gets its own viewing link; it opens blank first so the browser
// allows it, then leaves no way back to this window.
async function openInNewTab() {
  const tab = window.open("", "_blank");
  if (!tab) {
    error.value = "The browser blocked the new tab. Allow pop-ups for Vibe64 and try again.";
    return;
  }
  tab.opener = null;
  try {
    const answer = await openPageView(props.projectSlug, props.pageId, themeName.value);
    tab.location.href = answer.viewPath;
  } catch (cause) {
    tab.close();
    error.value = cause?.message || "The page could not open.";
  }
}

async function change(operation) {
  busy.value = true;
  try {
    page.value = (await operation()).page;
    error.value = "";
    await open();
  } catch (cause) {
    error.value = cause?.message || "The page could not change.";
  } finally {
    busy.value = false;
  }
}

// Keeps the open page's link alive, and opens the page again when the link has already ended. A request that fails
// for the network's sake says nothing about the link, so the next time asks again. The link is the server's own
// address, outside any project, so it goes through a plain client of the app's server: the page's client would
// scope it to the project the page shows, where no link is served.
const linkClient = createHttpWebClient();
const closing = new AbortController();
async function keepLink() {
  if (!viewPath.value) return;
  const asked = viewPath.value;
  const ended = await linkClient.request(asked, { cache: "no-store", response: "file", signal: closing.signal })
    .then(() => false, (failure) => failure.status === 404);
  if (ended && viewPath.value === asked) await open({ reload: true });
}
const keeping = setInterval(keepLink, LINK_KEEP_MS);
onBeforeUnmount(() => {
  clearInterval(keeping);
  closing.abort();
});

// Opening starts in setup, so a link asked for ahead is in the first render.
void open();
watch(() => [props.projectSlug, props.pageId, themeName.value], () => open());
useRealtimeEvent({
  event: VIBE64_PAGES_CHANGED_EVENT,
  matches: ({ payload }) => pagesChangedPayloadMatches(payload, props.projectSlug, props.pageId),
  onEvent: () => open()
});
useRealtimeEvent({ event: "connect", onEvent: () => open() });
</script>

<template>
  <section class="vibe64-page-viewer" data-test="page-viewer" :data-page-id="pageId">
    <header class="vibe64-page-viewer__toolbar">
      <v-btn prepend-icon="$fileCopy" :to="pagesPath" color="primary" rounded="pill" variant="text">All pages</v-btn>
      <div class="vibe64-page-viewer__heading">
        <h2 class="vibe64-page-viewer__title text-title-medium" data-test="page-viewer-title">{{ page?.title || "Page" }}</h2>
        <span v-if="page" class="vibe64-page-viewer__meta text-body-small">
          Version {{ page.version }} · updated {{ pageTime(page.updatedAt) }}<template v-if="page.updatedBy?.name"> by {{ page.updatedBy.name }}</template>
        </span>
        <span
          v-if="refresh"
          class="vibe64-page-viewer__meta text-body-small"
          :class="{ 'vibe64-page-viewer__refresh-alert': refreshState(refresh).alert }"
          data-test="page-viewer-refresh"
        >
          {{ refresh.schedule }} · {{ refreshState(refresh).text }} ·
          <button type="button" class="vibe64-page-viewer__log" @click="logOpen = true">Log</button>
        </span>
      </div>
      <Vibe64PageStarButton v-if="page && !page.archived" :page="page" :project-slug="projectSlug" />
      <v-chip v-if="page?.archived" size="small" variant="tonal" data-test="page-viewer-archived">Archived</v-chip>
      <div class="vibe64-page-viewer__actions">
        <v-btn icon="$refresh" aria-label="Reload page" title="Reload" variant="text" @click="open({ reload: true })" />
        <v-menu v-if="versions.length > 1" location="bottom end">
          <template #activator="{ props: menuProps }">
            <v-btn v-bind="menuProps" :disabled="busy" prepend-icon="$history" variant="text" data-test="page-versions">Versions</v-btn>
          </template>
          <v-list density="compact" min-width="260">
            <v-list-subheader>Kept versions</v-list-subheader>
            <v-list-item
              v-for="version in versions"
              :key="version.number"
              :subtitle="`${pageTime(version.createdAt)}${version.createdBy?.name ? ` · ${version.createdBy.name}` : ''}`"
              :title="`Version ${version.number}${version.restoredFrom ? `, back from ${version.restoredFrom}` : ''}${version.number === page.version ? ' (shown)' : ''}`"
            >
              <template v-if="version.number !== page.version && !page.archived" #append>
                <v-btn size="small" variant="text" :data-test="`page-version-restore-${version.number}`" @click="change(() => restorePageVersion(projectSlug, pageId, version.number))">
                  Bring back
                </v-btn>
              </template>
            </v-list-item>
          </v-list>
        </v-menu>
        <v-btn
          v-if="page && !page.archived"
          :disabled="busy"
          prepend-icon="$archive"
          variant="text"
          @click="change(() => archivePage(projectSlug, pageId))"
        >
          Archive
        </v-btn>
        <v-btn
          v-if="page?.archived"
          :disabled="busy"
          prepend-icon="$unarchive"
          variant="text"
          @click="change(() => restorePage(projectSlug, pageId))"
        >
          Restore
        </v-btn>
        <v-btn :disabled="!page" prepend-icon="$openInNew" variant="tonal" data-test="page-open-new-tab" @click="openInNewTab">
          Open in new tab
        </v-btn>
      </div>
    </header>
    <v-alert v-if="error" density="compact" type="error" variant="tonal" role="alert">{{ error }}</v-alert>
    <Vibe64PageRefreshLog :page="logOpen ? page : null" :project-slug="projectSlug" @close="logOpen = false" />
    <div class="vibe64-page-viewer__frame-box" :aria-busy="!viewPath && !error ? 'true' : 'false'">
      <v-skeleton-loader
        v-if="!viewPath && !error"
        aria-label="Loading page"
        class="vibe64-page-viewer__loading"
        data-test="page-viewer-loading"
        role="status"
        type="image"
      />
      <iframe
        v-if="viewPath"
        :key="frameKey"
        class="vibe64-page-viewer__frame"
        data-test="page-viewer-frame"
        referrerpolicy="no-referrer"
        :sandbox="PAGE_SANDBOX"
        :src="viewPath"
        :title="page?.title || 'Page'"
      />
    </div>
  </section>
</template>

<style scoped>
.vibe64-page-viewer {
  display: grid;
  gap: 0.5rem;
  grid-template-rows: auto auto minmax(0, 1fr);
  height: 100%;
  min-height: 0;
  min-width: 0;
  width: 100%;
}

.vibe64-page-viewer__toolbar {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 0.75rem;
  min-width: 0;
}

.vibe64-page-viewer__heading {
  display: grid;
  flex: 1 1 12rem;
  min-width: 0;
}

.vibe64-page-viewer__title {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vibe64-page-viewer__meta {
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}

.vibe64-page-viewer__refresh-alert {
  color: rgb(var(--v-theme-error));
}

.vibe64-page-viewer__log {
  background: none;
  border: 0;
  color: rgb(var(--v-theme-primary));
  cursor: pointer;
  font: inherit;
  padding: 0;
  text-decoration: underline;
}

.vibe64-page-viewer__actions {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

/* The frame box matches Preview's: a rounded surface the page fills, down to the bottom of the pane. */
.vibe64-page-viewer__frame-box {
  background: rgb(var(--v-theme-surface));
  border: 1px solid rgb(var(--v-theme-outline-variant));
  border-radius: 12px;
  height: max(24rem, calc(100dvh - 10rem));
  overflow: hidden;
}

.vibe64-page-viewer__loading {
  height: 100%;
}

.vibe64-page-viewer__loading :deep(.v-skeleton-loader__image) {
  height: 100%;
}

.vibe64-page-viewer__frame {
  border: 0;
  display: block;
  height: 100%;
  width: 100%;
}
</style>
