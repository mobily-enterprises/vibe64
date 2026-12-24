import { computed, inject, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter } from "vue-router";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { useQueryClient } from "@tanstack/vue-query";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { followMediaQuery } from "@/lib/browser.js";
import { vibe64RealtimePayloadFromCurrentTab } from "@/lib/vibe64BrowserTabOrigin.js";
import { VIBE64_COLLEAGUE_LAYOUT_KEY, VIBE64_UNSENT_CHATS_KEY } from "@/lib/vibe64AssistantHost.js";
import { invalidateGithubIssueQueries, invalidateGithubProjectQueries } from "@/lib/vibe64GithubProject.js";
import { normalizeRoutePath, routePathContainsSection } from "@/lib/routeActiveState.js";
import { vibe64SessionToolIdFromDashboardPath } from "@/lib/vibe64SessionToolDefinitions.js";
import { pageFromAppPath } from "@local/vibe64-pages/shared";
import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { followHeldRequest } from "@/lib/vibe64HeldRequest.js";
import { refetchEndpointResource } from "@/lib/vibe64EndpointResourceRefetch.js";
import { PROJECT_RUNTIME_IDLE_TIMEOUT_REASON } from "@local/vibe64-terminals/shared/projectRuntimeDormancy";
import { VIBE64_PROJECT_REOPEN_KEY } from "@/lib/vibe64ProjectReopen.js";
import {
  useVibe64ProjectsResource
} from "@/composables/useVibe64ProjectsResource.js";
import {
  projectAppPath,
  projectListPath,
  projectSlugFromRoute
} from "@/lib/vibe64ProjectScope.js";
import {
  scopedDevelopmentApiUrl
} from "@/lib/studioUrls.js";
import {
  VIBE64_SURFACE_ID,
  vibe64ProjectSetupQueryKey
} from "@/lib/vibe64SessionRequestConfig.js";
import {
  VIBE64_PROJECT_CHANGED_EVENT
} from "@/lib/studioGateApi.js";
import { isPracticeProjectSlug, projectDisplayName } from "@/lib/vibe64PracticeProjectName.js";
import { useVibe64Learning } from "@/composables/useVibe64Learning.js";
import { lessonShownIn, withoutLesson } from "@/lib/vibe64Learning.js";
import {
  vibe64SessionDebugError,
  vibe64SessionDebugLog
} from "@/lib/vibe64SessionDebugLog.js";

const HOME_SHELL_CLASS = "studio-home-shell-active";
const PREVIEW_TOOLBAR_HOST_ID = "studio-home-shell-preview-toolbar";
// The selected session's recording indicator: in the header whenever a
// project is open, whichever pane or chat layout is showing. A phone's header
// has no room for it beside the pane controls, so there it is a strip below
// the header instead.
const USAGE_RECORDING_HOST_ID = "studio-home-shell-usage-recording";
const USAGE_RECORDING_STRIP_HOST_ID = "studio-home-shell-usage-recording-strip";
const PHONE_BAR_MEDIA_QUERY = "(max-width: 600px)";
const PROJECT_RUNTIME_OPEN_API_PATH = "/api/vibe64/project-runtime/open";
const PROJECT_OPEN_NOT_WORDED = "The project could not be opened. Try again.";
const PROJECT_IDLE_CLOSED_NOTICE = "Idle cleanup closed this project. Your chat is kept: sending your message, or Reopen, opens the project again.";
const PROJECT_OPEN_LOST_CONTACT = "Vibe64 could not be reached to open this project. Check your connection and try again.";
// An open that arrives while idle cleanup closes the project waits for that Close, which can outlast the hosted
// edge's minute: the server answers opening while it waits, and the same open is repeated until its outcome, after an
// answer that never came back too. The command shows only that outcome.
const PROJECT_OPEN_CLIENT = Object.freeze({
  request: (path, options) => followHeldRequest(() => getHttpWebClient().request(path, options), {
    heldAs: "opening",
    lostContact: PROJECT_OPEN_LOST_CONTACT,
    notWorded: PROJECT_OPEN_NOT_WORDED
  })
});
// The project panes the header's Preview | Dash switch chooses between. Learn
// mode's lesson is not one of them: it is its own on/off flag (the Lesson
// toggle beside the switch, ?lesson=1), a sheet covering whichever of these
// is selected, which stays mounted under it. A lesson without a practice
// project is the lesson alone: no switch.
const PROJECT_PANES = Object.freeze({
  preview: Object.freeze({ id: "preview", label: "Preview", name: "Preview", icon: "$webAsset" }),
  dashboard: Object.freeze({ id: "dashboard", label: "Dash", name: "Dashboard", icon: "$dashboard" })
});

// A practice project is named by its lesson (the current lesson, or the read
// lesson when it owns this project), never by its training-<id> slug.
function projectHeaderTitle(slug = "", { mode = null, lesson = null } = {}) {
  // No slug: Learn mode without a practice project (/app/learning).
  if (!slug) return "No project selected";
  return projectDisplayName({ slug }, mode?.practiceSlug === slug ? { lessonTitle: mode.lessonTitle, lessonCode: mode.lessonCode }
    : lesson?.practiceProjectSlug === slug ? { lessonTitle: lesson.title, lessonCode: lesson.code } : {});
}

function projectPaneTabs({ projectSlug = "", lesson = false } = {}) {
  const { preview, dashboard } = PROJECT_PANES;
  return !projectSlug && lesson ? [] : [preview, dashboard];
}

// The phone's "next pane" pill: the pane after the selected one, in tab order.
function nextProjectPane(tabs = [], pane = "") {
  const index = tabs.findIndex(tab => tab.id === pane);
  const next = tabs[(index + 1) % tabs.length] || null;
  return next && { ariaLabel: `Go to ${next.name.toLowerCase()}`, icon: next.icon, label: next.label, name: next.name, pane: next.id };
}

function useVibe64AppPage() {
  const route = useRoute();
  const router = useRouter();
  const pageError = ref("");
  // Idle cleanup closed the project while one of its chats held words not yet
  // delivered, so the page stayed.
  const projectClosedNotice = ref("");
  const unsentChats = new Set();
  provide(VIBE64_UNSENT_CHATS_KEY, unsentChats);
  const chatCollapsed = ref(false);
  const mobilePaneLayout = ref(false);
  const phoneBar = ref(false);
  const projectPaneNavigationReadySlug = ref("");
  const lastDashboardRoute = ref(null);
  let stopMediaQueries = [];
  const projectSlug = computed(() => projectSlugFromRoute(route));
  const queryClient = useQueryClient();
  const feedback = useShellWebErrorRuntime();
  const projectOpenRevision = ref(0);
  const projectOpenKey = computed(() => `${projectSlug.value}:${projectOpenRevision.value}`);
  const openedProjectKey = ref("");
  const projectOpenFailure = ref(null);
  const projectRuntimeReady = computed(() => !projectSlug.value || openedProjectKey.value === projectOpenKey.value);
  const projectRuntimeError = computed(() => projectOpenFailure.value?.key === projectOpenKey.value
    ? projectOpenFailure.value.message : "");
  let attemptedProjectOpenKey = "";
  // Coming back to the project (see catchUpProjectRuntime): the connection dropped since the last connect, a return
  // that came while the tab was hidden and is caught up when it is shown, and the catch-up under way, which a second
  // return joins.
  let realtimeDisconnected = false;
  let projectReturnOwed = false;
  let projectRuntimeCatchUp = null;
  const projectSelection = useVibe64ProjectsResource({
    // No project open (a lesson without a practice project): nothing to read.
    enabled: computed(() => Boolean(projectSlug.value)),
    fallbackLoadError: "Project selection could not load.",
    projectSlug,
    requestRecoveryLabel: "Project selection"
  });
  const openProjectRuntimeCommand = useCommand({
    access: "never",
    apiSuffix: "/vibe64/project-runtime/open",
    client: PROJECT_OPEN_CLIENT,
    buildCommandOptions: (_payload, { context }) => ({
      method: "POST",
      path: scopedDevelopmentApiUrl(PROJECT_RUNTIME_OPEN_API_PATH, context?.projectSlug)
    }),
    buildRawPayload: (_model, { context }) => ({
      reason: String(context?.reason || "project-open")
    }),
    clearOnRouteChange: false,
    fallbackRunError: "Project runtime could not be marked open.",
    messages: {
      error: "Project runtime could not be marked open."
    },
    ownershipFilter: ROUTE_VISIBILITY_PUBLIC,
    placementSource: "vibe64.project-runtime.open",
    suppressSuccessMessage: true,
    surfaceId: VIBE64_SURFACE_ID,
    writeMethod: "POST"
  });
  const projectReopening = computed(() => openProjectRuntimeCommand.isRunning);
  // Whatever the page shows (a closed project's Preview) reopens the project as the page's closed notice does, on
  // every host whose project page uses this composable.
  provide(VIBE64_PROJECT_REOPEN_KEY, { reopen: reopenProject, reopening: projectReopening });
  const projectLoadError = projectSelection.loadError;
  const projects = projectSelection.projects;
  const learning = useVibe64Learning();
  const projectTitle = computed(() => projectHeaderTitle(projectSlug.value, {
    mode: learning.mode, lesson: learning.lesson.value
  }));
  const developmentBasePath = computed(() => projectAppPath(projectSlug.value));
  const dashboardBasePath = computed(() => `${developmentBasePath.value}/dashboard`);
  const dashboardRouteActive = computed(() => routePathContainsSection(route.path, dashboardBasePath.value) &&
    normalizeRoutePath(route.path) !== normalizeRoutePath(dashboardBasePath.value));
  // Learn mode's current lesson has a Lesson sheet: over a practice project's
  // Preview or Dash while its flag is on (?lesson=1, the Lesson toggle); the
  // whole area without a project.
  const lessonPaneAvailable = computed(() => Boolean(learning.learnMode && learning.lessonAttemptId));
  const lessonShown = computed(() => lessonPaneAvailable.value && (!projectSlug.value || lessonShownIn(route.query)));
  // Without a project the panes are empty and switch in place; the pane and
  // the dashboard section live in the address, so Learn mode's place keeps them.
  const emptyPane = computed(() => route.query?.pane === "dashboard" ? "dashboard" : "preview");
  const emptySection = computed(() => typeof route.query?.section === "string" ? route.query.section : "");
  const projectPane = computed(() => !projectSlug.value ? emptyPane.value
    : dashboardRouteActive.value ? "dashboard" : "preview");
  const projectTabs = computed(() => projectPaneTabs({ projectSlug: projectSlug.value, lesson: lessonPaneAvailable.value }));
  // A lesson without a practice project has no coding session, so no chat column.
  const chatColumnVisible = computed(() => Boolean(projectSlug.value) || !lessonPaneAvailable.value);
  // Learn lists only the current lesson's practice project, beside Courses.
  const learnMode = computed(() => learning.learnMode);
  const switcherProjects = computed(() => {
    const open = openProjectSwitcherProjects(projects.value);
    return learnMode.value ? open.filter(project => project.slug === learning.mode?.practiceSlug) : open;
  });
  const chatToggleIcon = computed(() => {
    if (mobilePaneLayout.value) {
      return chatCollapsed.value ? "$chevronLeft" : "$chevronRight";
    }
    return chatCollapsed.value ? "$chevronRight" : "$chevronLeft";
  });
  const chatToggleTitle = computed(() => {
    if (mobilePaneLayout.value) {
      return chatCollapsed.value ? "Show chat" : "Show project";
    }
    return chatCollapsed.value ? "Show chat" : "Collapse chat";
  });
  const mobileProjectAction = computed(() => nextProjectPane(projectTabs.value, projectPane.value));
  const projectPaneNavigationVisible = computed(() => projectTabs.value.length > 1 &&
    (!projectSlug.value || projectPaneNavigationReadySlug.value === projectSlug.value));
  const mobileProjectActionVisible = computed(() => projectPaneNavigationVisible.value && mobilePaneLayout.value &&
    (chatCollapsed.value || !chatColumnVisible.value));
  const mobilePaneSwipeEnabled = computed(() => projectPaneNavigationVisible.value && mobilePaneLayout.value &&
    chatColumnVisible.value);
  const projectVisible = computed(() => !mobilePaneLayout.value || chatCollapsed.value || !chatColumnVisible.value);
  // Shown one side at a time (a phone), the header has room only for the
  // project name with that side's controls, so the Lesson toggle is on the
  // step bar there (`lessonToggleOnBar`), on both sides.
  const lessonToggleVisible = computed(() => Boolean(projectSlug.value) && lessonPaneAvailable.value && !mobilePaneLayout.value);
  /** @type {import("@/lib/vibe64AssistantHost.js").ShellSlot<typeof layoutOwner>} */
  const colleagueLayout = inject(VIBE64_COLLEAGUE_LAYOUT_KEY);
  const layoutOwner = {
    get projectSlug() { return projectSlug.value; },
    get ready() { return projectPaneNavigationVisible.value; },
    get projectVisible() { return projectVisible.value; },
    // The lesson is on screen (Colleague's focus reports pane=lesson).
    get lessonVisible() { return projectVisible.value && lessonShown.value; },
    // The lesson's flag is on (the Lesson toggle is pressed).
    get lessonShown() { return lessonShown.value; },
    get lessonToggleOnBar() { return mobilePaneLayout.value; },
    hideLesson,
    get chatVisible() { return chatColumnVisible.value && !chatCollapsed.value; },
    showProject: showProjectPane,
    showChat() { setChatCollapsed(false); }
  };
  const previewToolbarHostVisible = computed(() => previewToolbarTargetVisible({
    chatCollapsed: chatCollapsed.value,
    mobilePaneLayout: mobilePaneLayout.value,
    projectPane: projectPane.value,
    projectPaneNavigationVisible: projectPaneNavigationVisible.value
  }));
  const previewToolbarTeleportTarget = computed(() => (
    previewToolbarHostVisible.value ? `#${PREVIEW_TOOLBAR_HOST_ID}` : ""
  ));
  const usageRecordingTeleportTarget = computed(() => (projectSlug.value
    ? `#${phoneBar.value ? USAGE_RECORDING_STRIP_HOST_ID : USAGE_RECORDING_HOST_ID}`
    : ""));

  useRealtimeEvent({
    enabled: computed(() => Boolean(projectSlug.value)),
    event: VIBE64_PROJECT_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => projectRuntimeClosedPayloadMatches(payload, projectSlug.value, {
      practice: isPracticeProjectSlug(projectSlug.value)
    }),
    onEvent: ({ payload = {} } = {}) => {
      handleProjectRuntimeClosed(payload);
    }
  });

  // A chat message, Reopen or another tab opened the project again.
  useRealtimeEvent({
    enabled: computed(() => Boolean(projectClosedNotice.value)),
    event: VIBE64_PROJECT_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => payload.projectSlug === projectSlug.value && payload.action === "runtime-opened",
    onEvent: () => { projectClosedNotice.value = ""; }
  });

  useRealtimeEvent({
    event: VIBE64_PROJECT_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => payload.projectSlug === projectSlug.value && payload.githubRefresh === true,
    onEvent: () => invalidateGithubProjectQueries(queryClient,
      scopedDevelopmentApiUrl("/api/vibe64/issues", projectSlug.value))
  });

  useRealtimeEvent({
    event: VIBE64_PROJECT_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => payload.projectSlug === projectSlug.value &&
      Number.isSafeInteger(payload.issueComment?.number) && payload.issueComment.number > 0 &&
      !vibe64RealtimePayloadFromCurrentTab(payload),
    onEvent: async ({ payload }) => {
      const comment = payload.issueComment;
      const basePath = scopedDevelopmentApiUrl("/api/vibe64/issues", projectSlug.value);
      feedback.report({
        source: "vibe64.issues.activity",
        message: `${comment.author || 'Someone'} commented on issue #${comment.number}.`,
        intent: "action-feedback",
        severity: "info",
        channel: "snackbar",
        dedupeKey: `vibe64.issueComment:${payload.projectSlug}:${comment.id}`
      });
      await invalidateGithubIssueQueries(queryClient, basePath, `${basePath}/${comment.number}`);
    }
  });

  // The first connect, at load, is not a return: the page's own open covers it.
  useRealtimeEvent({
    event: "disconnect",
    onEvent: () => { realtimeDisconnected = true; }
  });

  useRealtimeEvent({
    event: "connect",
    onEvent: () => {
      if (!realtimeDisconnected) return;
      realtimeDisconnected = false;
      projectReturnOwed = true;
      return catchUpProjectRuntime();
    }
  });

  watch(projectSlug, () => {
    projectClosedNotice.value = "";
    retryProjectRuntime();
  }, { flush: "sync" });
  // A phone shows one surface: showing the lesson (a started lesson,
  // Colleague) shows the project side.
  watch(lessonShown, shown => {
    if (shown && mobilePaneLayout.value) setChatCollapsed(true);
  });
  watch(
    [projectOpenKey, () => openProjectRuntimeCommand.canRun, () => openProjectRuntimeCommand.isRunning],
    ([key, canRun, running]) => {
      if (!projectSlug.value || !canRun || running || attemptedProjectOpenKey === key) return;
      attemptedProjectOpenKey = key;
      void openProjectRuntimeForSlug(projectSlug.value, { key });
    },
    { immediate: true }
  );
  const removeProjectNavigation = router.afterEach((to, _from, failure) => {
    if (projectRuntimeError.value &&
        isNavigationFailure(failure, NavigationFailureType.duplicated) &&
        projectSlugFromRoute(to) === projectSlug.value) {
      retryProjectRuntime();
    }
  });

  onMounted(() => {
    setHomeShellActive(true);
    stopMediaQueries = [
      followMediaQuery("(max-width: 980px)", (matches) => { mobilePaneLayout.value = matches; }),
      followMediaQuery(PHONE_BAR_MEDIA_QUERY, (matches) => { phoneBar.value = matches; })
    ];
    // Opened at a session tool's address (a link, reload or Back to Files),
    // a phone shows that tool's side from its first frame. The tool asks for
    // it once its session loads; until then the phone would show the chat.
    // A page's address (a page link someone sent) shows the page the same way.
    if (mobilePaneLayout.value && (vibe64SessionToolIdFromDashboardPath(route.path, dashboardBasePath.value) ||
        pageFromAppPath(route.path))) {
      setChatCollapsed(true);
    }
    colleagueLayout.value = layoutOwner;
    globalThis.document?.addEventListener("visibilitychange", catchUpProjectRuntimeWhenShown);
  });

  onBeforeUnmount(() => {
    if (colleagueLayout.value === layoutOwner) colleagueLayout.value = null;
    removeProjectNavigation();
    globalThis.document?.removeEventListener("visibilitychange", catchUpProjectRuntimeWhenShown);
    setHomeShellActive(false);
    for (const stop of stopMediaQueries.splice(0)) stop();
  });

  // The whole route: a dashboard tool keeps its own selection in the query (Database's view, for one).
  watch(() => [
    dashboardBasePath.value,
    route.fullPath
  ].join("|"), () => {
    if (dashboardRouteActive.value) {
      lastDashboardRoute.value = { path: normalizeRoutePath(route.path), query: { ...route.query }, hash: route.hash };
    }
  }, {
    immediate: true
  });

  return {
    chatCollapsed,
    chatColumnVisible,
    chatToggleIcon,
    chatToggleTitle,
    dashboardRouteActive,
    handleProjectSelectionDeleted,
    handleProjectSelectionError,
    handleProjectSelectionMissing,
    handleProjectSelectionReady,
    mobilePaneSwipeEnabled,
    mobileProjectAction,
    mobileProjectActionVisible,
    openProject,
    pageError,
    projectClosedNotice,
    projectReopening,
    reopenProject,
    previewToolbarHostId: PREVIEW_TOOLBAR_HOST_ID,
    previewToolbarHostVisible,
    previewToolbarTeleportTarget,
    usageRecordingHostId: USAGE_RECORDING_HOST_ID,
    usageRecordingStripHostId: USAGE_RECORDING_STRIP_HOST_ID,
    usageRecordingTeleportTarget,
    projectLoadError,
    projectPane,
    emptySection,
    selectEmptySection: section => void router.replace({ query: { ...route.query, pane: "dashboard", section } }),
    projectPaneNavigationVisible,
    projectRuntimeError,
    projectRuntimeReady,
    projectSlug,
    projectTabs,
    retryProjectRuntime,
    selectProjectPane,
    setChatCollapsed,
    showProjectPane,
    switcherProjects,
    learnMode,
    lessonShown,
    lessonToggleVisible,
    projectTitle
  };

  function setHomeShellActive(active) {
    if (typeof document === "undefined") {
      return;
    }
    document.body.classList.toggle(HOME_SHELL_CLASS, Boolean(active));
  }

  // The Lesson toggle pressed again: the flag goes off, uncovering the
  // Preview or Dash view underneath as it was.
  function hideLesson() {
    if (lessonShownIn(route.query)) void router.replace({ path: route.path, query: withoutLesson(route.query) });
  }

  // Preview or Dash: that pane, uncovered (the lesson's flag goes off).
  function selectProjectPane(pane = "") {
    const known = projectTabs.value.some(tab => tab.id === pane) ? pane : "preview";
    if (!projectSlug.value) {
      void router.replace({ query: { ...route.query, pane: known } });
      return;
    }
    if (mobilePaneLayout.value) {
      setChatCollapsed(true);
    }
    if (known === "dashboard") {
      void router.push(dashboardReturnRoute({
        dashboardBasePath: dashboardBasePath.value,
        lastDashboardRoute: lastDashboardRoute.value
      }));
      return;
    }
    // Choosing Preview reads the project's setup again, so its warning is current. A Preview
    // read hidden under the Dashboard reads it as it shows; one that never left Preview (this
    // click replaced a Dashboard navigation still loading its code) reads it at once.
    void queryClient.invalidateQueries({ queryKey: vibe64ProjectSetupQueryKey(projectSlug.value) });
    void router.push(developmentBasePath.value);
  }

  function openProject(project = {}) {
    const slug = String(project.slug || "").trim();
    if (!slug) {
      return;
    }
    if (slug === projectSlug.value && route.path !== projectAppPath(slug)) {
      retryProjectRuntime();
    }
    void router.push(projectAppPath(slug));
  }

  async function openProjectRuntimeForSlug(slug = "", {
    reason = "project-open",
    key = projectOpenKey.value
  } = {}) {
    const project = String(slug || "").trim();
    if (!project) {
      return null;
    }
    try {
      const result = await openProjectRuntimeCommand.run({
        projectSlug: project,
        reason
      });
      if (result?.ok !== true || result?.runtime?.open !== true) {
        throw new Error(result?.error || "Project could not open. Try again.");
      }
      // Opened: an earlier failure of the same open (a refused return, then Reopen) no longer shows.
      if (key === projectOpenKey.value) {
        openedProjectKey.value = key;
        if (projectOpenFailure.value?.key === key) projectOpenFailure.value = null;
      }
      return result;
    } catch (error) {
      if (key === projectOpenKey.value) {
        projectOpenFailure.value = { key, message: String(error?.message || "Project could not open. Try again.") };
      }
      vibe64SessionDebugLog("client.projectRuntime.open.error", {
        error: vibe64SessionDebugError(error),
        projectSlug: project,
        reason
      });
      return null;
    }
  }

  function retryProjectRuntime() {
    projectOpenRevision.value += 1;
  }

  async function reopenProject() {
    const opened = Boolean(await openProjectRuntimeForSlug(projectSlug.value));
    if (opened) projectClosedNotice.value = "";
    return opened;
  }

  // Only a return still owed: while the connection stays up the page hears a close as it happens, and a connection
  // that died while the tab was hidden reconnects when it is shown (vibe64RealtimeLiveness.js), which is a return.
  // Showing the tab alone reads nothing.
  function catchUpProjectRuntimeWhenShown() {
    if (projectReturnOwed) void catchUpProjectRuntime();
  }

  // The person came back (a reconnect): the project may have closed meanwhile, its close event missed. One fresh read
  // of the projects says: a project closed only for being idle reopens, one closed for any other reason (or none
  // recorded) goes the closed path, never reopened. A hidden tab owes the return until it is shown.
  function catchUpProjectRuntime() {
    if (globalThis.document?.hidden) return null;
    projectReturnOwed = false;
    if (projectRuntimeCatchUp) return projectRuntimeCatchUp;
    const slug = projectSlug.value;
    // The page's own open, under way or failed with its Retry, covers the project.
    if (!slug || !projectRuntimeReady.value || openProjectRuntimeCommand.isRunning) return null;
    projectRuntimeCatchUp = (async () => {
      // Joins the read reconnect recovery already started (vibe64LiveQueryRecovery.js).
      const result = await refetchEndpointResource(projectSelection.resource);
      if (result?.isError || slug !== projectSlug.value) return;
      const runtime = projectRecord(result?.data, slug)?.runtime;
      if (runtime?.open !== false) return;
      const runtimeCloseReason = String(runtime.closeReason || "");
      if (runtimeCloseReason !== PROJECT_RUNTIME_IDLE_TIMEOUT_REASON) {
        handleProjectRuntimeClosed({ projectSlug: slug, runtimeCloseReason, message: "Project is closed." });
        return;
      }
      // A failed reopen keeps its own message where the open reports it, and the notice's Reopen, unless the person
      // moved to another project meanwhile.
      if (!await reopenProject() && slug === projectSlug.value) projectClosedNotice.value = PROJECT_IDLE_CLOSED_NOTICE;
    })().finally(() => { projectRuntimeCatchUp = null; });
    return projectRuntimeCatchUp;
  }

  function handleProjectRuntimeClosed(payload = {}) {
    // Idle cleanup leaves a chat holding words not yet delivered where it is;
    // its next message, or Reopen, opens the project again. Later reads of the
    // closed project close it again and keep the page too.
    if (projectClosedNotice.value ||
        (payload.runtimeDormantClose === true && [...unsentChats].some(unsent => unsent()))) {
      projectClosedNotice.value = PROJECT_IDLE_CLOSED_NOTICE;
      return;
    }
    // Closed by idle cleanup while nobody looked at this tab: it keeps the project and owes the return, which
    // reopens it when the person comes back to the tab.
    if (payload.runtimeDormantClose === true && globalThis.document?.hidden) {
      projectReturnOwed = true;
      return;
    }
    const closedSlug = String(payload.projectSlug || projectSlug.value || "").trim();
    pageError.value = String(payload.message || "Project is closed.");
    // The host's project list says which project closed; without one, /app
    // resolves the project again.
    const listPath = projectListPath();
    void router.push(listPath ? { path: listPath, query: { projectClosed: closedSlug } } : "/app");
  }

  function showProjectPane() {
    if (mobilePaneLayout.value) {
      setChatCollapsed(true);
    }
  }

  function setChatCollapsed(collapsed = false) {
    chatCollapsed.value = Boolean(collapsed);
  }

  function handleProjectSelectionReady(selection = {}) {
    pageError.value = "";
    const selectedSlug = selectedProjectSlug(selection);
    setProjectPaneNavigationReady(Boolean(selectedSlug && selectedSlug === projectSlug.value));
  }

  function handleProjectSelectionMissing() {
    pageError.value = "";
    setProjectPaneNavigationReady(false);
  }

  // The gate shows the deleted practice project's own notice; no page alert.
  function handleProjectSelectionDeleted() {
    pageError.value = "";
    setProjectPaneNavigationReady(false);
  }

  function handleProjectSelectionError(error) {
    pageError.value = String(error || "");
    setProjectPaneNavigationReady(false);
  }

  function setProjectPaneNavigationReady(ready = false) {
    projectPaneNavigationReadySlug.value = ready ? projectSlug.value : "";
  }
}

function projectRuntimeClosedPayloadMatches(payload, currentSlug = "", { practice = false } = {}) {
  // A realtime event's payload, which may be missing.
  const event = normalizeObject(payload);
  const projectSlug = String(currentSlug || "").trim();
  if (!projectSlug || String(event.projectSlug || "").trim() !== projectSlug) {
    return false;
  }
  // Deleting an open practice project closes its runtime first. The project
  // page's selection gate then shows "This practice project is gone", so
  // the page must not leave for the host's project list or /app.
  if (practice && String(event.runtimeCloseReason || "").trim() === "project-delete") {
    return false;
  }
  return String(event.action || "").trim() === "runtime-closed" && event.runtime?.open === false;
}

// The project's record in a projects read: the selected project, or its entry in the list.
function projectRecord(selection, slug) {
  const current = normalizeObject(selection?.currentProject);
  if (current.slug === slug) return current;
  return (Array.isArray(selection?.projects) ? selection.projects : []).find(project => project?.slug === slug) || null;
}

function openProjectSwitcherProjects(projects = []) {
  if (!Array.isArray(projects)) {
    return [];
  }
  return projects
    .filter((project) => project?.runtime?.open === true)
    .sort((left, right) => String(left?.slug || "").localeCompare(String(right?.slug || "")));
}

function previewToolbarTargetVisible({
  chatCollapsed = false,
  mobilePaneLayout = false,
  projectPane = "",
  projectPaneNavigationVisible = false
} = {}) {
  return Boolean(
    projectPaneNavigationVisible &&
    projectPane === "preview" &&
    (!mobilePaneLayout || chatCollapsed)
  );
}

// The last route seen in this project's Dashboard, with its query and hash and
// uncovered (without the Lesson flag); otherwise Env.
function dashboardReturnRoute({
  dashboardBasePath = "",
  lastDashboardRoute = null
} = {}) {
  const base = normalizeRoutePath(dashboardBasePath);
  const last = normalizeRoutePath(lastDashboardRoute?.path);
  return routePathContainsSection(last, base) && last !== base
    ? { path: last, query: withoutLesson(lastDashboardRoute.query), hash: lastDashboardRoute.hash || "" }
    : { path: `${base}/env` };
}

function selectedProjectSlug(selection) {
  const currentProject = normalizeObject(selection.currentProject);
  return String(
    currentProject.slug ||
    selection.projectSlug ||
    selection.slug ||
    ""
  ).trim();
}

export {
  PREVIEW_TOOLBAR_HOST_ID,
  dashboardReturnRoute,
  nextProjectPane,
  openProjectSwitcherProjects,
  projectHeaderTitle,
  projectPaneTabs,
  projectRuntimeClosedPayloadMatches,
  previewToolbarTargetVisible,
  useVibe64AppPage
};
