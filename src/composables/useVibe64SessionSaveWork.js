import { computed, nextTick, ref, watch } from "vue";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { saveWorkReadyTitle } from "@/lib/vibe64SessionRepositoryWorkState.js";
import { newerSavedAnswer, newerSavedText } from "@/lib/vibe64NewerSavedText.js";
import { usePlannedRestart } from "@/composables/usePlannedRestart.js";

const SAVE_WORK_STAGE_LABELS = Object.freeze({ published: "pushed", publishing: "pushing" });

const EVENT_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const EVENT_DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit"
});

// An event's stored ISO time in the person's own clock: the time alone today,
// with the date otherwise. Anything unparseable is shown as stored.
function eventTimeLabel(at = "", now = new Date()) {
  const date = new Date(normalizeText(at));
  if (!normalizeText(at) || Number.isNaN(date.getTime())) return normalizeText(at);
  return (date.toDateString() === now.toDateString() ? EVENT_TIME_FORMAT : EVENT_DATE_TIME_FORMAT).format(date);
}

const NOTHING_TO_SAVE_CODE = "vibe64_session_save_no_changes";
const SAVE_UPDATE_REQUIRED_CODE = "vibe64_session_save_update_required";

function repositoryFailureFromError(error) {
  return error && typeof error === "object"
    ? {
        code: String(error.code || error.response?.code || ""),
        details: error.details || error.response?.details || null,
        message: error instanceof Error ? error.message : String(error || "")
      }
    : null;
}

/** The selected session's Save and Update: header state, attempts, failures and the Save dialog. */
function useVibe64SessionSaveWork(props, {
  actorKey,
  composerSending,
  dismissals,
  projectSlug,
  reportActivity,
  repositoryOperationActive,
  sessionId,
  sessionInteractionDisabled
}) {
  const plannedRestart = usePlannedRestart();
  const saveWorkConfirmOpen = ref(false);
  const saveWorkReview = ref(null);
  const saveWorkConnectedResults = ref([]);
  // Save found nothing to save: the server's own words, shown as a note rather than a failure.
  const saveWorkNote = ref("");
  // The last Save was recorded with the stand-in Git name and email.
  const saveWorkStandInIdentity = ref(false);
  const saveWorkError = ref("");
  const saveWorkFailure = ref(null);
  const saveWorkAttempt = ref(null);
  const saveWorkSending = ref(false);
  let repositoryRequestSequence = 0;

  const toolbarRepositoryWorkState = computed(() => {
    const selectedId = String(props.session?.sessionId || "").trim();
    const sessions = Array.isArray(props.sessionToolbar?.sessions)
      ? props.sessionToolbar.sessions
      : [];
    return sessions.find((session) => String(session?.sessionId || "").trim() === selectedId)
      ?.repositoryWorkState || null;
  });
  const saveWorkRepositoryState = computed(() => {
    const inspected = props.workState && typeof props.workState === "object"
      ? props.workState
      : {};
    const monitored = toolbarRepositoryWorkState.value;
    const inspectedAt = Date.parse(String(inspected.checkedAt || "")) || 0;
    const monitoredAt = Date.parse(String(monitored?.checkedAt || "")) || 0;
    const monitoredState = String(monitored?.state || "");
    if (!monitored || (monitored.updateStatusPending !== true && monitoredAt < inspectedAt)) {
      return inspected;
    }
    const monitoredUnsaved = monitoredState === "unsaved"
      ? true
      : ["saved", "update_available"].includes(monitoredState)
        ? false
        : inspected.unsaved;
    return {
      ...inspected,
      checkedAt: monitored.checkedAt || inspected.checkedAt,
      error: monitoredState === "unavailable"
        ? inspected.error || "Repository status is unavailable."
        : "",
      loading: monitoredState === "checking",
      unsaved: monitoredUnsaved,
      updateAvailable: monitored.updateAvailable === true ||
        ["update_available", "updating"].includes(monitoredState),
      updateStatusPending: monitored.updateStatusPending === true || monitoredState === "updating"
    };
  });
  const saveWorkUnsaved = computed(() => saveWorkRepositoryState.value?.unsaved === true);
  const saveWorkRequiresUpdate = computed(() => Boolean(
    saveWorkRepositoryState.value?.updateAvailable === true ||
    saveWorkRepositoryState.value?.updateStatusPending === true
  ));
  const saveWorkRepositoryBusy = computed(() => ["saving", "updating"].includes(
    String(toolbarRepositoryWorkState.value?.state || "")
  ));
  // The repository AI task (Fix Save, Fix Update) that holds Save and Update, with the server's own reason.
  const saveWorkRepositoryAiTask = computed(() => props.workState?.repositoryAiTask ||
    (toolbarRepositoryWorkState.value?.state === "fixing" ? toolbarRepositoryWorkState.value.repositoryAiTask : null) || null);
  const repositoryAssistantStateSettled = computed(() => ["connected", "restricted", "unavailable", "failed"].includes(
    props.agentConnectionStatus
  ));
  // Update and Save run while the AI works: Save asks first, since it includes the AI's unfinished changes.
  const updateWorkDisabled = computed(() => Boolean(
    plannedRestart.active.value ||
    sessionInteractionDisabled.value ||
    !repositoryAssistantStateSettled.value ||
    composerSending.value ||
    saveWorkSending.value ||
    saveWorkRepositoryBusy.value ||
    Boolean(saveWorkRepositoryAiTask.value) ||
    saveWorkRepositoryState.value?.loading ||
    saveWorkRepositoryState.value?.error
  ));
  const saveWorkDisabled = computed(() => Boolean(
    updateWorkDisabled.value ||
    (!saveWorkRequiresUpdate.value && !saveWorkUnsaved.value)
  ));
  const sessionUpdateLabel = computed(() => {
    const branch = saveWorkRepositoryState.value?.destination?.branch;
    return branch ? `Update session from ${branch}` : "Update session";
  });
  const saveWorkHeaderAriaLabel = computed(() => (
    saveWorkRequiresUpdate.value ? sessionUpdateLabel.value : "Review selected session changes"
  ));
  const saveWorkHeaderVisible = computed(() => Boolean(
    props.active && sessionId.value
  ));
  const saveWorkTitle = computed(() => {
    // The host's planned restart pauses Save and Update until it.
    if (plannedRestart.active.value) return plannedRestart.pausedLabel.value;
    if (!repositoryAssistantStateSettled.value) {
      if (props.agentConnectionStatus === "initializing") {
        return "Checking assistant activity before saving or updating";
      }
      return props.agentConnectionStatus === "reconciling"
        ? "Checking the assistant connection before saving or updating"
        : "Waiting for the assistant to reconnect before saving or updating";
    }
    if (repositoryOperationActive.value || saveWorkRepositoryBusy.value) {
      return "Wait for the current repository operation to finish";
    }
    if (saveWorkRepositoryAiTask.value) {
      return saveWorkRepositoryAiTask.value.message;
    }
    if (composerSending.value) {
      return "Wait for your message to reach the assistant before saving or updating";
    }
    if (saveWorkRepositoryState.value?.loading) {
      return "Checking whether this session has work to save";
    }
    if (saveWorkRepositoryState.value?.error) {
      return "Repository status is unavailable; check for updates before saving";
    }
    if (saveWorkRequiresUpdate.value) {
      // How many newer saved versions main has, when, from whom and how many files, then Update and Save.
      return newerSavedText(saveWorkRepositoryState.value?.newerSaved, {
        branch: saveWorkRepositoryState.value?.destination?.branch || saveWorkRepositoryState.value?.branch,
        fallback: true,
        selfSessionId: sessionId.value,
        unsaved: saveWorkUnsaved.value
      });
    }
    if (!saveWorkUnsaved.value) {
      return "No work to save";
    }
    return saveWorkReadyTitle(saveWorkRepositoryState.value);
  });
  watch(() => {
    const attempt = saveWorkAttempt.value;
    const activeOperation = props.workState?.activeOperation;
    return {
      attempt,
      kind: String(activeOperation?.kind || "").trim(),
      operationId: String(activeOperation?.operationId || "").trim()
    };
  }, ({ attempt, kind, operationId }) => {
    if (
      !attempt ||
      attempt.operationId ||
      !operationId ||
      kind !== attempt.kind
    ) {
      return;
    }
    saveWorkAttempt.value = {
      ...attempt,
      operationId
    };
  });
  const saveWorkOperation = computed(() => {
    const saveOperation = props.workState?.operation || null;
    const updateOperation = props.workState?.updateOperation || null;
    const attempt = saveWorkAttempt.value;
    if (attempt) {
      const operation = attempt.kind === "update" ? updateOperation : saveOperation;
      const operationId = String(operation?.operationId || "").trim();
      return attempt.operationId && operationId === attempt.operationId
        ? operation
        : null;
    }
    const activeOperation = props.workState?.activeOperation;
    const activeOperationId = String(activeOperation?.operationId || "").trim();
    if (activeOperationId) {
      const operation = activeOperation?.kind === "update" ? updateOperation : saveOperation;
      return String(operation?.operationId || "").trim() === activeOperationId
        ? operation
        : null;
    }
    const saveStatus = String(saveOperation?.status || "").trim().toLowerCase();
    const updateStatus = String(updateOperation?.status || "").trim().toLowerCase();
    const saveFailed = saveStatus === "failed";
    const updateFailed = updateStatus === "failed";
    if (saveFailed !== updateFailed) {
      return updateFailed ? updateOperation : saveOperation;
    }
    if (saveFailed && updateFailed) {
      return String(updateOperation?.updatedAt || "") > String(saveOperation?.updatedAt || "")
        ? updateOperation
        : saveOperation;
    }
    return null;
  });
  const saveWorkActivityIsUpdate = computed(() => {
    if (saveWorkAttempt.value) {
      return saveWorkAttempt.value.kind === "update";
    }
    return Boolean(
      (props.workState?.updateOperation && saveWorkOperation.value === props.workState.updateOperation) ||
      (!saveWorkOperation.value && saveWorkRequiresUpdate.value)
    );
  });
  const saveWorkActivityKey = computed(() => {
    const operationId = normalizeText(saveWorkOperation.value?.operationId);
    if (!operationId) {
      return "";
    }
    return `${saveWorkActivityIsUpdate.value ? "update-session" : "save-work"}:${operationId}`;
  });
  const saveWorkActivityDismissed = computed(() => Boolean(
    saveWorkActivityKey.value &&
    (dismissals.state.value.saveWork === saveWorkActivityKey.value ||
      dismissals.state.value[saveWorkActivityKey.value] === true)
  ));
  const saveWorkActivityLabel = computed(() => (
    saveWorkActivityIsUpdate.value ? sessionUpdateLabel.value : "Save work"
  ));
  const saveWorkOperationActive = computed(() => ["queued", "running", "starting"].includes(
    String(saveWorkOperation.value?.status || "").trim().toLowerCase()
  ));
  const saveWorkOutput = computed(() => (Array.isArray(saveWorkOperation.value?.events)
    ? saveWorkOperation.value.events
      .filter((event) => normalizeText(event.message))
      .map((event) => [eventTimeLabel(event.at), normalizeText(event.message)].filter(Boolean).join("  "))
      .join("\n")
    : ""));
  const saveWorkStatus = computed(() => String(
    saveWorkOperation.value?.status || (saveWorkSending.value ? "starting" : "")
  ));
  // Stage values are persisted machine identifiers; show Save wording, never "publishing".
  const saveWorkStage = computed(() => String(
    SAVE_WORK_STAGE_LABELS[saveWorkOperation.value?.stage] ||
    saveWorkOperation.value?.stage ||
    (saveWorkSending.value && !saveWorkOperation.value ? "Waiting for the session to be ready" : "")
  ));
  // The failure last copied from a stored operation, as opposed to a request's own error.
  let storedFailure = null;
  watch(() => ({
    code: String(saveWorkOperation.value?.code || ""),
    details: saveWorkOperation.value?.details || (saveWorkOperation.value?.conflictRecovery ? {
      conflictPaths: saveWorkOperation.value.conflictPaths,
      conflictRecovery: saveWorkOperation.value.conflictRecovery
    } : null),
    error: String(saveWorkOperation.value?.error || ""),
    operationId: String(saveWorkOperation.value?.operationId || ""),
    status: String(saveWorkOperation.value?.status || "").trim().toLowerCase()
  }), (operation) => {
    if (operation.code === "vibe64_session_save_update_required") {
      if (saveWorkFailure.value?.code === operation.code) {
        saveWorkError.value = "";
        saveWorkFailure.value = null;
      }
      return;
    }
    if (operation.status !== "failed" || !operation.error) {
      // A stored failure that is no longer recorded as failed stops showing.
      if (storedFailure && saveWorkFailure.value === storedFailure) {
        saveWorkError.value = "";
        saveWorkFailure.value = null;
      }
      storedFailure = null;
      return;
    }
    saveWorkError.value = operation.error;
    saveWorkFailure.value = {
      code: operation.code,
      details: operation.details,
      message: operation.error
    };
    storedFailure = saveWorkFailure.value;
  }, { immediate: true });
  // Conflicts cannot succeed by retrying; they keep their dedicated recovery.
  const saveWorkConflictFailure = computed(() => [
    "vibe64_session_save_history_diverged",
    "vibe64_session_update_conflict",
    "vibe64_session_update_history_diverged"
  ].includes(String(saveWorkFailure.value?.code || "")));
  // Any reported Save or Update problem can be handed to Fix it with AI.
  const saveWorkCanResolveWithAi = computed(() => Boolean(saveWorkError.value));
  const updateConflictRecovery = computed(() => {
    const recovery = saveWorkFailure.value?.details?.conflictRecovery;
    return saveWorkFailure.value?.code === "vibe64_session_update_conflict" &&
      recovery?.reviewId && recovery.conflictPaths?.length ? recovery : null;
  });
  const resolvedUpdateReview = ref(null);
  watch(() => updateConflictRecovery.value?.reviewId, () => {
    resolvedUpdateReview.value = null;
  }, { flush: "sync" });

  function reviewResolvedUpdate() {
    if (updateWorkDisabled.value || repositoryOperationActive.value ||
        props.sessionRenewal?.sourceOperationsSuspended || !updateConflictRecovery.value) return false;
    const { reviewId, conflictPaths } = updateConflictRecovery.value;
    resolvedUpdateReview.value = { reviewId, conflictPaths: [...conflictPaths] };
    return true;
  }

  // Runs Update with the resolution the person reviewed. It answers false when
  // that review no longer applies, and "repository-update" once Update ran for
  // the same session.
  function applyResolvedUpdate() {
    const review = resolvedUpdateReview.value;
    if (updateWorkDisabled.value || repositoryOperationActive.value || props.sessionRenewal?.sourceOperationsSuspended ||
        !review || review.reviewId !== updateConflictRecovery.value?.reviewId) return false;
    resolvedUpdateReview.value = null;
    return runReviewedUpdate(review.reviewId);
  }

  async function runReviewedUpdate(reviewedConflictId) {
    const checkingSessionId = sessionId.value;
    const checkingProjectSlug = projectSlug.value;
    await updateBeforeSave({ reviewedConflictId });
    await props.refreshSessionWork().catch(() => null);
    await nextTick();
    return checkingSessionId === sessionId.value && checkingProjectSlug === projectSlug.value ? "repository-update" : false;
  }

  const saveWorkRetryable = computed(() => Boolean(
    saveWorkError.value &&
    !saveWorkDisabled.value &&
    !saveWorkConflictFailure.value
  ));

  // One Save or Update request; a newer request or another session discards its result.
  async function runRepositoryRequest(kind, fallbackMessage, run, {
    onFailure = () => {},
    onSuccess = () => {}
  } = {}) {
    const requestSequence = ++repositoryRequestSequence;
    const requestSessionId = sessionId.value;
    const requestProjectSlug = projectSlug.value;
    const requestIsCurrent = () => (
      requestSequence === repositoryRequestSequence &&
      sessionId.value === requestSessionId && projectSlug.value === requestProjectSlug
    );
    saveWorkAttempt.value = {
      kind,
      operationId: ""
    };
    saveWorkSending.value = true;
    saveWorkError.value = "";
    saveWorkFailure.value = null;
    try {
      const result = await run();
      if (!requestIsCurrent()) {
        return false;
      }
      saveWorkAttempt.value = null;
      onSuccess(result);
      return result;
    } catch (error) {
      if (!requestIsCurrent()) {
        return false;
      }
      saveWorkFailure.value = repositoryFailureFromError(error);
      saveWorkError.value = error instanceof Error
        ? error.message
        : String(error || fallbackMessage);
      onFailure();
      return false;
    } finally {
      if (requestIsCurrent()) {
        saveWorkSending.value = false;
      }
    }
  }

  function updateBeforeSave(input = {}) {
    return runRepositoryRequest("update", "This session could not be updated.",
      () => props.updateSessionWork(input));
  }

  function requestSaveWork() {
    if (saveWorkDisabled.value) {
      return false;
    }
    if (saveWorkRequiresUpdate.value) {
      return updateBeforeSave();
    }
    saveWorkReview.value = saveWorkRepositoryState.value?.destination
      ? { ...saveWorkRepositoryState.value.destination }
      : null;
    saveWorkConfirmOpen.value = true;
    return true;
  }

  // Save offered from the session list's status alone opens before the session's own status names a destination: the
  // first one read while the dialog is open is the one it reviews. One already shown stays: the server refuses a stale one.
  watch(() => saveWorkConfirmOpen.value && !saveWorkReview.value && saveWorkRepositoryState.value?.destination, (destination) => {
    if (destination) saveWorkReview.value = { ...destination };
  });

  function retrySaveWork() {
    return saveWorkRetryable.value ? requestSaveWork() : false;
  }

  function dismissSaveWorkActivity() {
    if (saveWorkSending.value || saveWorkOperationActive.value) {
      return false;
    }
    if (!saveWorkActivityKey.value && saveWorkError.value) {
      saveWorkError.value = "";
      saveWorkFailure.value = null;
      return true;
    }
    return dismissals.dismiss("saveWork", saveWorkActivityKey.value);
  }

  // The tab's "Show … notice" brings a dismissed Save or Update notice back.
  function showSaveWorkActivity() {
    return saveWorkActivityDismissed.value && dismissals.restore("saveWork", saveWorkActivityKey.value);
  }

  function cancelSaveWork() {
    saveWorkConfirmOpen.value = false;
  }

  async function confirmSaveWork() {
    if (saveWorkDisabled.value) {
      return false;
    }
    saveWorkConnectedResults.value = [];
    saveWorkStandInIdentity.value = false;
    saveWorkConfirmOpen.value = false;
    saveWorkNote.value = "";
    return runRepositoryRequest("save", "Session work could not be saved.", () => props.saveSessionWork({
      destinationReview: saveWorkReview.value
    }).catch((error) => {
      // Nothing to save, or Update first, is Save's answer, not a failure: a note.
      const failure = repositoryFailureFromError(error);
      if (![NOTHING_TO_SAVE_CODE, SAVE_UPDATE_REQUIRED_CODE].includes(failure?.code)) throw error;
      return { code: failure.code, details: failure.details, error: error.message, message: error.message, ok: false };
    }), {
      onSuccess(result) {
        if (result?.code === NOTHING_TO_SAVE_CODE) {
          saveWorkNote.value = String(result.message || result.events?.at(-1)?.message || "");
          return;
        }
        if (result?.code === SAVE_UPDATE_REQUIRED_CODE) {
          // Main has newer saved versions: said in the person's own clock when Save sent its facts.
          saveWorkNote.value = newerSavedAnswer(String(result.error || result.message || ""), result.details?.newerSaved, {
            selfSessionId: sessionId.value
          });
          return;
        }
        saveWorkConnectedResults.value = result?.connected || [];
        saveWorkStandInIdentity.value = result?.standInIdentity === true;
        if (result) reportActivity("saved", { projectSlug: projectSlug.value, sessionId: sessionId.value });
      }
    });
  }

  watch([sessionId, projectSlug, actorKey], () => {
    repositoryRequestSequence += 1;
    saveWorkConfirmOpen.value = false;
    saveWorkConnectedResults.value = [];
    saveWorkStandInIdentity.value = false;
    saveWorkNote.value = "";
    resolvedUpdateReview.value = null;
    saveWorkSending.value = false;
    saveWorkAttempt.value = null;
    saveWorkError.value = "";
    saveWorkFailure.value = null;
  });

  return {
    applyResolvedUpdate,
    cancelSaveWork,
    confirmSaveWork,
    dismissSaveWorkActivity,
    requestSaveWork,
    resolvedUpdateReview,
    retrySaveWork,
    reviewResolvedUpdate,
    saveWorkActivityDismissed,
    saveWorkActivityIsUpdate,
    saveWorkActivityKey,
    saveWorkActivityLabel,
    saveWorkCanResolveWithAi,
    saveWorkConfirmOpen,
    saveWorkConflictFailure,
    saveWorkConnectedResults,
    saveWorkNote,
    saveWorkDisabled,
    saveWorkError,
    saveWorkFailure,
    saveWorkHeaderAriaLabel,
    saveWorkHeaderVisible,
    saveWorkOperation,
    saveWorkOperationActive,
    saveWorkOutput,
    saveWorkRequiresUpdate,
    saveWorkRetryable,
    saveWorkReview,
    saveWorkSending,
    saveWorkStage,
    saveWorkStandInIdentity,
    saveWorkStatus,
    saveWorkTitle,
    saveWorkUnsaved,
    showSaveWorkActivity,
    updateBeforeSave,
    updateConflictRecovery,
    updateWorkDisabled
  };
}

export { useVibe64SessionSaveWork };
