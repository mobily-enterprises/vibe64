import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";

// Session-change reasons, as the sessions and terminals servers publish them,
// after which a session's repository status may differ.
const REPOSITORY_STATUS_SESSION_REASONS = new Set([
  "claude-stream-turn-idle",
  "codex-app-server-turn-idle",
  "opencode-server-turn-idle",
  "repository-canonical-changed",
  "session-pull-request",
  "session-repository-checked",
  "session-save-completed",
  "session-save-failed",
  "session-save-started",
  "session-save-update-required",
  "session-starter-applied",
  "session-turn-checkpoint-failed",
  "session-turn-checkpoint-updated",
  "session-update-completed",
  "session-update-failed",
  "session-update-started"
]);

// The server's update probe could not check a session; the payload carries
// repositoryUpdateCheckError. Only the session's repository status shows it.
const REPOSITORY_UPDATE_CHECK_FAILED_REASON = "session-repository-check-failed";

const REPOSITORY_CANONICAL_RECHECK_REASONS = new Set([
  "repository-canonical-changed",
  "session-pull-request",
  "session-save-failed",
  "session-save-update-required",
  "session-update-failed"
]);

// A realtime payload is the server's event object; anything else names no session and no reason.
function repositoryStatusSessionId(payload = {}) {
  const event = normalizeObject(payload);
  return String(event.sessionId || event.session?.sessionId || "").trim();
}

function repositoryStatusRealtimeShouldRefresh(payload = {}) {
  return REPOSITORY_STATUS_SESSION_REASONS.has(String(normalizeObject(payload).reason || "").trim());
}

function repositoryStatusRealtimeNeedsCanonicalCheck(payload = {}) {
  return REPOSITORY_CANONICAL_RECHECK_REASONS.has(String(normalizeObject(payload).reason || "").trim());
}

/**
 * Whether a session's work answer already shows what its update check found:
 * the same saved version, head and versions behind, with the newer versions
 * named, and for a session the check found current, the base the check moves
 * there. A session with connected copies is read again, since its answer does
 * not name each copy's saved version.
 * @param {Record<string, any> | null | undefined} workState
 * @param {Record<string, any>} check
 */
function workAnswerShowsUpdateCheck(workState, check) {
  const work = normalizeObject(workState);
  const result = normalizeObject(check);
  const canonicalCommit = String(result.canonicalCommit || "").trim();
  const sessionHead = String(result.sessionHead || "").trim();
  const behind = Number(result.behind || 0);
  return Boolean(canonicalCommit && sessionHead) && work.loading !== true && !work.error &&
    work.updateStatusPending !== true && work.canonicalCommit === canonicalCommit &&
    work.sessionHead === sessionHead && Number(work.behind || 0) === behind &&
    Boolean(work.updateAvailable) === Boolean(result.updateAvailable) &&
    (behind > 0 ? Array.isArray(work.newerSaved?.incomingVersions) : work.baseCommit === canonicalCommit) &&
    !result.connected?.length && !work.connected?.length;
}

export {
  REPOSITORY_CANONICAL_RECHECK_REASONS,
  REPOSITORY_STATUS_SESSION_REASONS,
  REPOSITORY_UPDATE_CHECK_FAILED_REASON,
  repositoryStatusRealtimeNeedsCanonicalCheck,
  repositoryStatusRealtimeShouldRefresh,
  repositoryStatusSessionId,
  workAnswerShowsUpdateCheck
};
