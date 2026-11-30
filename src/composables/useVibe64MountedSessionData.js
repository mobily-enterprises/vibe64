import { computed, onScopeDispose, ref, watch } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import {
  useRealtimeEvent,
  useRealtimeSocket
} from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { reconnectSocketIoClient } from "@jskit-ai/realtime/client/runtime";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { VIBE64_ASSISTANT_ACCESS_ERROR_CODES } from "@local/vibe64-runtime/shared";
import { VIBE64_CONNECTIONS_CHANGED_EVENT } from "@/lib/studioGateApi.js";
import { refetchEndpointResource } from "@/lib/vibe64EndpointResourceRefetch.js";
import { followHeldRequest } from "@/lib/vibe64HeldRequest.js";
import {
  useVibe64ProjectSlug
} from "@/composables/useVibe64ProjectScope.js";
import {
  agentTurnRealtimeOverlayFromPayload,
  latestAgentTurnRealtimeOverlay,
  sessionWithAgentTurnRealtimeOverlay
} from "@/lib/vibe64AgentTurnRealtimeOverlay.js";
import {
  latestRoutingRequestRealtimeOverlay,
  latestSessionDetailRecord,
  mountedSessionDetailLoadState,
  mountedSessionDetailRefreshReason,
  mountedSessionRealtimeShouldRefresh,
  mountedSessionRecord,
  routingRequestRealtimeOverlayFromPayload,
  sessionRecordHasActiveAgentWork,
  sessionWithRoutingRequestOverlay
} from "@/lib/vibe64MountedSessionState.js";
import {
  enrichVibe64SessionForDisplay
} from "@/lib/vibe64SessionPanelModel.js";
import {
  VIBE64_SESSION_CHANGED_EVENT,
  VIBE64_SURFACE_ID,
  vibe64SessionEventMatchesScope,
  vibe64SessionPath,
  vibe64SessionQueryKey
} from "@/lib/vibe64SessionRequestConfig.js";
import {
  vibe64SessionDebugDurationMs,
  vibe64SessionDebugError,
  vibe64SessionDebugLog,
  vibe64SessionDebugSummary
} from "@/lib/vibe64SessionDebugLog.js";
import {
  vibe64SessionRevision
} from "@/lib/vibe64SessionViewModel.js";
import {
  readRefOrGetterValue
} from "@/lib/vueRefOrGetterValue.js";

// A preparation the server still holds (it answers within two seconds that it is preparing) is repeated at once for
// its first answers, which a cold start usually ends within, then after waits that double to eight seconds. The pace
// carries over to the checks that follow a timeout, so a preparation that never ends costs about five requests a check.
const HELD_PREPARATION_DELAYS_MS = Object.freeze([0, 0, 0, 0, 1_000, 2_000, 4_000, 8_000]);
// Automatic checks after a failed one, about eleven minutes of them for a preparation that never ends. The person's
// Retry connection, a reconnect, an account or selection change, or the tab shown again checks again.
const MAX_AUTOMATIC_CHECK_RETRIES = 10;
const STILL_STARTING = "The assistant is still starting.";

function useVibe64MountedSessionData({
  active = false,
  projectSlug: projectSlugInput,
  sessionId,
  sessionsApiPath,
  summarySession = null
} = {}) {
  const projectSlug = projectSlugInput === undefined ? useVibe64ProjectSlug()
    : computed(() => readRefOrGetterValue(projectSlugInput));
  const detailRecord = ref(null);
  const agentTurnOverlay = ref(null);
  const routingRequestOverlay = ref(null);
  const agentConnectionStatus = ref("initializing");
  const agentConnectionError = ref("");
  const mountedActive = computed(() => readRefOrGetterValue(active) === true);
  const activeSessionId = computed(() => String(readRefOrGetterValue(sessionId) || "").trim());
  const activeSessionsApiPath = computed(() => String(readRefOrGetterValue(sessionsApiPath) || "").trim());
  const listSession = computed(() => {
    const session = readRefOrGetterValue(summarySession);
    return session?.sessionId === activeSessionId.value ? session : null;
  });
  const detailPath = computed(() => (
    activeSessionId.value && activeSessionsApiPath.value
      ? vibe64SessionPath(activeSessionsApiPath.value, activeSessionId.value)
      : ""
  ));
  const detailQueryKey = computed(() => [
    ...vibe64SessionQueryKey(
      VIBE64_SURFACE_ID,
      ROUTE_VISIBILITY_PUBLIC,
      projectSlug.value
    ),
    activeSessionId.value,
    "detail"
  ]);
  const detailResource = useEndpointResource({
    enabled: computed(() => Boolean(activeSessionId.value && activeSessionsApiPath.value)),
    fallbackLoadError: "Vibe64 session could not be loaded.",
    path: detailPath,
    queryKey: detailQueryKey,
    queryOptions: {
      queryFn: ({ signal }) => getHttpWebClient().request(detailPath.value, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      }),
      // The HTTP client already retries reads; reconciliation retries after
      // the deadline. Keep the query layer from adding another retry loop.
      retry: false,
      refetchOnMount: "always",
      refetchOnWindowFocus: false
    },
    readMethod: "GET",
    realtime: {
      event: VIBE64_SESSION_CHANGED_EVENT,
      matches: ({ payload = {} } = {}) => vibe64SessionEventMatchesScope(payload, { projectSlug: projectSlug.value }) &&
        mountedSessionRealtimeShouldRefresh({ payload }, activeSessionId.value)
    },
    refreshOnPull: true,
    requestRecoveryLabel: "Vibe64 session"
  });
  const detailState = computed(() => mountedSessionDetailLoadState({
    detailSession: detailRecord.value,
    fetching: Boolean(detailResource.isFetching?.value),
    listSession: listSession.value,
    loadError: detailResource.loadError?.value || "",
    loading: Boolean(detailResource.isLoading?.value || detailResource.isInitialLoading?.value),
    sessionId: activeSessionId.value
  }));
  const baseSession = computed(() => mountedSessionRecord(
    detailRecord.value,
    listSession.value,
    activeSessionId.value
  ));
  const session = computed(() => enrichVibe64SessionForDisplay(
    sessionWithAgentTurnRealtimeOverlay(
      sessionWithRoutingRequestOverlay(baseSession.value, routingRequestOverlay.value),
      agentTurnOverlay.value
    )
  ));

  let refreshInFlight = null;

  function acceptSessionResponse(candidate = null) {
    const nextRecord = latestSessionDetailRecord(
      detailRecord.value,
      candidate,
      activeSessionId.value
    );
    if (!nextRecord || nextRecord === detailRecord.value) {
      return false;
    }
    detailRecord.value = nextRecord;
    const canonicalRevision = vibe64SessionRevision(nextRecord);
    if (
      canonicalRevision !== null &&
      canonicalRevision >= Number(agentTurnOverlay.value?.revision)
    ) {
      agentTurnOverlay.value = null;
    }
    if (canonicalRevision !== null && canonicalRevision >= Number(routingRequestOverlay.value?.revision)) {
      routingRequestOverlay.value = null;
    }
    return true;
  }

  async function refresh(options = {}) {
    const reason = typeof options === "string" ? options : String(options.reason || "");
    if (!activeSessionId.value || !activeSessionsApiPath.value) {
      return null;
    }
    if (refreshInFlight) {
      return refreshInFlight;
    }
    const startedAtMs = Date.now();
    vibe64SessionDebugLog("client.mountedSession.refresh.start", {
      reason,
      sessionId: activeSessionId.value
    });
    refreshInFlight = Promise.resolve(refetchEndpointResource(detailResource));
    try {
      const result = await refreshInFlight;
      vibe64SessionDebugLog("client.mountedSession.refresh.done", {
        ...vibe64SessionDebugSummary(session.value || {}),
        durationMs: vibe64SessionDebugDurationMs(startedAtMs),
        reason,
        sessionId: activeSessionId.value
      });
      return result;
    } catch (error) {
      vibe64SessionDebugLog("client.mountedSession.refresh.error", {
        durationMs: vibe64SessionDebugDurationMs(startedAtMs),
        error: vibe64SessionDebugError(error),
        reason,
        sessionId: activeSessionId.value
      });
      throw error;
    } finally {
      refreshInFlight = null;
    }
  }

  function refreshInBackground(reason = "") {
    void refresh({ reason }).catch(() => {
      // The mounted host retains its last usable snapshot and exposes the resource error.
    });
  }

  useRealtimeEvent({
    enabled: computed(() => Boolean(activeSessionId.value)),
    event: VIBE64_SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => Boolean(
      agentTurnRealtimeOverlayFromPayload(payload, activeSessionId.value)
    ),
    onEvent: ({ payload = {} } = {}) => {
      const overlay = agentTurnRealtimeOverlayFromPayload(payload, activeSessionId.value);
      if (!overlay) {
        return;
      }
      agentTurnOverlay.value = latestAgentTurnRealtimeOverlay(
        agentTurnOverlay.value,
        overlay
      );
      vibe64SessionDebugLog("client.mountedSession.agentTurn", {
        active: overlay.active === true,
        reason: overlay.reason,
        sessionId: overlay.sessionId,
        threadId: String(overlay.agentSession?.thread?.id || ""),
        turnId: String(overlay.agentSession?.turn?.id || "")
      });
    }
  });

  // The chat's routing request, from each main-chat routing save's change (mountedSessionRealtimeShouldRefresh).
  useRealtimeEvent({
    enabled: computed(() => Boolean(activeSessionId.value)),
    event: VIBE64_SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => vibe64SessionEventMatchesScope(payload, { projectSlug: projectSlug.value }) &&
      Boolean(routingRequestRealtimeOverlayFromPayload(payload, activeSessionId.value)),
    onEvent: ({ payload = {} } = {}) => {
      routingRequestOverlay.value = latestRoutingRequestRealtimeOverlay(
        routingRequestOverlay.value,
        routingRequestRealtimeOverlayFromPayload(payload, activeSessionId.value)
      );
    }
  });

  const realtimeSocket = useRealtimeSocket();
  let connectionGeneration = realtimeSocket.connected ? 1 : 0;
  let reconciliationInFlight = null;
  let reconciliationController = null;
  let reconciliationRetryTimer = null;
  let reconciliationRetryDelay = 1_000;
  let automaticCheckRetries = 0;
  let heldPreparationAnswers = 0;
  let disposed = false;

  function clearReconciliationRetry() {
    clearTimeout(reconciliationRetryTimer);
    reconciliationRetryTimer = null;
  }

  // A verified assistant or a new connection starts the pace and the automatic checks again.
  function resetReconciliationPace() {
    reconciliationRetryDelay = 1_000;
    automaticCheckRetries = 0;
    heldPreparationAnswers = 0;
  }

  function scheduleReconciliationRetry() {
    clearReconciliationRetry();
    if (disposed || !realtimeSocket.connected || globalThis.document?.hidden) {
      return;
    }
    if (automaticCheckRetries >= MAX_AUTOMATIC_CHECK_RETRIES) {
      // The notice keeps the last check's reason and says how to check again.
      agentConnectionError.value = `${agentConnectionError.value} Choose Retry connection to check again.`.trim();
      return;
    }
    automaticCheckRetries += 1;
    reconciliationRetryTimer = setTimeout(() => {
      reconciliationRetryTimer = null;
      if (!globalThis.document?.hidden) {
        void reconcileMountedAgentSession("retry");
      }
    }, reconciliationRetryDelay);
    reconciliationRetryDelay = Math.min(reconciliationRetryDelay * 2, 30_000);
  }

  // Provider preparation belongs to the selected view and connection
  // lifecycle, never passive session reads or status polling. The selected
  // view starts its provider before the first message, while a reconnect also
  // resumes any provider thread that still has active work.
  async function reconcileMountedAgentSession(reason = "realtime-connect") {
    if (disposed || !realtimeSocket.connected || !activeSessionId.value || !activeSessionsApiPath.value) {
      return null;
    }
    if (reconciliationInFlight) {
      return reconciliationInFlight;
    }
    clearReconciliationRetry();
    const generation = connectionGeneration;
    const controller = new AbortController();
    reconciliationController = controller;
    const currentConnection = () => (
      !disposed && realtimeSocket.connected && generation === connectionGeneration
    );
    // Whether the server's last answer said the assistant is still preparing: a check that times out then says so.
    let stillPreparing = false;
    const timeout = setTimeout(() => {
      controller.abort(new Error(stillPreparing ? STILL_STARTING : "Assistant status check timed out."));
    }, 45_000);
    const cancelled = new Promise((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    // Rechecking a healthy connection does not restart the assistant. Keep
    // confirmed activity visible until the check actually reports a problem.
    if (agentConnectionStatus.value !== "connected") {
      agentConnectionStatus.value = ["disconnected", "reconnecting", "unknown", "reconciling", "unavailable", "failed"]
        .includes(agentConnectionStatus.value)
        ? "reconciling"
        : "initializing";
    }
    vibe64SessionDebugLog("client.mountedSession.agentConnection.check", {
      reason,
      sessionId: activeSessionId.value,
      status: agentConnectionStatus.value
    });
    const checking = (async () => {
      if (mountedActive.value) {
        // The selected provider verifies current access and session state itself.
        // A slow display read must not delay or replace that verification.
        refreshInBackground(reason);
      } else {
        const refreshed = await refresh({ reason });
        if (!currentConnection() || controller.signal.aborted) {
          return null;
        }
        if (refreshed?.isError) {
          throw refreshed.error;
        }
      }
      const recoveringActiveAgentWork = sessionRecordHasActiveAgentWork(session.value);
      if (!mountedActive.value && !recoveringActiveAgentWork) {
        // A hidden idle session needs only the missed state after reconnect.
        // Prepare its provider if it is selected later, not on every tab switch.
        agentConnectionStatus.value = "initializing";
        return session.value;
      }
      const preparePath = vibe64SessionPath(
        activeSessionsApiPath.value,
        activeSessionId.value,
        "/agent-session"
      );
      // A cold assistant can outlast the hosted edge's minute: the server answers that it is preparing, and the same
      // request is repeated, at a slowing pace (HELD_PREPARATION_DELAYS_MS), also after an answer that never came
      // back, until the assistant is ready. A cancelled check stops repeating, at once during a wait.
      const result = await followHeldRequest(async () => {
        if (controller.signal.aborted) throw new Error("The assistant check was cancelled.");
        // The session on screen goes first among those a restart left at work, also once the person switches to it.
        const answer = await getHttpWebClient().request(preparePath, {
          body: mountedActive.value ? { onScreen: true } : {},
          method: "POST",
          signal: controller.signal
        });
        stillPreparing = answer?.preparing === true;
        return answer;
      }, {
        heldAs: "preparing",
        heldDelay: () => HELD_PREPARATION_DELAYS_MS[
          Math.min(heldPreparationAnswers++, HELD_PREPARATION_DELAYS_MS.length - 1)
        ],
        lostContact: "Vibe64 could not be reached to start the assistant. Please retry.",
        notWorded: "The assistant could not be started. Please retry.",
        signal: controller.signal
      });
      if (result?.ok !== true) {
        throw Object.assign(new Error(result?.error || "Assistant status could not be reconciled."), {
          code: result?.code
        });
      }
      if (currentConnection() && !controller.signal.aborted) {
        agentConnectionStatus.value = "connected";
        agentConnectionError.value = "";
        resetReconciliationPace();
        // Provider verification has succeeded. A failed display refresh must
        // not turn that success into an unknown provider status.
        if (recoveringActiveAgentWork) {
          refreshInBackground("agent-session-reconciled");
        }
      }
      return session.value;
    })();
    reconciliationInFlight = Promise.race([checking, cancelled]).catch((error) => {
      if (currentConnection()) {
        if (error?.code === VIBE64_ASSISTANT_ACCESS_ERROR_CODES.RESTRICTED) {
          agentConnectionStatus.value = "restricted";
          agentConnectionError.value = "";
          return null;
        }
        agentConnectionError.value = String(error?.message || "The assistant could not be started. Please retry.");
        if (error?.code === VIBE64_ASSISTANT_ACCESS_ERROR_CODES.UNAVAILABLE) {
          agentConnectionStatus.value = "unavailable";
        } else if (["vibe64_agent_control_path_too_long", "vibe64_agent_control_recovery_failed", "vibe64_codex_history_unsupported",
          "vibe64_session_archived"].includes(error?.code)) {
          agentConnectionStatus.value = "failed";
        } else {
          agentConnectionStatus.value = "unknown";
          scheduleReconciliationRetry();
        }
        console.warn("Vibe64 assistant status check failed.", {
          code: String(error?.code || ""),
          message: String(error?.message || ""),
          reason,
          sessionId: activeSessionId.value
        });
      }
      vibe64SessionDebugLog("client.mountedSession.agentConnection.error", {
        error: vibe64SessionDebugError(error),
        reason,
        sessionId: activeSessionId.value
      });
      return null;
    }).finally(() => {
      clearTimeout(timeout);
      reconciliationController = null;
      reconciliationInFlight = null;
      // Calls from the same connection share this check. A reconnect during
      // the check needs one replacement once its predecessor has settled.
      if (!disposed && realtimeSocket.connected && generation !== connectionGeneration) {
        void reconcileMountedAgentSession("realtime-reconnected");
      } else if (!disposed && realtimeSocket.connected && mountedActive.value && agentConnectionStatus.value === "initializing") {
        // Selection may have joined a check that already deferred this idle provider.
        void reconcileMountedAgentSession("provider-not-prepared");
      }
    });
    return reconciliationInFlight;
  }

  const reconcileAfterConnectionChange = (reason) => {
    connectionGeneration += 1;
    resetReconciliationPace();
    reconciliationController?.abort();
    void reconcileMountedAgentSession(reason);
  };
  const reconcileAfterRealtimeConnect = () => {
    // A failed attempt no longer describes the connection that just opened; the
    // status check that follows (up to 45 seconds) reports any new problem.
    agentConnectionError.value = "";
    reconcileAfterConnectionChange("realtime-connect");
  };
  useRealtimeEvent({
    enabled: computed(() => Boolean(activeSessionId.value)),
    event: VIBE64_CONNECTIONS_CHANGED_EVENT,
    onEvent: () => reconcileAfterConnectionChange("account-connections-changed")
  });
  useRealtimeEvent({
    enabled: computed(() => Boolean(activeSessionId.value)),
    event: VIBE64_SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => (
      vibe64SessionEventMatchesScope(payload, { projectSlug: projectSlug.value }) &&
      payload.sessionId === activeSessionId.value &&
      payload.reason === "session-assistant-selection-updated"
    ),
    onEvent: () => {
      agentConnectionStatus.value = "initializing";
      reconcileAfterConnectionChange("assistant-selection-changed");
    }
  });
  const markRealtimeDisconnected = () => {
    connectionGeneration += 1;
    clearReconciliationRetry();
    reconciliationController?.abort();
    agentConnectionStatus.value = "disconnected";
  };
  const markRealtimeConnectionLost = () => {
    markRealtimeDisconnected();
    // An earlier check's message described the connection that just ended.
    agentConnectionError.value = "";
  };
  const markRealtimeConnectFailed = (error) => {
    const reconnectRequested = agentConnectionStatus.value === "reconnecting";
    markRealtimeDisconnected();
    if (reconnectRequested) {
      // Socket.IO keeps retrying on its own; the person learns that their
      // attempt failed instead of seeing the button come back unexplained.
      // Later automatic failures keep this message until a connection or
      // another attempt replaces it.
      const detail = String(error?.message || "").trim();
      agentConnectionError.value = `Reconnect failed${detail ? ` (${detail})` : ""}. Vibe64 keeps trying automatically.`;
    }
  };
  const reconcileAfterVisible = () => {
    if (!globalThis.document?.hidden && agentConnectionStatus.value === "unknown") {
      void reconcileMountedAgentSession("visible");
    }
  };
  function retryAgentConnection() {
    if (disposed) return;
    if (realtimeSocket.connected) {
      return reconcileMountedAgentSession("manual-retry");
    }
    // JSKIT's reconnect opens a fresh attempt at once, even while Socket.IO
    // waits out a backoff delay that would ignore a plain connect(). The
    // attempt ends in "connect", which checks the assistant, or "connect_error".
    reconnectSocketIoClient(realtimeSocket);
    agentConnectionStatus.value = "reconnecting";
    agentConnectionError.value = "";
  }
  globalThis.document?.addEventListener("visibilitychange", reconcileAfterVisible);
  realtimeSocket.on("connect", reconcileAfterRealtimeConnect);
  realtimeSocket.on("connect_error", markRealtimeConnectFailed);
  realtimeSocket.on("disconnect", markRealtimeConnectionLost);
  if (realtimeSocket.connected) {
    queueMicrotask(() => {
      void reconcileMountedAgentSession("initial-realtime-connect");
    });
  }
  watch(mountedActive, (active) => {
    if (active && ["initializing", "disconnected", "unknown", "reconciling"].includes(agentConnectionStatus.value)) {
      void reconcileMountedAgentSession("provider-not-ready");
    }
  });
  onScopeDispose(() => {
    disposed = true;
    clearReconciliationRetry();
    reconciliationController?.abort();
    globalThis.document?.removeEventListener("visibilitychange", reconcileAfterVisible);
    realtimeSocket.off("connect", reconcileAfterRealtimeConnect);
    realtimeSocket.off("connect_error", markRealtimeConnectFailed);
    realtimeSocket.off("disconnect", markRealtimeConnectionLost);
  });

  watch(detailResource.data, (candidate) => {
    acceptSessionResponse(candidate || null);
  }, {
    immediate: true
  });

  let summaryRefreshKey = "";
  watch(() => {
    const reason = mountedSessionDetailRefreshReason(
      detailRecord.value,
      listSession.value,
      activeSessionId.value
    );
    return {
      detailRevision: vibe64SessionRevision(detailRecord.value),
      fetching: Boolean(detailResource.isFetching?.value),
      listRevision: vibe64SessionRevision(listSession.value),
      reason,
      sessionId: activeSessionId.value
    };
  }, (state) => {
    if (!state.reason) {
      summaryRefreshKey = "";
      return;
    }
    if (state.fetching) {
      return;
    }
    const refreshKey = [
      state.sessionId,
      state.reason,
      state.detailRevision ?? "",
      state.listRevision ?? ""
    ].join("|");
    if (refreshKey === summaryRefreshKey) {
      return;
    }
    summaryRefreshKey = refreshKey;
    refreshInBackground(state.reason);
  }, {
    flush: "post",
    immediate: true
  });

  watch(detailState, (state) => {
    vibe64SessionDebugLog("client.mountedSession.detailState", {
      loading: state.loading === true,
      ready: state.ready === true,
      sessionId: state.sessionId,
      state: state.state
    });
  }, {
    immediate: true
  });

  return {
    acceptSessionResponse,
    agentConnectionError,
    agentConnectionStatus,
    detailState,
    retryAgentConnection,
    refresh,
    resource: detailResource,
    session
  };
}

export {
  useVibe64MountedSessionData
};
