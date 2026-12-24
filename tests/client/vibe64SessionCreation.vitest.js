import { computed, effectScope as createEffectScope, nextTick, reactive, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const creationHarness = vi.hoisted(() => ({
  createRun: null,
  archiveRun: null,
  realtime: null,
  feedback: null,
  endpointResource: null,
  listOptions: null,
  projectSlug: null,
  queryData: null,
  querySetData: null,
  refetch: null,
  renewalEndpointResource: null,
  selectedId: null,
  route: null,
  router: null,
  select: null,
  selectAvailableId: null,
  updateRun: null
}));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent: (options) => { creationHarness.realtime = options; }
}));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({
  useUiFeedback: () => ({
    error: (...args) => creationHarness.feedback(...args),
    success: (...args) => creationHarness.feedbackSuccess?.(...args)
  })
}));

vi.mock("@tanstack/vue-query", () => ({
  useQueryClient: () => ({
    getQueryData: () => creationHarness.queryData.value,
    setQueryData: creationHarness.querySetData
  })
}));

vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand(options = {}) {
    if (options.placementSource === "vibe64.sessions.archive") {
      return { isRunning: false, run: async (context) => {
        const result = await creationHarness.archiveRun(context);
        await options.onRunSuccess?.(result, { context });
        return result;
      } };
    }
    const run = options.apiSuffix === "/vibe64/sessions"
      ? creationHarness.createRun
      : creationHarness.updateRun;
    return {
      isRunning: false,
      run: (...args) => run(...args)
    };
  }
}));

vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options = {}) => {
    const queryKey = options.queryKey?.value || options.queryKey || [];
    // The new session and archive requests: their payloads go to the test's createRun and archiveRun.
    if (Array.isArray(queryKey) && queryKey[0] === "vibe64.sessions.create") {
      return { save: (payload, saveOptions) => creationHarness.createRun(payload, saveOptions) };
    }
    if (Array.isArray(queryKey) && queryKey[0] === "vibe64.sessions.archive") {
      return { save: (payload, saveOptions) => creationHarness.archiveRun(payload, saveOptions) };
    }
    if (String(options.path?.value || options.path || "").endsWith("/vibe64/sessions")) {
      creationHarness.listOptions = options;
    }
    return (
      String(options.path?.value || options.path || "").endsWith("/renewal") ||
      (Array.isArray(queryKey) && queryKey.at(-1) === "renewal")
      ? creationHarness.renewalEndpointResource
      : creationHarness.endpointResource
    );
  }
}));

vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({
  usePaths: () => ({
    api: (suffix = "") => `/api/${creationHarness.projectSlug.value}${suffix}`
  })
}));

vi.mock("@/composables/useVibe64ProjectScope.js", () => ({
  useVibe64ProjectSlug: () => creationHarness.projectSlug
}));

vi.mock("vue-router", async (importOriginal) => ({
  ...await importOriginal(),
  useRoute: () => creationHarness.route,
  useRouter: () => creationHarness.router
}));

vi.mock("@/composables/useVibe64SessionRepositoryStatusRegistry.js", () => ({
  useVibe64SessionRepositoryStatusRegistry: () => ({ observe: vi.fn() })
}));

vi.mock("@/composables/useVibe64SessionSelection.js", async (importOriginal) => ({
  ...(await importOriginal()),
  useVibe64SessionSelection: (options = {}) => {
    if (creationHarness.selectionFactory) return creationHarness.selectionFactory(options);
    return {
    clear() {
      creationHarness.selectedId.value = "";
    },
    select: creationHarness.select,
    selectAvailableId: creationHarness.selectAvailableId,
    selectedId: creationHarness.selectedId
    };
  }
}));

import {
  useVibe64SessionData
} from "../../src/composables/useVibe64SessionData.js";
import { useVibe64SessionPanel } from "../../src/composables/useVibe64SessionPanel.js";
import { useVibe64SessionRenewal } from "../../src/composables/useVibe64SessionRenewal.js";
import { SESSION_RENEWAL_BACKGROUND_POLL_INTERVAL_MS } from "../../src/composables/useVibe64SessionRenewalPolling.js";

function deferred() {
  let reject;
  let resolve;
  const promise = new Promise((settle, fail) => {
    reject = fail;
    resolve = settle;
  });
  return { promise, reject, resolve };
}

// Each scope a test opens is stopped after it, whether the test passed or failed, so a failing test leaves no watcher
// running against the shared harness for the ones after it. Stopping a stopped scope does nothing.
const openScopes = [];
function effectScope() {
  const scope = createEffectScope();
  openScopes.push(scope);
  return scope;
}
afterEach(() => {
  for (const scope of openScopes.splice(0)) scope.stop();
  vi.useRealTimers();
});

function mountSessionData() {
  const scope = effectScope();
  const sessionData = scope.run(() => useVibe64SessionData());
  return { scope, sessionData };
}

beforeEach(() => {
  creationHarness.projectSlug = ref("project-a");
  creationHarness.route = { query: {} };
  creationHarness.router = null;
  creationHarness.selectedId = ref("");
  creationHarness.createRun = vi.fn();
  creationHarness.archiveRun = vi.fn(async () => ({ ok: true }));
  creationHarness.feedback = vi.fn();
  creationHarness.feedbackSuccess = vi.fn();
  creationHarness.updateRun = vi.fn(async () => ({ ok: true }));
  creationHarness.refetch = vi.fn(async () => ({ data: { sessions: [] } }));
  creationHarness.queryData = ref({
    creation: { canCreate: true, showCreateAction: true },
    limits: { maxOpenSessions: 3, openSessionCount: 0 },
    sessions: []
  });
  creationHarness.querySetData = vi.fn((_key, update) => {
    creationHarness.queryData.value = typeof update === "function"
      ? update(creationHarness.queryData.value)
      : update;
  });
  creationHarness.select = vi.fn((sessionId = "") => {
    creationHarness.selectedId.value = sessionId;
  });
  creationHarness.selectAvailableId = vi.fn((items, {
    fallbackId = "",
    getId = (item) => item?.id
  } = {}) => {
    const ids = items.map(getId);
    if (!ids.includes(creationHarness.selectedId.value)) {
      creationHarness.selectedId.value = fallbackId;
    }
    return creationHarness.selectedId.value;
  });
  creationHarness.endpointResource = {
    data: computed(() => creationHarness.queryData.value),
    isInitialLoading: ref(false),
    isLoading: ref(false),
    loadError: ref(""),
    query: {
      isFetchedAfterMount: ref(true),
      refetch: creationHarness.refetch
    },
    reload: creationHarness.refetch
  };
  creationHarness.renewalEndpointResource = {
    data: ref({
      ok: true,
      renewal: null,
      viewerScope: `viewer-v1-${"1".repeat(32)}`
    }),
    isInitialLoading: ref(false),
    isLoading: ref(false),
    loadError: ref(""),
    reload: vi.fn(async () => creationHarness.renewalEndpointResource.data.value)
  };
});

describe("Vibe64 session creation", () => {
  it("refreshes creation eligibility for project policy changes without crossing projects", () => {
    const { scope } = mountSessionData();
    try {
      const realtime = creationHarness.listOptions.realtime;
      expect(realtime.events).toContain("vibe64.project.changed");
      expect(realtime.matches({ payload: { projectSlug: "project-a" } })).toBe(true);
      expect(realtime.matches({ payload: { projectSlug: "project-b" } })).toBe(false);
      expect(realtime.matches({ payload: { projectSlug: "project-a", learningAttemptId: "lesson" } })).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("shows and updates activity for a session that has never been selected or mounted", async () => {
    creationHarness.selectedId.value = "selected";
    creationHarness.queryData.value.sessions = [
      { sessionId: "selected", status: "active", revision: 1, agentActivity: { active: false, revision: 1 } },
      { sessionId: "background", status: "active", revision: 1, agentActivity: { active: true, revision: 1 } }
    ];
    const scope = effectScope();
    const panel = scope.run(() => useVibe64SessionPanel({ projectPane: "dashboard" }, vi.fn()));
    try {
      await nextTick();
      expect(panel.runtimeHostSessionIds.value).toEqual(["selected"]);
      expect(panel.toolbar.sessions.find((session) => session.sessionId === "background").agentThinking).toBe(true);

      const listener = creationHarness.realtime;
      const payload = {
        projectSlug: "project-a", sessionId: "background", revision: 3,
        reason: "codex-app-server-turn-idle", agentSession: { turn: { active: false } }
      };
      expect(listener.matches({ payload })).toBe(true);
      expect(listener.matches({ payload: { ...payload, projectSlug: "different-project" } })).toBe(false);
      listener.onEvent({ payload });
      await nextTick();
      expect(panel.toolbar.sessions.find((session) => session.sessionId === "background").agentThinking).toBe(false);

      listener.onEvent({ payload: { ...payload, revision: 2, agentSession: { turn: { active: true } } } });
      creationHarness.queryData.value = { ...creationHarness.queryData.value };
      await nextTick();
      expect(panel.toolbar.sessions.find((session) => session.sessionId === "background").agentThinking).toBe(false);

      listener.onEvent({ payload: { ...payload, revision: 4, agentSession: { turn: { active: true } } } });
      await nextTick();
      expect(panel.toolbar.sessions.find((session) => session.sessionId === "background").agentThinking).toBe(true);
      expect(panel.selection.selectedSessionId).toBe("selected");
      expect(panel.runtimeHostSessionIds.value).toEqual(["selected"]);
      expect(creationHarness.refetch).not.toHaveBeenCalled();

      creationHarness.projectSlug.value = "different-project";
      creationHarness.queryData.value.sessions = [{
        sessionId: "background", status: "active", revision: 1, agentActivity: { active: false, revision: 1 }
      }];
      await nextTick();
      expect(panel.toolbar.sessions[0].agentThinking).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("shows loading and mounts no session runtime before the session list arrives", async () => {
    creationHarness.selectedId.value = "remembered-session";
    creationHarness.queryData.value = undefined;
    creationHarness.endpointResource.isInitialLoading.value = true;
    creationHarness.endpointResource.isLoading.value = true;
    const scope = effectScope();
    const panel = scope.run(() => useVibe64SessionPanel({ projectPane: "dashboard" }, vi.fn()));

    try {
      await nextTick();
      expect(panel.runtimeHostSessionIds.value).toEqual([]);
      expect(panel.emptyLayoutVisible.value).toBe(true);
      expect(panel.emptyStateInitialLoading.value).toBe(true);
      expect(panel.emptyChatHintText.value).toBe("Loading sessions.");
      expect(panel.emptyPreviewDetailText.value).toBe("");
      expect(panel.toolbar.canCreateSession).toBe(false);
      expect(panel.visiblePageError.value).toBe(false);

      creationHarness.queryData.value = {
        creation: { canCreate: true, showCreateAction: true },
        sessions: [{ sessionId: "remembered-session", status: "active" }]
      };
      creationHarness.endpointResource.isInitialLoading.value = false;
      creationHarness.endpointResource.isLoading.value = false;
      await nextTick();

      expect(panel.emptyStateInitialLoading.value).toBe(false);
      expect(panel.emptyLayoutVisible.value).toBe(false);
      expect(panel.selection.selectedSession.sessionId).toBe("remembered-session");
    } finally {
      scope.stop();
    }
  });

  it("does not auto-select a session created remotely after a settled empty list", async () => {
    const { scope } = mountSessionData();
    await nextTick();
    expect(creationHarness.selectedId.value).toBe("");

    creationHarness.selectAvailableId.mockClear();
    creationHarness.queryData.value = {
      creation: { canCreate: false, showCreateAction: false },
      limits: { maxOpenSessions: 1, openSessionCount: 1 },
      sessions: [{
        createdAt: "2026-08-25T02:00:00.000Z",
        sessionId: "remote-session",
        status: "active"
      }]
    };
    await nextTick();

    expect(creationHarness.selectedId.value).toBe("");
    expect(creationHarness.selectAvailableId).not.toHaveBeenCalled();
    scope.stop();
  });

  it("holds a missing predecessor until its renewal is durably completed", async () => {
    const predecessorId = "predecessor-a";
    const unrelatedSessionId = "session-b";
    const successorId = "successor-a";
    creationHarness.selectedId.value = predecessorId;
    creationHarness.queryData.value = {
      creation: { canCreate: true, showCreateAction: true },
      limits: { maxOpenSessions: 4, openSessionCount: 2 },
      sessions: [
        {
          createdAt: "2026-08-25T00:00:00.000Z",
          sessionId: predecessorId,
          status: "active"
        },
        {
          createdAt: "2026-08-25T00:00:30.000Z",
          sessionId: unrelatedSessionId,
          status: "active"
        }
      ]
    };
    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 2,
        sessionId: predecessorId,
        stage: "successor_setup",
        status: "running"
      }
    };
    const { scope } = mountSessionData();
    creationHarness.selectAvailableId.mockClear();

    creationHarness.queryData.value = {
      creation: { canCreate: true, showCreateAction: true },
      limits: { maxOpenSessions: 4, openSessionCount: 1 },
      sessions: [{
        createdAt: "2026-08-25T00:00:30.000Z",
        sessionId: unrelatedSessionId,
        status: "active"
      }]
    };
    await nextTick();
    expect(creationHarness.selectedId.value).toBe(predecessorId);
    expect(creationHarness.selectAvailableId).not.toHaveBeenCalled();

    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 3,
        sessionId: predecessorId,
        stage: "successor_activating",
        status: "running",
        successor: {
          availableAt: "2026-08-25T00:02:01.000Z",
          sessionId: successorId
        }
      }
    };
    creationHarness.queryData.value = {
      creation: { canCreate: true, showCreateAction: true },
      limits: { maxOpenSessions: 4, openSessionCount: 2 },
      sessions: [
        {
          createdAt: "2026-08-25T00:00:30.000Z",
          sessionId: unrelatedSessionId,
          status: "active"
        },
        {
          createdAt: "2026-08-25T00:02:00.000Z",
          metadata: { renewed_from: predecessorId },
          sessionId: successorId,
          status: "active"
        }
      ]
    };
    await nextTick();
    expect(creationHarness.selectAvailableId).not.toHaveBeenCalled();
    expect(creationHarness.selectedId.value).toBe(predecessorId);

    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 4,
        sessionId: predecessorId,
        stage: "completed",
        status: "completed",
        successor: { sessionId: successorId }
      }
    };
    await nextTick();

    expect(creationHarness.selectAvailableId).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: successorId }),
        expect.objectContaining({ sessionId: unrelatedSessionId })
      ]),
      expect.objectContaining({ fallbackId: successorId })
    );
    expect(creationHarness.selectedId.value).toBe(successorId);
    scope.stop();
  });

  it("keeps a completed successor selected without overriding a later explicit selection", async () => {
    const predecessorId = "predecessor-a";
    const unrelatedSessionId = "session-b";
    const successorId = "successor-a";
    creationHarness.selectedId.value = successorId;
    creationHarness.queryData.value = {
      creation: { canCreate: true, showCreateAction: true },
      limits: { maxOpenSessions: 4, openSessionCount: 2 },
      sessions: [
        {
          createdAt: "2026-08-25T00:00:30.000Z",
          sessionId: unrelatedSessionId,
          status: "active"
        },
        {
          createdAt: "2026-08-25T00:02:00.000Z",
          metadata: { renewed_from: predecessorId },
          sessionId: successorId,
          status: "active"
        }
      ]
    };
    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 3,
        sessionId: predecessorId,
        stage: "completed",
        status: "completed",
        successor: { sessionId: successorId }
      }
    };

    const { scope, sessionData } = mountSessionData();
    await nextTick();
    expect(creationHarness.select).not.toHaveBeenCalledWith(predecessorId);
    expect(creationHarness.selectedId.value).toBe(successorId);

    creationHarness.select.mockClear();
    sessionData.selectSessionId(unrelatedSessionId);
    await nextTick();
    expect(creationHarness.selectedId.value).toBe(unrelatedSessionId);

    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 4,
        sessionId: predecessorId,
        stage: "completed",
        status: "completed",
        successor: { sessionId: successorId }
      }
    };
    await nextTick();

    expect(creationHarness.selectedId.value).toBe(unrelatedSessionId);
    expect(creationHarness.select).toHaveBeenCalledOnce();
    expect(creationHarness.select).toHaveBeenCalledWith(unrelatedSessionId);
    scope.stop();
  });

  it("recovers a closed-dialog renewal after missed realtime by polling, reloading the list, and selecting its exact successor", async () => {
    vi.useFakeTimers();
    const predecessorId = "predecessor-a";
    const successorId = "successor-a";
    creationHarness.selectedId.value = predecessorId;
    creationHarness.queryData.value = {
      creation: { canCreate: true, showCreateAction: true },
      limits: { maxOpenSessions: 4, openSessionCount: 2 },
      sessions: [{
        createdAt: "2026-08-25T00:00:00.000Z",
        sessionId: predecessorId,
        status: "active"
      }]
    };
    creationHarness.renewalEndpointResource.data.value = {
      ok: true,
      viewerScope: `viewer-v1-${"1".repeat(32)}`,
      renewal: {
        operationKey: "renewal:predecessor-a:one",
        renewalId: "renewal-a",
        revision: 2,
        sessionId: predecessorId,
        stage: "successor_setup",
        status: "running"
      }
    };
    creationHarness.refetch.mockImplementation(async () => {
      creationHarness.queryData.value = {
        creation: { canCreate: true, showCreateAction: true },
        limits: { maxOpenSessions: 4, openSessionCount: 2 },
        sessions: [{
          createdAt: "2026-08-25T00:02:00.000Z",
          metadata: { renewed_from: predecessorId },
          sessionId: successorId,
          status: "active"
        }, {
          createdAt: "2026-08-25T00:03:00.000Z",
          metadata: { renewed_from: "predecessor-b" },
          sessionId: "successor-b",
          status: "active"
        }]
      };
      return { data: creationHarness.queryData.value };
    });
    creationHarness.renewalEndpointResource.reload.mockImplementation(async () => {
      creationHarness.renewalEndpointResource.data.value = {
        ok: true,
        viewerScope: `viewer-v1-${"1".repeat(32)}`,
        renewal: {
          operationKey: "renewal:predecessor-a:one",
          renewalId: "renewal-a",
          revision: 3,
          sessionId: predecessorId,
          stage: "completed",
          status: "completed",
          successor: { sessionId: successorId }
        }
      };
      return creationHarness.renewalEndpointResource.data.value;
    });
    const { scope, sessionData } = mountSessionData();
    const renewal = scope.run(() => useVibe64SessionRenewal({
      focusSession: vi.fn(async () => true),
      refreshSessionData: sessionData.refreshSessionData,
      selectSession: sessionData.selectSessionId,
      selectedSession: sessionData.selectedSession,
      selectedSessionId: sessionData.selectedSessionId,
      sessionsApiPath: sessionData.sessionsApiPath
    }));

    try {
      expect(renewal.open.value).toBe(false);
      await vi.advanceTimersByTimeAsync(SESSION_RENEWAL_BACKGROUND_POLL_INTERVAL_MS);
      await nextTick();
      await nextTick();

      expect(creationHarness.renewalEndpointResource.reload).toHaveBeenCalledOnce();
      expect(creationHarness.refetch).toHaveBeenCalledOnce();
      expect(creationHarness.selectAvailableId).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: successorId }),
          expect.objectContaining({ sessionId: "successor-b" })
        ]),
        expect.objectContaining({ fallbackId: successorId })
      );
      expect(creationHarness.selectedId.value).toBe(successorId);
      expect(creationHarness.select).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scope.stop();
      vi.useRealTimers();
    }
  });

  it("fails closed until the server projects both creation permissions", () => {
    creationHarness.queryData.value = {
      limits: { maxOpenSessions: 3, openSessionCount: 0 },
      sessions: []
    };
    const { scope, sessionData } = mountSessionData();

    expect(sessionData.canCreateSession.value).toBe(false);
    expect(sessionData.createSessionVisible.value).toBe(false);
    expect(sessionData.createSessionTitle.value).toBe("Session creation is unavailable.");

    scope.stop();
  });

  it("keeps a regular cap visible but hides creation for an occupied shared database", async () => {
    creationHarness.queryData.value = {
      creation: {
        canCreate: false,
        disabledReason: "Studio allows up to 3 open sessions. Archive one before creating another.",
        showCreateAction: true
      },
      limits: { maxOpenSessions: 3, openSessionCount: 3 },
      sessions: []
    };
    const { scope, sessionData } = mountSessionData();

    expect(sessionData.canCreateSession.value).toBe(false);
    expect(sessionData.createSessionVisible.value).toBe(true);
    expect(sessionData.createSessionTitle.value).toContain("up to 3 open sessions");

    creationHarness.queryData.value = {
      creation: {
        canCreate: false,
        disabledReason: "This project shares one development database.",
        showCreateAction: false
      },
      limits: { maxOpenSessions: 1, openSessionCount: 1 },
      sessions: []
    };
    await nextTick();

    expect(sessionData.canCreateSession.value).toBe(false);
    expect(sessionData.createSessionVisible.value).toBe(false);
    expect(sessionData.createSessionTitle.value).toContain("shares one development database");

    scope.stop();
  });

  it("applies the successful creation projection before its background refresh completes", async () => {
    const refreshPending = deferred();
    const backgroundRefetch = vi.fn(() => refreshPending.promise);
    creationHarness.endpointResource.query.refetch = backgroundRefetch;
    creationHarness.endpointResource.reload = backgroundRefetch;
    creationHarness.createRun.mockResolvedValue({
      creation: {
        canCreate: false,
        disabledReason: "This project shares one development database.",
        showCreateAction: false
      },
      limits: { maxOpenSessions: 1, openSessionCount: 1 },
      ok: true,
      sessionId: "session-created"
    });
    const { scope, sessionData } = mountSessionData();

    await expect(sessionData.createSession()).resolves.toMatchObject({
      sessionId: "session-created"
    });
    await nextTick();

    expect(backgroundRefetch).toHaveBeenCalledOnce();
    expect(creationHarness.querySetData).toHaveBeenCalledOnce();
    expect(sessionData.canCreateSession.value).toBe(false);
    expect(sessionData.createSessionVisible.value).toBe(false);
    expect(creationHarness.endpointResource.data.value).toMatchObject({
      creation: { canCreate: false, showCreateAction: false },
      limits: { maxOpenSessions: 1, openSessionCount: 1 },
      sessions: [
        { sessionId: "session-created" }
      ]
    });

    refreshPending.resolve({ data: creationHarness.endpointResource.data.value });
    await nextTick();
    scope.stop();
  });

  it("sets pending synchronously and coalesces rapid requests into one command", async () => {
    const pending = deferred();
    creationHarness.createRun.mockImplementation(() => pending.promise);
    const { scope, sessionData } = mountSessionData();

    const first = sessionData.createSession();
    expect(sessionData.createSessionRunning.value).toBe(true);
    const second = sessionData.createSession();

    expect(creationHarness.createRun).toHaveBeenCalledTimes(1);
    pending.resolve({ ok: true, sessionId: "session-created" });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, sessionId: "session-created" },
      { ok: true, sessionId: "session-created" }
    ]);
    await nextTick();

    expect(sessionData.createSessionRunning.value).toBe(false);
    expect(creationHarness.select).toHaveBeenCalledTimes(1);
    expect(creationHarness.select).toHaveBeenCalledWith("session-created");
    expect(creationHarness.refetch).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it("clears pending after rejection and permits a later retry", async () => {
    const pending = deferred();
    creationHarness.createRun.mockImplementationOnce(() => pending.promise);
    const { scope, sessionData } = mountSessionData();

    const first = sessionData.createSession();
    const second = sessionData.createSession();
    pending.reject(new Error("Creation failed."));
    const settled = await Promise.allSettled([first, second]);

    expect(settled.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(creationHarness.createRun).toHaveBeenCalledTimes(1);
    expect(sessionData.createSessionRunning.value).toBe(false);

    creationHarness.createRun.mockResolvedValueOnce({
      ok: true,
      sessionId: "session-retry"
    });
    await expect(sessionData.createSession()).resolves.toMatchObject({
      sessionId: "session-retry"
    });
    expect(creationHarness.createRun).toHaveBeenCalledTimes(2);
    expect(sessionData.createSessionRunning.value).toBe(false);
    scope.stop();
  });

  // A hosted workspace's edge ends a request after about a minute, and making a session's source can take longer.
  it("repeats a creation the server holds with the same request id until the session, showing one success", async () => {
    creationHarness.createRun
      .mockResolvedValueOnce({ ok: true, creating: true, requestId: "held", waitingFor: "source" })
      .mockResolvedValueOnce({ ok: true, sessionId: "session-created" });
    const { scope, sessionData } = mountSessionData();
    try {
      await expect(sessionData.createSession()).resolves.toMatchObject({ sessionId: "session-created" });
      const [[first], [second]] = creationHarness.createRun.mock.calls;
      expect(first.requestId).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
      expect(first.repeat).toBeUndefined();
      expect(second).toMatchObject({ requestId: first.requestId, repeat: true });
      expect(creationHarness.select).toHaveBeenCalledWith("session-created");
      expect(creationHarness.feedbackSuccess).toHaveBeenCalledTimes(1);
      expect(creationHarness.feedback).not.toHaveBeenCalled();
    } finally {
      scope.stop();
    }
  });

  it.each([0, 502, 504])("repeats a creation whose answer was lost with status %s, and never shows that failure", async (status) => {
    vi.useFakeTimers();
    creationHarness.createRun
      .mockRejectedValueOnce(Object.assign(new Error(`Request failed with status ${status}.`), { status }))
      .mockResolvedValueOnce({ ok: true, sessionId: "session-created" });
    const { scope, sessionData } = mountSessionData();
    try {
      const creating = sessionData.createSession();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(creating).resolves.toMatchObject({ sessionId: "session-created" });
      expect(creationHarness.createRun.mock.calls[1][0].repeat).toBe(true);
      expect(creationHarness.feedback).not.toHaveBeenCalled();
    } finally {
      scope.stop();
      vi.useRealTimers();
    }
  });

  it("does not apply a completed request to a different project or disposed panel", async () => {
    const routePending = deferred();
    creationHarness.createRun.mockImplementationOnce(() => routePending.promise);
    const routeMount = mountSessionData();
    const routeRequest = routeMount.sessionData.createSession();

    creationHarness.projectSlug.value = "project-b";
    routePending.resolve({ ok: true, sessionId: "session-project-a" });
    await routeRequest;
    await nextTick();

    expect(creationHarness.select).not.toHaveBeenCalled();
    expect(creationHarness.refetch).not.toHaveBeenCalled();
    routeMount.scope.stop();

    creationHarness.projectSlug.value = "project-a";
    const disposedPending = deferred();
    creationHarness.createRun.mockImplementationOnce(() => disposedPending.promise);
    const disposedMount = mountSessionData();
    const disposedRequest = disposedMount.sessionData.createSession();
    disposedMount.scope.stop();
    disposedPending.resolve({ ok: true, sessionId: "session-after-unmount" });
    await disposedRequest;
    await nextTick();

    expect(creationHarness.select).not.toHaveBeenCalled();
    expect(creationHarness.refetch).not.toHaveBeenCalled();
  });
});


describe("background session archive selection", () => {
  function twoSessions() {
    creationHarness.queryData.value.sessions = [
      { sessionId: "session-a", status: "active" },
      { sessionId: "session-b", status: "active" }
    ];
    creationHarness.selectedId.value = "session-b";
  }

  it("selects the previous session immediately and keeps its selection after success", async () => {
    twoSessions();
    const pending = deferred();
    creationHarness.archiveRun.mockReturnValue(pending.promise);
    const { scope, sessionData } = mountSessionData();
    sessionData.archive.request();
    const result = sessionData.archive.confirm();
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    expect(sessionData.sessions.value.find(s => s.sessionId === "session-b").archiving).toBe(true);
    sessionData.selectSessionId("session-b");
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    pending.resolve({ ok: true });
    await result;
    await nextTick();
    expect(sessionData.sessions.value.map(s => s.sessionId)).toEqual(["session-a"]);
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    scope.stop();
  });

  it("restores the gray tab after failure without stealing the current selection", async () => {
    twoSessions();
    creationHarness.archiveRun.mockRejectedValue(new Error("Cleanup failed"));
    const { scope, sessionData } = mountSessionData();
    sessionData.archive.request();
    expect(await sessionData.archive.confirm()).toBe(false);
    await nextTick();
    expect(sessionData.sessions.value.every(s => !s.archiving)).toBe(true);
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    scope.stop();
  });

  it("reopens the only session after archive rejection instead of leaving an empty chat", async () => {
    creationHarness.queryData.value.sessions = [{ sessionId: "session-a", status: "active" }];
    creationHarness.selectedId.value = "session-a";
    creationHarness.archiveRun.mockRejectedValue(new Error("Pending routing could not be cancelled"));
    const { scope, sessionData } = mountSessionData();
    sessionData.archive.request();
    expect(await sessionData.archive.confirm()).toBe(false);
    await nextTick();
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    expect(sessionData.sessions.value[0].archiving).toBe(false);
    scope.stop();
  });

  it("gives a failed archive's session back only in the project it began in", async () => {
    creationHarness.queryData.value.sessions = [{ sessionId: "session-a", status: "active" }];
    creationHarness.selectedId.value = "session-a";
    const pending = deferred();
    creationHarness.archiveRun.mockReturnValue(pending.promise);
    const { scope, sessionData } = mountSessionData();
    sessionData.archive.request();
    const result = sessionData.archive.confirm();
    expect(sessionData.selectedSessionId.value).toBe("");
    // The person opens another project, with no sessions, while the archive is still on its way.
    creationHarness.projectSlug.value = "project-b";
    creationHarness.queryData.value = { ...creationHarness.queryData.value, sessions: [] };
    await nextTick();
    creationHarness.select.mockClear();
    pending.reject(new Error("Cleanup failed"));
    expect(await result).toBe(false);
    await nextTick();
    expect(creationHarness.select).not.toHaveBeenCalled();
    expect(sessionData.selectedSessionId.value).toBe("");
    scope.stop();
  });

  it("restores the only session when another tab reports archive failure", async () => {
    creationHarness.queryData.value.sessions = [{ sessionId: "session-a", status: "active" }];
    creationHarness.selectedId.value = "session-a";
    const { scope, sessionData } = mountSessionData();
    const receive = reason => creationHarness.realtime.onEvent({ payload: {
      projectSlug: "project-a", sessionId: "session-a", reason
    } });
    receive("session-archiving");
    await nextTick();
    expect(sessionData.selectedSessionId.value).toBe("");
    receive("session-archive-failed");
    await nextTick();
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    expect(sessionData.sessions.value[0].archiving).toBe(false);
    scope.stop();
  });

  it("reacts to another tab's start and completion announcements", async () => {
    twoSessions();
    const { scope, sessionData } = mountSessionData();
    const receive = (reason) => creationHarness.realtime.onEvent({ payload: {
      projectSlug: "project-a", sessionId: "session-b", reason
    } });
    expect(creationHarness.realtime.matches({ payload: { projectSlug: "other" } })).toBe(false);
    receive("session-archiving");
    await nextTick();
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    expect(sessionData.sessions.value.at(-1).archiving).toBe(true);
    receive("session-archived");
    await nextTick();
    expect(sessionData.sessions.value.map(s => s.sessionId)).toEqual(["session-a"]);
    scope.stop();
  });

  it("hydrates a running archive after reload and warns when restart recovery fails", async () => {
    twoSessions();
    creationHarness.queryData.value.sessions[1].metadata = {
      session_closing_reason: "archived",
      session_archive_operation: JSON.stringify({ status: "running", phase: "source" })
    };
    const { scope, sessionData } = mountSessionData();
    await nextTick();
    expect(sessionData.selectedSessionId.value).toBe("session-a");
    expect(sessionData.sessions.value.at(-1).archiveOperation.phase).toBe("source");
    creationHarness.queryData.value.sessions[1].metadata.session_archive_operation = JSON.stringify({
      status: "failed", phase: "source", error: "Recovery failed"
    });
    await nextTick();
    expect(sessionData.sessions.value.at(-1).archiving).toBe(false);
    expect(creationHarness.feedback).toHaveBeenCalledOnce();
    scope.stop();
  });
});


// Compose the existing collection owner with the original stored selection and
// actual Vue Router. No runtime-host callback participates in this reconciliation.
describe("completed renewal URL follows collection reconciliation", () => {
  async function renewalNavigationFixture() {
    const { createMemoryHistory, createRouter } = await import("vue-router");
    const { useVibe64SessionSelection } = await vi.importActual("../../src/composables/useVibe64SessionSelection.js");
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: "/app/project/:slug", component: { render: () => null } },
      { path: "/elsewhere", component: { render: () => null } }
    ] });
    await router.replace({ path: "/app/project/project-a", hash: "#changes", query: {
      session: "predecessor-a", chat: "main", pane: "files", filter: ["a", "b"]
    } });
    creationHarness.route = reactive({ ...router.currentRoute.value });
    creationHarness.router = router;
    creationHarness.selectionFactory = useVibe64SessionSelection;
    const removeRouteSync = router.afterEach((to, _from, failure) => {
      if (!failure) Object.assign(creationHarness.route, to);
    });
    creationHarness.queryData.value.sessions = [
      { sessionId: "predecessor-a", status: "active" },
      { sessionId: "other-session", status: "active" }
    ];
    const { scope, sessionData } = mountSessionData();
    function complete(predecessorId = "predecessor-a", successorId = "successor-a") {
      creationHarness.renewalEndpointResource.data.value = {
        ok: true, viewerScope: `viewer-v1-${"1".repeat(32)}`,
        renewal: { sessionId: predecessorId, status: "completed", successor: { sessionId: successorId } }
      };
      creationHarness.queryData.value.sessions = [
        { sessionId: "other-session", status: "active" },
        { sessionId: successorId, status: "active", metadata: { renewed_from: predecessorId } }
      ];
    }
    return { router, scope, sessionData, complete, cleanup() {
      scope.stop(); removeRouteSync(); creationHarness.selectionFactory = null;
    } };
  }

  it("updates the link after automatic successor selection and preserves chat, view and hash on reload", async () => {
    const f = await renewalNavigationFixture();
    try {
      f.complete();
      await nextTick();
      expect(f.sessionData.selectedSessionId.value).toBe("successor-a");
      await vi.waitFor(() => expect(f.router.currentRoute.value.query.session).toBe("successor-a"));
      expect(f.router.currentRoute.value.query).toEqual({ session: "successor-a", chat: "main", pane: "files", filter: ["a", "b"] });
      expect(f.router.currentRoute.value.hash).toBe("#changes");
      const scope = effectScope();
      try {
        const actual = await vi.importActual("../../src/composables/useVibe64SessionSelection.js");
        const reloaded = scope.run(() => actual.useVibe64SessionSelection({ projectSlug: ref("project-a"), route: creationHarness.route }));
        expect(reloaded.selectedId.value).toBe("successor-a");
      } finally { scope.stop(); }
      // The person picks another session: the address names it (useVibe64SessionAddress), without the chat.
      f.sessionData.selectSessionId("other-session");
      await vi.waitFor(() => expect(f.router.currentRoute.value.query.session).toBe("other-session"));
      expect(f.router.currentRoute.value.query).toEqual({ session: "other-session", pane: "files", filter: ["a", "b"] });
      expect(f.sessionData.selectedSessionId.value).toBe("other-session");
    } finally { f.cleanup(); }
  });

  it("repairs the predecessor link when refresh has already selected its completed successor", async () => {
    const f = await renewalNavigationFixture();
    try {
      f.complete();
      f.sessionData.selectSessionId("successor-a");
      expect(f.sessionData.selectedSessionId.value).toBe("successor-a");
      expect(f.router.currentRoute.value.query.session).toBe("predecessor-a");
      await vi.waitFor(() => expect(f.router.currentRoute.value.query.session).toBe("successor-a"));
      expect(f.sessionData.selectedSessionId.value).toBe("successor-a");
    } finally { f.cleanup(); }
  });

  it("updates consecutive renewal links through the same collection owner", async () => {
    const f = await renewalNavigationFixture();
    try {
      f.complete();
      await vi.waitFor(() => expect(f.router.currentRoute.value.query.session).toBe("successor-a"));
      f.complete("successor-a", "successor-b");
      await vi.waitFor(() => expect(f.router.currentRoute.value.query.session).toBe("successor-b"));
      expect(f.sessionData.selectedSessionId.value).toBe("successor-b");
      expect(f.router.currentRoute.value.query.chat).toBe("main");
    } finally { f.cleanup(); }
  });

  it.each(["selection", "project", "dispose", "navigation"])("does not overwrite a newer %s while successor navigation is delayed", async (change) => {
    const f = await renewalNavigationFixture();
    const started = deferred(), release = deferred(), settled = deferred();
    const removeDelay = f.router.beforeEach(async to => {
      if (to.query.session === "successor-a") { started.resolve(); await release.promise; }
    });
    const removeObserve = f.router.afterEach((to, _from, failure) => {
      if (to.query.session === "successor-a") settled.resolve(failure);
    });
    try {
      f.complete();
      await started.promise;
      expect(f.sessionData.selectedSessionId.value).toBe("successor-a");
      if (change === "selection") f.sessionData.selectSessionId("other-session");
      if (change === "project") creationHarness.projectSlug.value = "project-b";
      if (change === "dispose") f.scope.stop();
      if (change === "navigation") await f.router.replace("/elsewhere?chat=main");
      await nextTick();
      release.resolve();
      expect(await settled.promise).toBeTruthy();
      expect(f.router.currentRoute.value.query.session).not.toBe("successor-a");
      if (change === "selection") expect(f.sessionData.selectedSessionId.value).toBe("other-session");
      if (change === "navigation") expect(f.router.currentRoute.value.path).toBe("/elsewhere");
    } finally { release.resolve(); removeDelay(); removeObserve(); f.cleanup(); }
  });

  it.each(["unknown", "running", "ambiguous", "wrong-successor"])("does not retarget the URL for %s renewal evidence", async (kind) => {
    const f = await renewalNavigationFixture();
    const replace = vi.spyOn(f.router, "replace");
    try {
      f.complete();
      if (kind === "unknown") creationHarness.renewalEndpointResource.data.value.renewal = null;
      if (kind === "running") creationHarness.renewalEndpointResource.data.value.renewal.status = "running";
      if (kind === "ambiguous") creationHarness.queryData.value.sessions.push({
        sessionId: "ambiguous-successor", status: "active", metadata: { renewed_from: "predecessor-a" }
      });
      if (kind === "wrong-successor") creationHarness.renewalEndpointResource.data.value.renewal.successor.sessionId = "unconfirmed";
      await nextTick(); await nextTick();
      expect(replace).not.toHaveBeenCalled();
      expect(f.router.currentRoute.value.query.session).toBe("predecessor-a");
    } finally { replace.mockRestore(); f.cleanup(); }
  });
});

// Opening a project without a session in the address goes to the person's
// last opened session from the session list; each opened session is published
// so the server remembers it.
describe("reopening a project", () => {
  async function reopenFixture({ lastOpenedSessionId = "", routeSession = "", stored = "s1" } = {}) {
    const { useVibe64SessionSelection } = await vi.importActual("../../src/composables/useVibe64SessionSelection.js");
    const storage = new Map([["vibe64:selected-session-id:project:project-a", stored]]);
    vi.stubGlobal("window", { sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, value)
    } });
    creationHarness.selectionFactory = useVibe64SessionSelection;
    creationHarness.route = reactive({ path: "/app/project/project-a", query: routeSession ? { session: routeSession } : {} });
    creationHarness.queryData.value = {
      ...creationHarness.queryData.value,
      lastOpenedSessionId,
      sessions: ["s1", "s2", "s3", "s4"].map((sessionId) => ({ sessionId, status: "active" }))
    };
    const { scope, sessionData } = mountSessionData();
    const published = async () => {
      await vi.waitFor(() => expect(creationHarness.updateRun).toHaveBeenCalled());
      return creationHarness.updateRun.mock.calls.map(([context]) => context.sessionId);
    };
    return { published, sessionData, cleanup() {
      scope.stop(); creationHarness.selectionFactory = null; vi.unstubAllGlobals();
    } };
  }

  it("goes straight to the person's last opened session and remembers it again", async () => {
    const f = await reopenFixture({ lastOpenedSessionId: "s3" });
    try {
      expect(f.sessionData.selectedSessionId.value).toBe("s3");
      expect(await f.published()).toEqual(["s3"]);
    } finally { f.cleanup(); }
  });

  it("lets an explicit session in the address win and remembers it", async () => {
    const f = await reopenFixture({ lastOpenedSessionId: "s3", routeSession: "s2" });
    try {
      expect(f.sessionData.selectedSessionId.value).toBe("s2");
      expect(await f.published()).toEqual(["s2"]);
    } finally { f.cleanup(); }
  });

  it("remembers each switch once", async () => {
    const f = await reopenFixture({ lastOpenedSessionId: "s3" });
    try {
      await f.published();
      f.sessionData.selectSessionId("s4");
      await vi.waitFor(() => expect(creationHarness.updateRun).toHaveBeenCalledTimes(2));
      f.sessionData.selectSessionId("s4");
      await nextTick();
      expect(await f.published()).toEqual(["s3", "s4"]);
    } finally { f.cleanup(); }
  });

  it("waits for its own list read instead of a cached list from an earlier visit", async () => {
    creationHarness.endpointResource.query.isFetchedAfterMount.value = false;
    const f = await reopenFixture({ lastOpenedSessionId: "s1", stored: "s1" });
    try {
      expect(creationHarness.listOptions.queryOptions.refetchOnMount).toBe("always");
      expect(f.sessionData.sessionList.isInitialLoading).toBe(true);
      expect(f.sessionData.selectedSessionId.value).toBe("");
      // Another tab or device opened s3 since this tab cached the list.
      creationHarness.queryData.value = { ...creationHarness.queryData.value, lastOpenedSessionId: "s3" };
      creationHarness.endpointResource.query.isFetchedAfterMount.value = true;
      await nextTick();
      expect(f.sessionData.sessionList.isInitialLoading).toBe(false);
      expect(f.sessionData.selectedSessionId.value).toBe("s3");
      expect(await f.published()).toEqual(["s3"]);
    } finally { f.cleanup(); }
  });

  it.each(["", "archived-session"])("falls back to the default session without a usable record (%j)", async (lastOpenedSessionId) => {
    const f = await reopenFixture({ lastOpenedSessionId });
    try {
      expect(f.sessionData.selectedSessionId.value).toBe("s4");
      expect(await f.published()).toEqual(["s4"]);
    } finally { f.cleanup(); }
  });
});
