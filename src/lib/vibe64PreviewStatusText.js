// What the Preview says while it has no page to show: its status, the work in
// flight, and the issue or notice that stopped it.
import {
  PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS,
  PROJECT_RUNTIME_IDLE_TIMEOUT_REASON
} from "@local/vibe64-terminals/shared/projectRuntimeDormancy";

const PROJECT_RUNTIME_IDLE_MINUTES = Math.round(PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS / 60000);

/**
 * The notice of a closed project: an idle close says so and that reopening restarts it; any other close, or one
 * whose reason is unknown, says only that the project is closed.
 */
function projectClosedNotice({ message = "", reason = "" } = {}) {
  if (reason === PROJECT_RUNTIME_IDLE_TIMEOUT_REASON) {
    return {
      message: `Vibe64 closes a project after ${PROJECT_RUNTIME_IDLE_MINUTES} minutes without activity. Reopen restarts it.`,
      title: `Closed after ${PROJECT_RUNTIME_IDLE_MINUTES} minutes idle`
    };
  }
  return {
    message: String(message || "Project is closed.").trim(),
    title: "Project is closed"
  };
}

function launchPreviewEmptyText({
  launchStatusText = "",
  launchStarting = false,
  loadError = "",
  loading = false,
  outputTargetsUnavailable = false,
  nonWebOutputsAvailable = false,
  previewInFlightText = "",
  previewManualStartAvailable = false,
  previewMessage = "",
  previewReason = "",
  previewStartUnavailableReason = "",
  previewState = "idle",
  terminalIsRunning = false
} = {}) {
  const message = String(previewMessage || "").trim();
  const inFlightText = String(previewInFlightText || "").trim();
  const startUnavailableReason = String(previewStartUnavailableReason || "").trim();
  if (previewState === "project_closed" && previewReason === PROJECT_RUNTIME_IDLE_TIMEOUT_REASON) {
    const notice = projectClosedNotice({ reason: previewReason });
    return `${notice.title}. ${notice.message}`;
  }
  if (["asleep", "failed", "project_closed", "stopped"].includes(previewState)) {
    return message || "Preview could not be opened.";
  }
  if (inFlightText) {
    return inFlightText;
  }
  if (launchStarting || previewState === "starting" || terminalIsRunning) {
    return "Preparing preview.";
  }
  if (startUnavailableReason) {
    return startUnavailableReason;
  }
  if (previewManualStartAvailable) {
    return "Preview is not running. Start it to see the app.";
  }
  if (launchStatusText) {
    return launchStatusText;
  }
  if (loadError) {
    return String(loadError || "").trim();
  }
  if (loading) {
    return "Checking preview status.";
  }
  if (outputTargetsUnavailable) {
    return "No runnable output is declared. You can continue working in the conversation.";
  }
  if (nonWebOutputsAvailable) {
    return "This project has no web preview. Use Run to choose an output; terminal output and downloads appear here.";
  }
  return "Preview will appear here when it is ready.";
}

function outputTargetLabel(outputTarget = null) {
  const label = String(outputTarget?.label || outputTarget?.id || "").trim();
  return label || "selected output target";
}

function launchPreviewInFlightText({
  workspacePreparing = false,
  activeOutputTarget = null,
  embeddedStartTarget = null,
  launchStarting = false,
  launchStartWaiting = "",
  launchWaiting = false,
  launchStatusText = "",
  loading = false,
  operationBusy = false,
  previewDisplayedAddress = "",
  previewEmbedUnavailableReason = "",
  previewLoadingOverlayVisible = false,
  previewUrl = "",
  terminalCanRestart = false,
  terminalCanRetry = false,
  terminalIsRunning = false
} = {}) {
  if (workspacePreparing) {
    return "Preparing workspace before Preview can start. Expand Preparing workspace to see progress. Preview will retry automatically when setup finishes.";
  }
  const embedUnavailableReason = String(previewEmbedUnavailableReason || "").trim();
  if (embedUnavailableReason) {
    return embedUnavailableReason;
  }
  const target = activeOutputTarget || embeddedStartTarget;
  const launchStatus = String(launchStatusText || "").trim();
  if (launchStarting) {
    const waiting = String(launchStartWaiting || "").trim();
    return `Starting preview: ${outputTargetLabel(embeddedStartTarget || activeOutputTarget)}.${waiting ? ` ${waiting}.` : ""}`;
  }
  if (launchWaiting) {
    return "Waiting for the current workspace operation to finish. Preview will retry automatically.";
  }
  if (operationBusy && terminalCanRestart) {
    return `Restarting preview: ${outputTargetLabel(target)}.`;
  }
  if (operationBusy && terminalCanRetry) {
    return `Retrying preview: ${outputTargetLabel(target)}.`;
  }
  if (operationBusy) {
    return `Trying preview: ${outputTargetLabel(embeddedStartTarget || activeOutputTarget)}.`;
  }
  if (terminalIsRunning && !previewUrl) {
    return `Waiting for preview URL from ${outputTargetLabel(target)}.`;
  }
  if (previewLoadingOverlayVisible && previewUrl) {
    const address = String(previewDisplayedAddress || "").trim();
    const page = address ? `: ${address}` : "";
    return `Loading preview page${page}. The server is ready; the browser is still loading the app.`;
  }
  if (loading) {
    return launchStatus || "Checking preview status.";
  }
  return "";
}

function launchPreviewStatusText({
  attempt = 0,
  loadError = "",
  loading = false
} = {}) {
  const count = Math.max(1, Number(attempt) || 1);
  const error = String(loadError || "").trim();
  if (error && loading) {
    return `Retrying preview status (attempt ${count}).`;
  }
  if (error) {
    return `Preview status request failed (attempt ${count}).`;
  }
  if (loading) {
    return `Checking preview status (attempt ${count}).`;
  }
  return "";
}

function launchPreviewIssue({
  launchError = "",
  message = "",
  state = "idle"
} = {}) {
  // Current readiness supersedes a failed, overlapping start request.
  if (state === "ready") {
    return null;
  }
  const operationError = String(launchError || "").trim();
  const text = String(message || "").trim();
  if (operationError) {
    return {
      message: operationError,
      title: "Preview could not be started"
    };
  }
  if (state === "stale") {
    return {
      message: text || "Server-side app files changed after this preview started. Restart preview to run the current code.",
      title: "Preview may be stale"
    };
  }
  if (state === "failed") {
    return {
      message: text || "Preview could not be opened.",
      title: "Preview could not be opened"
    };
  }
  if (state === "stopped") {
    return {
      message: text || "The preview process exited.",
      title: "Preview stopped"
    };
  }
  return null;
}

function launchPreviewNotice({
  launchError = "",
  message = "",
  reason = "",
  state = "idle"
} = {}) {
  const issue = launchPreviewIssue({
    launchError,
    message,
    state
  });
  if (state === "stale" && !String(launchError || "").trim()) {
    return null;
  }
  if (issue) {
    return issue;
  }
  if (state === "project_closed") {
    return projectClosedNotice({ message, reason });
  }
  // Idle cleanup put the Preview to sleep: nothing went wrong, and Start runs it again now.
  if (state === "asleep") {
    return {
      message: String(message || "").trim() || "Preview is asleep. It opens again when someone looks at it.",
      title: "Preview is asleep"
    };
  }
  return null;
}

/**
 * The label of the Preview's recovery button, in the pane's notice and the toolbar alike: Start preview for a Preview
 * stopped on purpose (its notice says to start it) or asleep, Retry preview when only the last run can be tried again, and
 * Restart preview otherwise.
 */
function launchPreviewRecoveryLabel({
  canRestart = false,
  canStart = false,
  state = "idle",
  terminalCanRestart = false,
  terminalCanRetry = false
} = {}) {
  if (state === "stopped" || state === "asleep") {
    return "Start preview";
  }
  return terminalCanRetry && !canRestart && !canStart && !terminalCanRestart
    ? "Retry preview"
    : "Restart preview";
}

export {
  launchPreviewEmptyText,
  launchPreviewInFlightText,
  launchPreviewIssue,
  launchPreviewNotice,
  launchPreviewRecoveryLabel,
  launchPreviewStatusText
};
