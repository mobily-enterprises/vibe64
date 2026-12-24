import { sessionWorkChanges } from "@local/vibe64-terminals/shared/sessionWorkChanges";
import { SESSION_WORK_PROBLEM_LABEL, sessionWorkProblem } from "@local/vibe64-terminals/shared/sessionWorkProblem";
import { newerSavedText } from "@/lib/vibe64NewerSavedText.js";

// One owner for a session's repository work state: the derivation from the
// session work snapshot, and the label and icon each state is shown with.
const REPOSITORY_WORK_STATE_PRESENTATION = Object.freeze({
  checking: Object.freeze({ icon: "$pending", label: "Checking whether work is saved" }),
  fixing: Object.freeze({ icon: "$pending", label: "Being fixed with AI" }),
  needs_help: Object.freeze({ icon: "$error", label: SESSION_WORK_PROBLEM_LABEL }),
  saved: Object.freeze({ icon: "$checkCircle", label: "All work is saved" }),
  saving: Object.freeze({ icon: "$pending", label: "Saving work" }),
  unavailable: Object.freeze({ icon: "$error", label: "Save status is unavailable" }),
  unsaved: Object.freeze({ icon: "$saveAs", label: "" }),
  update_available: Object.freeze({ icon: "$cloudDownload", label: "Update available" }),
  updating: Object.freeze({ icon: "$pending", label: "Updating session" })
});

/**
 * What Save does to the connections lock, a change no changed file shows: each composition pin the lock is behind
 * on, as the server's answer for the session names it (`pinsToRecord`), such as a connected copy Update moved, from
 * which commit to which. "" when there is none.
 * @param {{ pinsToRecord?: Array<{ fullName: string, from?: string, commit: string }> } | null} workState
 */
function sessionPinsToRecordLabel(workState = null) {
  const { pinMoves } = sessionWorkChanges(workState);
  return pinMoves ? `Save moves ${pinMoves}` : "";
}

/**
 * What the tab's projection of an unsaved session says beyond its count: its changed files and each pin Save would
 * move, "" when there is no pin, since the count then says it all.
 * @param {{ changedCount?: number, pinsToRecord?: Array<object> } | null} workState the projection
 */
function projectedChangesDetail(workState = null) {
  const pins = Array.isArray(workState?.pinsToRecord) ? workState.pinsToRecord : [];
  const ownFileCount = Math.max(0, Number(workState?.changedCount || 0) - pins.length);
  return sessionWorkChanges({ pinsToRecord: pins }, { ownFileCount }).detail;
}

/**
 * The Save button's title when Save can act: what it does, and the pins it records.
 * @param {object | null} workState the server's answer for the session
 */
function saveWorkReadyTitle(workState = null) {
  const pins = sessionPinsToRecordLabel(workState);
  return pins ? `Review changes and choose where to commit them. ${pins}.` : "Review changes and choose where to commit them";
}

function sessionRepositoryWorkState(workState = null) {
  const source = workState && typeof workState === "object" ? workState : {};
  // What every state carries: when it was checked and, once the server has
  // resolved it, where the session's Save goes.
  const freshness = {
    checkedAt: String(source.checkedAt || ""),
    ...(source.updateStatusPending === true ? { updateStatusPending: true } : {}),
    ...(source.destination && typeof source.destination === "object" ? { destination: source.destination } : {}),
    // A session saving to another branch: how many commits of the project's branch it lacks.
    ...(source.mainBehind?.behind > 0 ? { mainBehind: { branch: String(source.mainBehind.branch), behind: source.mainBehind.behind } } : {})
  };
  const operationStatus = String(source.operation?.status || "").trim();
  const updateStatus = String(source.updateOperation?.status || "").trim();
  if (operationStatus === "running") {
    return {
      ...freshness,
      state: "saving"
    };
  }
  if (updateStatus === "running") {
    return {
      ...freshness,
      state: "updating"
    };
  }
  // An AI task is repairing the repository; Save and Update wait for it, so it is working, not needing help.
  if (source.repositoryAiTask?.title) {
    return {
      ...freshness,
      repositoryAiTask: { message: String(source.repositoryAiTask.message || ""), title: String(source.repositoryAiTask.title) },
      state: "fixing",
      updateAvailable: source.updateAvailable === true
    };
  }
  const problem = sessionWorkProblem(source);
  if (problem) {
    return {
      ...freshness,
      problem: { message: problem.message, nextStep: problem.nextStep, operation: problem.operation },
      state: "needs_help",
      updateAvailable: source.updateAvailable === true
    };
  }
  if ((source.loading || source.unsaved === null || source.unsaved === undefined) && source.updateAvailable !== true) {
    return {
      ...freshness,
      state: source.error ? "unavailable" : "checking"
    };
  }
  // The changes Save would save: the session's changed files, its connected copies' and each pin it would move.
  const changedCount = sessionWorkChanges(source).count;
  // What main's newer saved versions are, for the tab to say when Update is available.
  const newer = source.updateAvailable === true && source.newerSaved ? { newerSaved: source.newerSaved } : {};
  if (source.unsaved === true) {
    return {
      changedCount,
      ...freshness,
      ...newer,
      ...(source.pinsToRecord?.length ? { pinsToRecord: source.pinsToRecord } : {}),
      state: "unsaved",
      updateAvailable: source.updateAvailable === true
    };
  }
  return {
    ...freshness,
    ...(source.error ? {} : newer),
    state: source.error
      ? "unavailable"
      : (source.updateAvailable === true ? "update_available" : "saved")
  };
}

function repositoryWorkState(sessionItem = {}) {
  const state = String(sessionItem.repositoryWorkState?.state || "checking");
  return Object.hasOwn(REPOSITORY_WORK_STATE_PRESENTATION, state) ? state : "checking";
}

// The assistant can change source until its turn ends, so "saved" is only the
// last check's result while the session reports assistant work.
function repositoryWorkStateProvisional(sessionItem = {}) {
  return sessionItem.agentThinking === true && repositoryWorkState(sessionItem) === "saved";
}

function repositoryWorkStateLabel(sessionItem = {}) {
  if (repositoryWorkStateProvisional(sessionItem)) {
    return "All work was saved at the last check; the assistant is still working";
  }
  const state = repositoryWorkState(sessionItem);
  if (state === "unsaved") {
    const changedCount = Number(sessionItem.repositoryWorkState?.changedCount || 0);
    const changeLabel = changedCount === 1 ? "1 change" : `${changedCount || "Unsaved"} changes`;
    return sessionItem.repositoryWorkState?.updateAvailable
      ? `${changeLabel}; update available`
      : changeLabel;
  }
  return REPOSITORY_WORK_STATE_PRESENTATION[state].label;
}

// The stored reason a session's repository needs help and what to do next.
function repositoryWorkStateProblem(sessionItem = {}) {
  const problem = sessionItem.repositoryWorkState?.problem;
  return repositoryWorkState(sessionItem) === "needs_help" && problem?.message ? problem : null;
}

// The label with its reason, for the tab's icon tooltip and accessible name.
function repositoryWorkStateDescription(sessionItem = {}) {
  const label = repositoryWorkStateLabel(sessionItem);
  const problem = repositoryWorkStateProblem(sessionItem);
  if (problem) return `${label}: ${problem.message} ${problem.nextStep}`;
  const state = repositoryWorkState(sessionItem);
  const workState = sessionItem.repositoryWorkState;
  // Update available: how many newer saved versions main has, when, from whom and how many files, then Update.
  const newer = ["unsaved", "update_available"].includes(state)
    ? newerSavedText(workState?.newerSaved, { selfSessionId: sessionItem.sessionId, unsaved: state === "unsaved" }) : "";
  const reason = state === "fixing" ? workState?.repositoryAiTask?.message
    : state === "unsaved" ? [projectedChangesDetail(workState), newer].filter(Boolean).join(". ") : newer;
  return reason ? `${label}: ${reason}` : label;
}

function repositoryWorkStateIcon(sessionItem = {}) {
  return REPOSITORY_WORK_STATE_PRESENTATION[repositoryWorkState(sessionItem)].icon;
}

// Archiving keeps unsaved work only in the archive, which cannot restore source,
// so the confirmation says when the project does not have this session's work yet.
function sessionArchiveWorkNotice(workState = null) {
  const state = repositoryWorkState({ repositoryWorkState: workState });
  if (state === "saved" || state === "update_available") return null;
  const archiveOnly = "Archiving keeps them only in the session archive, which cannot restore them to the project.";
  if (state === "unsaved") {
    const changedCount = Number(workState?.changedCount || 0);
    const changes = changedCount === 1 ? "1 unsaved change" : `${changedCount || "some"} unsaved changes`;
    // A pin Save would move is named, since no file shows it; changed files alone need only their count.
    const detail = projectedChangesDetail(workState);
    return {
      confirmLabel: "Archive without saving",
      kind: "unsaved",
      message: `This session has ${changes} that the project does not have yet${detail ? `: ${detail}` : ""}. ${archiveOnly} To keep them, choose Cancel and use Save first.`
    };
  }
  return {
    confirmLabel: "Archive session",
    kind: "unconfirmed",
    message: `Vibe64 has not confirmed that this session's work is saved. Any unsaved changes are not in the project. ${archiveOnly}`
  };
}

export {
  repositoryWorkState,
  repositoryWorkStateDescription,
  repositoryWorkStateIcon,
  repositoryWorkStateLabel,
  repositoryWorkStateProblem,
  repositoryWorkStateProvisional,
  saveWorkReadyTitle,
  sessionArchiveWorkNotice,
  sessionRepositoryWorkState
};
