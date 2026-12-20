import { computed, onScopeDispose, reactive, ref, watch } from "vue";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import {
  VIBE64_SESSION_CHANGED_EVENT,
  VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
  vibe64SessionChangeDiffPath,
  vibe64SessionCheckUpdatesPath,
  vibe64SessionChangesPath
} from "@/lib/vibe64SessionRequestConfig.js";
import {
  repositoryStatusRealtimeNeedsCanonicalCheck,
  repositoryStatusRealtimeShouldRefresh,
  repositoryStatusSessionId
} from "@/lib/vibe64RepositoryRealtime.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import {
  repositoryErrorMessage,
  requestRepositoryJson
} from "@/lib/vibe64RepositoryRequest.js";
import { useVibe64RepositoryHistory } from "@/composables/useVibe64RepositoryHistory.js";
import { newerSavedText } from "@/lib/vibe64NewerSavedText.js";

// An Update's failures that its own recovery resolves (conflict review, reconciling history), not a refusal to start.
const UPDATE_RECOVERY_CODES = new Set([
  "vibe64_session_update_conflict",
  "vibe64_session_update_history_diverged"
]);

/**
 * A session's repository workspace: its changes against the saved project, update checks and updates, Save, and the
 * project history.
 * @param {import("vue").Ref<import("@/composables/useVibe64SessionToolPane.js").Vibe64DashboardContext>} dashboardContext
 * @param {{ view?: import("vue").MaybeRefOrGetter<string> }} [options] The open view: "changes" or "history".
 */
function useVibe64RepositoryWorkspace(dashboardContext, { view = "changes" } = {}) {
  const selectedCurrentPath = ref("");
  const changes = reactive({ error: "", loading: false, loadingMore: false, payload: null });
  const currentDiff = reactive({ error: "", loading: false, payload: null });
  const updates = reactive({
    applying: false,
    canonicalChangePending: false,
    checking: false,
    error: "",
    errorCode: "",
    payload: null
  });
  const saving = ref(false);
  const requestRevisions = Object.create(null);
  const updateChecks = new Map();
  const forcedUpdateFollowups = new Set();
  let activeChangesRefresh = null;
  let activeSaveHistoryRefresh = null;
  let disposed = false;

  const context = computed(() => dashboardContext.value || {});
  const activeView = computed(() => String(readRefOrGetterValue(view) || "changes") === "history"
    ? "history"
    : "changes");
  const sessionId = computed(() => String(context.value.sessionId || context.value.session?.sessionId || "").trim());
  const sessionsApiPath = computed(() => String(
    readRefOrGetterValue(context.value.sessionsApiPath) || ""
  ).trim());
  const sourceOperationsSuspended = computed(() => (
    readRefOrGetterValue(context.value.sourceOperationsSuspended) === true
  ));
  const {
    history,
    loadHistory,
    loadMoreVersionFiles,
    resetHistory,
    selectVersion,
    selectVersionFile,
    selectedVersion,
    selectedVersionPath,
    versionDiff,
    versionFiles
  } = useVibe64RepositoryHistory({
    beginRequest,
    requestIsCurrent,
    sessionId,
    sessionsApiPath,
    updates
  });
  let updateAccessRevision = 0;

  function requestContextKey() {
    return `${sessionsApiPath.value}\0${sessionId.value}`;
  }

  function updateCheckContextKey() {
    return `${requestContextKey()}\0${updateAccessRevision}`;
  }

  function beginRequest(name) {
    const revision = Number(requestRevisions[name] || 0) + 1;
    requestRevisions[name] = revision;
    return {
      contextKey: requestContextKey(),
      name,
      revision
    };
  }

  function requestIsCurrent(request) {
    return !disposed && request?.contextKey === requestContextKey() &&
      requestRevisions[request.name] === request.revision;
  }

  function updateRequestIsCurrent(request) {
    return requestIsCurrent(request) &&
      request?.updateAccessRevision === updateAccessRevision &&
      !sourceOperationsSuspended.value;
  }

  function invalidateRequests() {
    for (const name of [
      "applyUpdates",
      "changes",
      "currentDiff",
      "history",
      "saveHistory",
      "updates",
      "versionDiff",
      "versionFiles"
    ]) {
      requestRevisions[name] = Number(requestRevisions[name] || 0) + 1;
    }
  }

  async function selectCurrentFile(file) {
    const path = String(file?.path || "");
    selectedCurrentPath.value = path;
    currentDiff.error = "";
    currentDiff.payload = null;
    if (!path || !sessionId.value) {
      return;
    }
    const request = beginRequest("currentDiff");
    currentDiff.loading = true;
    try {
      const result = await requestRepositoryJson(vibe64SessionChangeDiffPath(
        sessionsApiPath.value,
        sessionId.value,
        path
      ));
      if (requestIsCurrent(request) && selectedCurrentPath.value === path) {
        currentDiff.payload = result;
      }
    } catch (error) {
      if (requestIsCurrent(request)) {
        currentDiff.error = repositoryErrorMessage(error, "This file difference could not be loaded.");
      }
    } finally {
      if (requestIsCurrent(request)) {
        currentDiff.loading = false;
      }
    }
  }

  async function loadChanges({ append = false } = {}) {
    changes.error = "";
    if (!append) {
      beginRequest("currentDiff");
      changes.payload = null;
      selectedCurrentPath.value = "";
      currentDiff.error = "";
      currentDiff.loading = false;
      currentDiff.payload = null;
    }
    if (!sessionId.value) {
      return;
    }
    const request = beginRequest("changes");
    changes.loading = !append;
    changes.loadingMore = append;
    try {
      const previousFiles = append ? changes.payload?.files || [] : [];
      const result = await requestRepositoryJson(vibe64SessionChangesPath(
        sessionsApiPath.value,
        sessionId.value,
        { offset: previousFiles.length }
      ));
      if (!requestIsCurrent(request)) {
        return;
      }
      changes.payload = append
        ? { ...result, files: [...previousFiles, ...(result.files || [])] }
        : result;
      // The changes list holds only this session's own files; whether it has work to save is the server's answer for
      // the whole session, with its connected copies and pins, read again now.
      // readable-check: allow method-probe - optional operation: a Dashboard context carries refreshSessionWork only while a session is open (Vibe64DashboardContext)
      if (!append && typeof context.value.refreshSessionWork === "function") {
        await context.value.refreshSessionWork();
      }
      const first = !append ? changes.payload?.files?.[0] : null;
      if (first) {
        const initialDiff = result.initialDiff && typeof result.initialDiff === "object"
          ? result.initialDiff
          : null;
        if (String(initialDiff?.path || "") === String(first.path || "")) {
          selectedCurrentPath.value = first.path;
          currentDiff.payload = initialDiff;
        } else {
          void selectCurrentFile(first);
        }
      }
    } catch (error) {
      if (requestIsCurrent(request)) {
        changes.error = repositoryErrorMessage(error, "Current changes could not be loaded.");
      }
    } finally {
      if (requestIsCurrent(request)) {
        changes.loading = false;
        changes.loadingMore = false;
      }
    }
  }

  function requestChangesRefresh() {
    const contextKey = requestContextKey();
    if (activeChangesRefresh?.contextKey === contextKey) {
      activeChangesRefresh.refreshAfterActive = true;
      return activeChangesRefresh.promise;
    }
    const refresh = {
      contextKey,
      promise: null,
      refreshAfterActive: false
    };
    refresh.promise = loadChanges().finally(() => {
      if (activeChangesRefresh !== refresh) {
        return;
      }
      activeChangesRefresh = null;
      if (
        refresh.refreshAfterActive &&
        !disposed &&
        refresh.contextKey === requestContextKey() &&
        activeView.value === "changes" &&
        !sourceOperationsSuspended.value
      ) {
        void requestChangesRefresh();
      }
    });
    activeChangesRefresh = refresh;
    return refresh.promise;
  }

  async function checkForUpdates({ force = true } = {}) {
    if (!sessionId.value || updates.applying || sourceOperationsSuspended.value) {
      return false;
    }
    const contextKey = updateCheckContextKey();
    const active = updateChecks.get(contextKey);
    if (active) {
      if (force && active.force !== true) {
        forcedUpdateFollowups.add(contextKey);
      }
      return active.promise;
    }
    const request = {
      ...beginRequest("updates"),
      updateAccessRevision
    };
    updates.checking = true;
    updates.error = "";
    updates.errorCode = "";
    const promise = (async () => {
      try {
        const result = await requestRepositoryJson(vibe64SessionCheckUpdatesPath(
        sessionsApiPath.value,
        sessionId.value
        ), {
          body: { force },
          method: "POST"
        }).finally(async () => {
          // Keep failed checks registered too, so Save does not immediately retry them.
          while (
            updateRequestIsCurrent(request) &&
            activeSaveHistoryRefresh?.contextKey === request.contextKey
          ) {
            await activeSaveHistoryRefresh.settled;
          }
        });
        if (!updateRequestIsCurrent(request)) {
          return false;
        }
        updates.payload = result;
        updates.canonicalChangePending = false;
        if (activeView.value === "changes") {
          if (
            !changes.payload ||
            String(changes.payload.canonicalCommit || "").trim() !==
              String(result.canonicalCommit || "").trim()
          ) {
            await requestChangesRefresh();
          }
        } else if (
          !history.payload ||
          String(result.canonicalCommit || "").trim() !== String(history.payload?.historySnapshotCommit || "").trim()
        ) {
          await loadHistory();
        }
        return result;
      } catch (error) {
        if (updateRequestIsCurrent(request)) {
          updates.error = repositoryErrorMessage(error, "Updates could not be checked.");
          updates.errorCode = String(error?.code || "").trim();
          if (activeView.value === "changes" && !changes.payload) {
            await requestChangesRefresh();
          }
        }
        return false;
      } finally {
        if (updateRequestIsCurrent(request)) {
          updates.checking = false;
        }
        const registered = updateChecks.get(contextKey);
        if (registered?.promise === promise) {
          updateChecks.delete(contextKey);
        }
        if (!disposed && forcedUpdateFollowups.delete(contextKey) && contextKey === updateCheckContextKey()) {
          void checkForUpdates({ force: true });
        }
      }
    })();
    updateChecks.set(contextKey, { force, promise });
    return promise;
  }

  // Whether an Update or a bring-in can start now: a session, its source free and no repository operation running.
  function updateWorkReady() {
    const requestUpdateWork = context.value.requestUpdateWork;
    return Boolean(
      sessionId.value &&
      !sourceOperationsSuspended.value &&
      !updates.checking &&
      !updates.applying &&
      typeof requestUpdateWork === "function"
    );
  }

  async function applyUpdates(options = {}) {
    if (!updateWorkReady() || !(updates.canonicalChangePending || updates.payload?.updateAvailable === true)) {
      return false;
    }
    return runUpdateWork(options);
  }

  /**
   * Bring in a branch: the session's Update, merging the project's `fromBranch` into the session, so its progress,
   * conflict and conflict review are the Update's. A refusal answers `{ ok: false, code, error }` for the dialog that
   * asked; a conflict, which the Update's review resolves, shows with the session's update problems instead.
   * @param {string} fromBranch
   */
  async function bringInBranch(fromBranch) {
    const branch = String(fromBranch || "").trim();
    if (!branch) {
      return { code: "", error: "Choose the branch to bring in.", ok: false };
    }
    if (!updateWorkReady()) {
      return { code: "", error: "Wait for the current repository operation to finish.", ok: false };
    }
    return runUpdateWork({ fromBranch: branch }, { answerRefusal: true });
  }

  /**
   * @param {object} options the Update request's input
   * @param {{ answerRefusal?: boolean }} [handling] answer a refusal other than a conflict rather than showing it
   */
  async function runUpdateWork(options, { answerRefusal = false } = {}) {
    const requestUpdateWork = context.value.requestUpdateWork;
    updates.applying = true;
    updates.error = "";
    updates.errorCode = "";
    const request = beginRequest("applyUpdates");
    try {
      const result = await requestUpdateWork(options);
      if (!requestIsCurrent(request)) {
        return false;
      }
      if (result === false || result?.ok === false) {
        throw new Error("This session could not be updated.");
      }
      updates.payload = result;
      updates.canonicalChangePending = false;
      if (activeView.value === "history") {
        await loadHistory();
      } else {
        await requestChangesRefresh();
      }
      return result;
    } catch (error) {
      if (!requestIsCurrent(request)) {
        return false;
      }
      const message = repositoryErrorMessage(error, "This session could not be updated.");
      const code = String(error?.code || "").trim();
      if (answerRefusal && !UPDATE_RECOVERY_CODES.has(code)) {
        return { code, error: message, ok: false };
      }
      updates.error = message;
      updates.errorCode = code;
      return false;
    } finally {
      if (requestIsCurrent(request)) {
        updates.applying = false;
      }
    }
  }

  const sessionUpdateLabel = computed(() => {
    const branch = (updates.payload || changes.payload)?.branch;
    return branch ? `Update session from ${branch}` : "Update session";
  });
  const saveWorkBlockedReason = computed(() => {
    if (sourceOperationsSuspended.value) {
      return "Session renewal is safely using this session’s source";
    }
    if (updates.applying || saving.value) {
      return "Wait for the current repository operation to finish";
    }
    if (updates.checking || updates.canonicalChangePending) {
      return "Checking the latest saved project version";
    }
    if (updates.error || !updates.payload || changes.error) {
      return "Repository status is unavailable; check for updates before saving";
    }
    // Whether there is work to save is the session's answer, as the header's Save reads it.
    const work = context.value.workState;
    if (updates.payload.updateAvailable === true) {
      // How many newer saved versions main has, when, from whom and how many files, then Update and Save.
      return newerSavedText(updates.payload, {
        branch: (updates.payload || changes.payload)?.branch,
        fallback: true,
        selfSessionId: sessionId.value,
        unsaved: typeof work?.unsaved === "boolean" ? work.unsaved : null
      });
    }
    if (work?.loading || work?.unsaved === null || work?.unsaved === undefined) {
      return "Checking whether this session has work to save";
    }
    if (work.unsaved !== true) {
      return "No work to save";
    }
    return "";
  });
  const saveWorkBlocked = computed(() => Boolean(
    saveWorkBlockedReason.value ||
    !sessionId.value ||
    // readable-check: allow method-probe - optional operation: a Dashboard context carries requestSaveWork only while a session is open, and without it Save stays blocked
    typeof context.value.requestSaveWork !== "function"
  ));

  async function saveWork() {
    if (saveWorkBlocked.value) {
      return false;
    }
    saving.value = true;
    try {
      return await context.value.requestSaveWork();
    } finally {
      saving.value = false;
    }
  }

  watch(
    [sessionsApiPath, sessionId, activeView],
    async ([apiPath]) => {
      invalidateRequests();
      activeSaveHistoryRefresh?.settle();
      activeSaveHistoryRefresh = null;
      changes.error = "";
      changes.loading = false;
      changes.loadingMore = false;
      changes.payload = null;
      currentDiff.error = "";
      currentDiff.loading = false;
      currentDiff.payload = null;
      resetHistory();
      selectedCurrentPath.value = "";
      updates.applying = false;
      updates.checking = false;
      updates.error = "";
      updates.errorCode = "";
      updates.payload = null;
      updates.canonicalChangePending = false;
      if (apiPath && activeView.value === "history" && !sessionId.value) {
        // Saved project history needs no session; without one it is not pinned to a session base.
        await loadHistory();
      } else if (apiPath && sessionId.value) {
        const initialContext = requestContextKey();
        if (activeView.value === "history") {
          await loadHistory();
          if (disposed || initialContext !== requestContextKey()) {
            return;
          }
        } else if (!sourceOperationsSuspended.value) {
          await requestChangesRefresh();
          if (disposed || initialContext !== requestContextKey()) {
            return;
          }
        }
        if (!sourceOperationsSuspended.value) {
          void checkForUpdates({ force: false });
        }
      }
    },
    { immediate: true }
  );

  watch(sourceOperationsSuspended, async (suspended, wasSuspended) => {
    if (suspended) {
      updateAccessRevision += 1;
      updates.checking = false;
      return;
    }
    if (wasSuspended !== true) {
      return;
    }
    updateAccessRevision += 1;
    if (sessionId.value) {
      const releasedContext = requestContextKey();
      if (activeView.value === "changes") {
        await requestChangesRefresh();
        if (
          disposed ||
          releasedContext !== requestContextKey() ||
          sourceOperationsSuspended.value
        ) {
          return;
        }
      }
      void checkForUpdates({ force: false });
    }
  }, {
    flush: "sync",
    immediate: true
  });

  useRealtimeEvent({
    enabled: computed(() => Boolean(sessionId.value)),
    event: VIBE64_SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => (
      repositoryStatusSessionId(payload) === sessionId.value &&
      repositoryStatusRealtimeShouldRefresh(payload)
    ),
    onEvent: async ({ payload = {} } = {}) => {
      const reason = String(payload.reason || "").trim();
      const checkCanonical = repositoryStatusRealtimeNeedsCanonicalCheck(payload) || [
        "session-repository-checked",
        "session-save-completed",
        "session-update-completed"
      ].includes(reason);
      if (repositoryStatusRealtimeNeedsCanonicalCheck(payload)) {
        updates.canonicalChangePending = true;
      }
      if (activeView.value === "history" && reason === "session-save-completed") {
        const refresh = beginRequest("saveHistory");
        // Replacing or retiring this Save releases its waiting checks immediately.
        refresh.settled = new Promise((resolve) => {
          refresh.settle = resolve;
        });
        activeSaveHistoryRefresh?.settle();
        activeSaveHistoryRefresh = refresh;
        try {
          await loadHistory();
        } finally {
          if (activeSaveHistoryRefresh === refresh) {
            activeSaveHistoryRefresh = null;
          }
          refresh.settle();
        }
        if (!requestIsCurrent(refresh)) {
          return;
        }
      } else if (activeView.value === "changes" && !checkCanonical) {
        void requestChangesRefresh();
      }
      if (checkCanonical) {
        void checkForUpdates({ force: repositoryStatusRealtimeNeedsCanonicalCheck(payload) });
      }
    }
  });

  onScopeDispose(() => {
    disposed = true;
    invalidateRequests();
    activeChangesRefresh = null;
    activeSaveHistoryRefresh?.settle();
    activeSaveHistoryRefresh = null;
    updateChecks.clear();
    forcedUpdateFollowups.clear();
  });

  useRealtimeEvent({
    enabled: computed(() => Boolean(sessionId.value) && activeView.value === "changes"),
    event: VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => repositoryStatusSessionId(payload) === sessionId.value,
    onEvent: () => {
      void requestChangesRefresh();
    }
  });

  return {
    applyUpdates,
    bringInBranch,
    changes,
    checkForUpdates,
    currentDiff,
    history,
    loadChanges,
    loadHistory,
    loadMoreVersionFiles,
    saveWork,
    saveWorkBlocked,
    saveWorkBlockedReason,
    saving,
    selectCurrentFile,
    selectedCurrentPath,
    selectedVersion,
    selectedVersionPath,
    selectVersion,
    selectVersionFile,
    sessionId,
    sessionUpdateLabel,
    sourceOperationsSuspended,
    updates,
    versionDiff,
    versionFiles
  };
}

export {
  useVibe64RepositoryWorkspace
};
