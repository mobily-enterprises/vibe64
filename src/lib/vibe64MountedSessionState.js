import {
  vibe64SessionRevision
} from "@/lib/vibe64SessionViewModel.js";

function sessionRecordHasDetailProjection(session = null) {
  return Boolean(
    session &&
    typeof session === "object" &&
    Object.hasOwn(session, "agentSession")
  );
}

function sessionRecordHasActiveAgentWork(session = null) {
  return (session?.agentSession?.turn?.active ?? session?.agentActivity?.active) === true;
}

// Agent work the session really shows: an active turn the server still
// observes. A turn whose observation was lost may already have ended.
function sessionRecordHasLiveAgentWork(session = null) {
  const turn = session?.agentSession?.turn;
  const activity = turn?.active === undefined ? session?.agentActivity : turn;
  return activity?.active === true && activity.status !== "observation_lost";
}

function sessionRecordMatchesId(session = null, sessionId = "") {
  const normalizedSessionId = String(sessionId || "").trim();
  return Boolean(
    normalizedSessionId &&
    session?.sessionId === normalizedSessionId &&
    session?.ok !== false
  );
}

function latestSessionDetailRecord(current = null, candidate = null, sessionId = "") {
  if (
    !sessionRecordMatchesId(candidate, sessionId)
  ) {
    return current;
  }
  if (!sessionRecordMatchesId(current, sessionId)) {
    return candidate;
  }
  const currentRevision = vibe64SessionRevision(current);
  const candidateRevision = vibe64SessionRevision(candidate);
  if (
    currentRevision !== null &&
    candidateRevision !== null &&
    candidateRevision < currentRevision
  ) {
    return current;
  }
  return candidate;
}

function mountedSessionRecord(detailSession = null, listSession = null, sessionId = "") {
  const normalizedSessionId = String(sessionId || "").trim();
  const listSessionMatches = sessionRecordMatchesId(listSession, normalizedSessionId);
  if (!sessionRecordMatchesId(detailSession, normalizedSessionId)) {
    return listSessionMatches ? listSession : null;
  }
  const detailRevision = vibe64SessionRevision(detailSession);
  const listRevision = vibe64SessionRevision(listSession);
  if (listSessionMatches && listRevision !== null && detailRevision !== null && listRevision > detailRevision) {
    if (
      sessionRecordHasDetailProjection(detailSession) &&
      !sessionRecordHasDetailProjection(listSession)
    ) {
      return detailSession;
    }
    return listSession;
  }
  return detailSession;
}

function mountedSessionDetailRefreshReason(detailSession = null, listSession = null, sessionId = "") {
  const normalizedSessionId = String(sessionId || "").trim();
  if (
    !sessionRecordMatchesId(detailSession, normalizedSessionId) ||
    !sessionRecordMatchesId(listSession, normalizedSessionId)
  ) {
    return "";
  }
  const detailRevision = vibe64SessionRevision(detailSession);
  const listRevision = vibe64SessionRevision(listSession);
  if (
    listRevision !== null &&
    detailRevision !== null &&
    listRevision > detailRevision &&
    sessionRecordHasDetailProjection(detailSession) &&
    !sessionRecordHasDetailProjection(listSession)
  ) {
    return "newer_summary_without_detail";
  }
  return "";
}

function mountedSessionDetailLoadState({
  detailSession = null,
  fetching = false,
  listSession = null,
  loadError = "",
  loading = false,
  sessionId = ""
} = {}) {
  const normalizedSessionId = String(sessionId || "").trim();
  const hasDetail = sessionRecordMatchesId(detailSession, normalizedSessionId);
  const hasSummary = sessionRecordMatchesId(listSession, normalizedSessionId);
  const error = String(loadError || "").trim();
  if (!normalizedSessionId) {
    return {
      error: "",
      label: "",
      loading: false,
      ready: false,
      restoring: false,
      sessionId: "",
      state: "summaryOnly"
    };
  }
  if (error && !hasDetail) {
    return {
      error,
      label: "Session could not load.",
      loading: false,
      ready: false,
      restoring: false,
      sessionId: normalizedSessionId,
      state: "detailError"
    };
  }
  if (hasDetail) {
    return {
      error: "",
      label: "",
      loading: false,
      ready: true,
      refreshing: Boolean(fetching || loading),
      restoring: false,
      sessionId: normalizedSessionId,
      state: "detailReady"
    };
  }
  if (loading || fetching) {
    return {
      error: "",
      label: "Loading session...",
      loading: true,
      ready: false,
      restoring: false,
      sessionId: normalizedSessionId,
      state: "detailLoading"
    };
  }
  return {
    error: "",
    label: hasSummary ? "Session could not load." : "Loading session...",
    loading: false,
    ready: false,
    restoring: false,
    sessionId: normalizedSessionId,
    state: "summaryOnly"
  };
}

// A main-chat routing save changes only the session's routing request, which its change carries with the session
// revision that holds it (assistantRoutingRecords.js). The chat shows the request from the change until a read of the
// session at that revision or a later one holds it; a temporary chat's request is its conversation's, and a change no
// revision orders cannot be placed among the session's reads.
function routingRequestRealtimeOverlayFromPayload(payload = {}, sessionId = "") {
  const changedSessionId = String(payload.sessionId || payload.entityId || "").trim();
  const request = payload.assistantRoutingRequest;
  const revision = Number(payload.revision);
  if (!changedSessionId || changedSessionId !== String(sessionId || "").trim() || payload.reason !== "assistant-routing-changed" ||
      payload.conversationId || !request || typeof request !== "object" || Array.isArray(request) ||
      !Number.isSafeInteger(revision) || revision < 0) {
    return null;
  }
  return { request, revision, sessionId: changedSessionId };
}

function latestRoutingRequestRealtimeOverlay(current = null, candidate = null) {
  return candidate && (!current || candidate.revision > current.revision) ? candidate : current;
}

function sessionWithRoutingRequestOverlay(session = null, overlay = null) {
  const revision = vibe64SessionRevision(session);
  if (!session || !overlay || session.ok === false || session.sessionId !== overlay.sessionId ||
      revision !== null && overlay.revision <= revision) {
    return session;
  }
  return { ...session, metadata: { ...session.metadata, assistant_routing_request: JSON.stringify(overlay.request) } };
}

// The server's clientRefresh names the reads a change invalidates; a read it
// does not mention is invalidated. `read` is the session read this caller owns.
// A routing save the chat shows from its change reads neither the session's
// detail nor its renewal state, which it does not change.
function mountedSessionRealtimeShouldRefresh({ payload = {} } = {}, sessionId = "", read = "includeDetail") {
  const changedSessionId = String(payload.sessionId || payload.entityId || "").trim();
  if (!changedSessionId || changedSessionId !== String(sessionId || "").trim()) {
    return false;
  }
  if (read === "includeDetail" && routingRequestRealtimeOverlayFromPayload(payload, sessionId)) {
    return false;
  }
  return payload.clientRefresh?.[read] !== false;
}

// A conversation reads its goal again when a goal changes, and when routing's goal operations change its pin or write
// their notices, or a delivery switches the session's assistant. A routing save changes neither the goal nor its pin.
const CONVERSATION_GOAL_REASONS = Object.freeze(["codex-goal", "claude-goal", "assistant-routing-changed"]);

function conversationGoalRealtimeShouldRefresh({ payload = {} } = {}, { projectSlug = "", sessionId = "" } = {}) {
  return payload.projectSlug === projectSlug && payload.sessionId === sessionId &&
    CONVERSATION_GOAL_REASONS.includes(payload.reason) && !routingRequestRealtimeOverlayFromPayload(payload, sessionId);
}

export {
  conversationGoalRealtimeShouldRefresh,
  latestRoutingRequestRealtimeOverlay,
  latestSessionDetailRecord,
  mountedSessionDetailLoadState,
  mountedSessionDetailRefreshReason,
  mountedSessionRealtimeShouldRefresh,
  mountedSessionRecord,
  routingRequestRealtimeOverlayFromPayload,
  sessionRecordHasActiveAgentWork,
  sessionRecordHasDetailProjection,
  sessionRecordHasLiveAgentWork,
  sessionWithRoutingRequestOverlay
};
