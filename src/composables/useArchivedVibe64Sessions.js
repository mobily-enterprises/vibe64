import { computed, proxyRefs, watch } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { usePagedCollection } from "@jskit-ai/http-web/client/composables/usePagedCollection";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { usePaths } from "@jskit-ai/shell-web/client/navigation/usePaths";
import { useRoute } from "vue-router";
import {
  VIBE64_ARCHIVED_SESSIONS_API_SUFFIX,
  VIBE64_SESSIONS_API_SUFFIX,
  VIBE64_SURFACE_ID,
  vibe64SessionPath,
  vibe64SessionQueryKey,
  vibe64SessionsQueryKey
} from "@/lib/vibe64SessionRequestConfig.js";
import {
  useVibe64ProjectSlug
} from "@/composables/useVibe64ProjectScope.js";
import {
  useArchivedVibe64ConversationHistory
} from "@/composables/useArchivedVibe64ConversationHistory.js";
import {
  enrichVibe64SessionForDisplay
} from "@/lib/vibe64SessionPanelModel.js";
import {
  isArchivedVibe64Session
} from "@/lib/vibe64SessionViewModel.js";
import {
  projectAppPath
} from "@/lib/vibe64ProjectScope.js";

const archivedVibe64SessionsEmits = ["loading-changed"];
// History lists the newest archived chats first, this many at a time; Show
// more reads the next page from where the list ends, so a read costs one page
// however long the archive grows.
const ARCHIVED_SESSIONS_PAGE_SIZE = 30;
const archivedAtFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short"
});
const archivedVibe64SessionsProps = {
  description: {
    default: "",
    type: String
  },
  emptyText: {
    default: "",
    type: String
  },
  emptyTitle: {
    default: "No sessions",
    type: String
  },
  showRefresh: {
    default: true,
    type: Boolean
  },
  title: {
    default: "",
    type: String
  }
};

function useArchivedVibe64Sessions(emit) {
  const paths = usePaths();
  const projectSlug = useVibe64ProjectSlug();
  const sessionsApiPath = computed(() => paths.api(VIBE64_ARCHIVED_SESSIONS_API_SUFFIX, {
    surface: VIBE64_SURFACE_ID
  }));

  // Each project's archive has its own key, so another project's list is never shown while this one's loads.
  const sessionPages = usePagedCollection({
    fallbackLoadError: "Archived sessions could not be loaded.",
    queryKey: computed(() => [
      ...vibe64SessionsQueryKey(
        VIBE64_SURFACE_ID,
        ROUTE_VISIBILITY_PUBLIC,
        projectSlug.value
      ),
      "archived"
    ]),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => getHttpWebClient().request(sessionsApiPath.value, {
      method: "GET",
      query: {
        sessionLimit: String(ARCHIVED_SESSIONS_PAGE_SIZE),
        sessionOffset: String(pageParam || 0)
      },
      signal
    }),
    getNextPageParam: (page) => page?.nextSessionOffset ?? null,
    selectItems: (page) => (Array.isArray(page?.sessions) ? page.sessions : []),
    // A chat archived meanwhile moves the older ones down a place: the one the
    // next page repeats is listed once.
    dedupeBy: (session) => session?.sessionId
  });
  const lastPage = computed(() => sessionPages.pages.value.at(-1) || null);

  const loading = computed(() => Boolean(sessionPages.isLoading.value));
  const error = computed(() => String(sessionPages.loadError.value || ""));
  const sessions = computed(() => sessionPages.items.value
    .map(enrichVibe64SessionForDisplay)
    .filter(isArchivedVibe64Session));

  watch(loading, (isLoading) => {
    emit("loading-changed", isLoading);
  }, {
    immediate: true
  });

  const sessionCount = computed(() => Number(lastPage.value?.sessionCount ?? sessions.value.length));
  const hasMore = computed(() => Boolean(sessionPages.hasMore.value));

  function showMore() {
    if (!hasMore.value || loading.value) return;
    sessionPages.loadMore();
  }

  return {
    unavailableSessions: computed(() => lastPage.value?.unavailableSessions || []),
    error,
    hasMore,
    loadSessions,
    loading,
    sessionCount,
    showMore,
    formatArchivedAt,
    sessionRoute,
    sessions
  };

  async function loadSessions() {
    await sessionPages.reload();
  }

  function sessionRoute(session = {}) {
    return archivedSessionDetailRoute({
      projectSlug: projectSlug.value,
      sessionId: session.sessionId
    });
  }
}

function useArchivedVibe64SessionDetail() {
  const route = useRoute();
  const paths = usePaths();
  const projectSlug = useVibe64ProjectSlug(route);
  const sessionId = computed(() => firstRouteParam(route.params.sessionId));
  const sessionsApiPath = computed(() => paths.api(VIBE64_SESSIONS_API_SUFFIX, {
    surface: VIBE64_SURFACE_ID
  }));
  const sessionPath = computed(() => sessionId.value
    ? vibe64SessionPath(sessionsApiPath.value, sessionId.value)
    : "");
  const sessionResource = useEndpointResource({
    enabled: computed(() => Boolean(sessionId.value)),
    fallbackLoadError: "Archived session could not be loaded.",
    path: sessionPath,
    queryKey: computed(() => [
      ...vibe64SessionQueryKey(
        VIBE64_SURFACE_ID,
        ROUTE_VISIBILITY_PUBLIC,
        projectSlug.value
      ),
      "archive-detail",
      sessionId.value
    ]),
    readQuery: computed(() => (projectSlug.value
      ? {
          projectSlug: projectSlug.value
        }
      : null)),
    requestRecoveryLabel: "Archived session"
  });
  const session = computed(() => {
    const payload = sessionResource.data.value;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    if (String(payload.sessionId || "").trim() !== sessionId.value) {
      return null;
    }
    const enrichedSession = enrichVibe64SessionForDisplay(payload);
    return isArchivedVibe64Session(enrichedSession) ? enrichedSession : null;
  });
  const sessionHistoryTo = computed(() => ({
    path: `${projectAppPath(projectSlug.value)}/dashboard/history`
  }));
  const conversationLog = proxyRefs(useArchivedVibe64ConversationHistory({
    active: computed(() => Boolean(session.value)),
    projectSlug,
    session,
    sessionsApiPath
  }));

  return {
    conversationLog,
    error: computed(() => String(sessionResource.loadError.value || "")),
    loading: computed(() => Boolean(sessionResource.isLoading.value || sessionResource.isInitialLoading?.value)),
    reload: sessionResource.reload,
    session,
    sessionHistoryTo,
    sessionId,
    sessionsApiPath,
    projectSlug
  };
}

function formatArchivedAt(value = "") {
  const date = new Date(String(value || ""));
  return Number.isNaN(date.getTime()) ? "time unavailable" : archivedAtFormatter.format(date);
}

function archivedSessionDetailRoute({
  projectSlug = "",
  sessionId = ""
} = {}) {
  return {
    path: `${projectAppPath(projectSlug)}/dashboard/history/${encodeURIComponent(String(sessionId || "").trim())}`
  };
}

function firstRouteParam(value) {
  return String(Array.isArray(value) ? value[0] : value || "").trim();
}

function metadataValue(session = {}, name = "") {
  return String(session.metadata?.[name] || "").trim();
}

function archiveFactRows(session = {}) {
  return [
    {
      icon: "$forkRight",
      label: "Branch",
      value: session.branch || metadataValue(session, "source_recovery_branch")
    },
    {
      icon: "$commit",
      label: "Head",
      value: metadataValue(session, "source_recovery_head") || metadataValue(session, "base_commit")
    },
    {
      icon: "$description",
      label: "Saved patch",
      value: metadataValue(session, "source_recovery_patch_artifact") || "No saved patch"
    },
    {
      icon: "$description",
      label: "Untracked files",
      value: metadataValue(session, "source_recovery_untracked_artifact") || "No saved untracked archive"
    }
  ].filter((row) => row.value);
}

export {
  archiveFactRows,
  archivedSessionDetailRoute,
  archivedVibe64SessionsEmits,
  archivedVibe64SessionsProps,
  useArchivedVibe64Sessions,
  useArchivedVibe64SessionDetail
};
