import { describe, expect, it } from "vitest";

import {
  sessionPanelArchiveWorkState,
  sessionPanelDashboardContext,
  sessionPanelEmptyStateActivity,
  sessionPanelRuntimeHostDiagnostics,
  sessionPanelSelectedSessionArchiving,
  sessionPanelToolbarSessions
} from "../../src/composables/useVibe64SessionPanel.js";
import { repositoryWorkStateDescription, sessionRepositoryWorkState } from "../../src/lib/vibe64SessionRepositoryWorkState.js";

describe("useVibe64SessionPanel", () => {
  it("uses the empty-state loader for both initial loading and session creation", () => {
    expect(sessionPanelEmptyStateActivity({
      sessionListInitialLoading: true
    })).toBe("loading");
    expect(sessionPanelEmptyStateActivity({
      createSessionRunning: true,
      sessionListInitialLoading: true
    })).toBe("creating");
    expect(sessionPanelEmptyStateActivity({
      createSessionRunning: true,
      selectedSession: {
        sessionId: "session-a"
      }
    })).toBe("");
    expect(sessionPanelEmptyStateActivity()).toBe("");
  });

  it("passes project setup metadata into empty dashboard context", () => {
    const projectContext = {
      foundation: {
        ready: true
      },
      setup: {
        studioSetupEnabled: false
      }
    };

    expect(sessionPanelDashboardContext(projectContext)).toEqual({
      projectContext,
      sessionsApiPath: ""
    });
    expect(sessionPanelDashboardContext(null)).toEqual({
      projectContext: {},
      sessionsApiPath: ""
    });
  });

  it("blocks only the session whose archive request is in flight", () => {
    expect(sessionPanelSelectedSessionArchiving({
      archive: {
        archiving: true,
        archivingSessionId: "session-a"
      },
      selectedSessionId: "session-a"
    })).toBe(true);
    expect(sessionPanelSelectedSessionArchiving({
      archive: {
        archiving: true,
        archivingSessionId: "session-a"
      },
      selectedSessionId: "session-b"
    })).toBe(false);
    expect(sessionPanelSelectedSessionArchiving({
      archive: {
        archiving: false,
        archivingSessionId: "session-a"
      },
      selectedSessionId: "session-a"
    })).toBe(false);
  });

  it("reports exact runtime host counts for visible, hidden, orphaned, and errored hosts", () => {
    expect(sessionPanelRuntimeHostDiagnostics({
      mountedRuntimeSessionIds: ["session-a", "session-b", "session-orphan"],
      runtimeHostSessionIds: ["session-a", "session-b"],
      runtimeStateBySessionId: {
        "session-a": {
          busy: true,
          pageError: ""
        },
        "session-b": {
          busy: false,
          pageError: "Network request failed."
        },
        "session-orphan": {
          busy: false,
          pageError: ""
        }
      },
      selectedSessionId: "session-b",
      sessionLoadError: true,
      sessions: [
        {
          sessionId: "session-a"
        },
        {
          sessionId: "session-b"
        }
      ]
    })).toEqual({
      activeRuntimeHostCount: 1,
      busyRuntimeHostCount: 1,
      hiddenMountedRuntimeHostCount: 2,
      mountedRuntimeHostCount: 3,
      mountedRuntimeSessionIds: ["session-a", "session-b", "session-orphan"],
      orphanedMountedRuntimeHostCount: 1,
      pageErrorRuntimeHostCount: 1,
      renderedRuntimeHostCount: 2,
      renderedRuntimeSessionIds: ["session-a", "session-b"],
      runtimeStateCount: 3,
      selectedSessionId: "session-b",
      sessionLoadError: true,
      unrenderedMountedRuntimeHostCount: 1,
      visibleSessionCount: 2
    });
  });

  it("marks toolbar sessions as assistant-thinking from selected detail and runtime state", () => {
    const sessions = [
      {
        sessionId: "session-a",
        sessionName: "Alpha"
      },
      {
        sessionId: "session-b",
        sessionName: "Beta"
      },
      {
        sessionId: "session-d",
        sessionName: "Delta"
      },
      {
        agentThinking: true,
        sessionId: "session-c",
        sessionName: "Gamma"
      }
    ];

    expect(sessionPanelToolbarSessions({
      runtimeStateBySessionId: {
        "session-b": {
          agentThinking: true,
          repositoryWorkState: { checkedAt: "now", state: "unsaved" }
        },
        "session-d": {
          busy: true
        }
      },
      selectedSession: {
        agentSession: {
          turn: {
            active: true
          }
        },
        sessionId: "session-a"
      },
      selectedSessionId: "session-a",
      sessions
    })).toMatchObject([
      { agentThinking: true, repositoryWorkState: { state: "checking" }, sessionId: "session-a" },
      { agentThinking: true, repositoryWorkState: { state: "unsaved" }, sessionId: "session-b" },
      { agentThinking: true, repositoryWorkState: { state: "checking" }, sessionId: "session-d" },
      { agentThinking: false, repositoryWorkState: { state: "checking" }, sessionId: "session-c" }
    ]);
  });

  it("never marks a session thinking for a turn whose observation was lost: nothing is in progress to pulse for", () => {
    expect(sessionPanelToolbarSessions({
      runtimeStateBySessionId: {},
      selectedSession: { agentSession: { turn: { active: true, status: "observation_lost" } }, sessionId: "session-a" },
      selectedSessionId: "session-a",
      sessions: [{ sessionId: "session-a", sessionName: "Alpha" }]
    })).toMatchObject([{ agentThinking: false, sessionId: "session-a" }]);
  });

  it("never reports unknown or failed repository inspection as saved", () => {
    expect(sessionRepositoryWorkState(null)).toEqual({ checkedAt: "", state: "checking" });
    expect(sessionRepositoryWorkState({ error: "Git unavailable", unsaved: null })).toEqual({
      checkedAt: "",
      state: "unavailable"
    });
    expect(sessionRepositoryWorkState({ checkedAt: "now", unsaved: false })).toEqual({
      checkedAt: "now",
      state: "saved"
    });
    expect(sessionRepositoryWorkState({
      checkedAt: "now",
      changedPaths: ["one.js", "two.js"],
      unsaved: true,
      updateAvailable: true
    })).toEqual({
      changedCount: 2,
      checkedAt: "now",
      state: "unsaved",
      updateAvailable: true
    });
    expect(sessionRepositoryWorkState({
      checkedAt: "now",
      unsaved: false,
      updateAvailable: true
    })).toEqual({
      checkedAt: "now",
      state: "update_available"
    });
    expect(sessionRepositoryWorkState({
      loading: false, unsaved: null, updateAvailable: true, updateStatusPending: true
    })).toEqual({ checkedAt: "", state: "update_available", updateStatusPending: true });
    expect(sessionRepositoryWorkState({
      operation: { status: "running" },
      unsaved: true
    }).state).toBe("saving");
    expect(sessionRepositoryWorkState({
      updateOperation: { status: "failed" },
      unsaved: false
    }).state).toBe("needs_help");
    expect(sessionRepositoryWorkState({
      changedPaths: ["local.txt"],
      operation: {
        code: "vibe64_session_save_update_required",
        error: "Update before saving.",
        status: "failed"
      },
      unsaved: true,
      updateAvailable: true
    })).toEqual({
      changedCount: 1,
      checkedAt: "",
      state: "unsaved",
      updateAvailable: true
    });
  });

  it("shows a pin Update left behind the copy as a change to save, and says the pin moves from which commit to which", () => {
    const pinsToRecord = [{ commit: "05a1ec9".padEnd(40, "0"), from: "0123456789ab".padEnd(40, "c"), fullName: "example/shop" }];
    const repositoryWorkState = sessionRepositoryWorkState({ changedPaths: [], checkedAt: "now", pinsToRecord, unsaved: true });
    expect(repositoryWorkState).toEqual({ changedCount: 1, checkedAt: "now", pinsToRecord, state: "unsaved", updateAvailable: false });
    expect(repositoryWorkStateDescription({ repositoryWorkState }))
      .toBe("1 change: the pin of example/shop from 0123456789ab to 05a1ec900000 in vibe64.connections.lock.json");
  });

  it("keeps an unresolved Update conflict as needs help with its stored reason and next step", () => {
    const message = "2 files need review before this session can update: package-lock.json, package.json. Resolve them manually or with AI, then use Review resolved conflicts to apply Update. Fix it with AI can help with the repair.";
    const conflict = {
      code: "vibe64_session_update_conflict",
      conflictPaths: ["package-lock.json", "package.json"],
      conflictRecovery: { reviewId: "review-1" },
      error: message,
      finishedAt: "2026-10-25T14:49:52.000Z",
      status: "failed",
      updatedAt: "2026-10-25T14:49:52.000Z"
    };
    expect(sessionRepositoryWorkState({ unsaved: false, updateOperation: conflict })).toEqual({
      checkedAt: "",
      problem: {
        message,
        nextStep: "Resolve the listed files yourself, in Main chat or with Fix it with AI, then choose Review resolved conflicts on the Update notice.",
        operation: "update"
      },
      state: "needs_help",
      updateAvailable: false
    });
    // A failed Save shows its own reason; when both failed, the later failure does.
    const save = { code: "vibe64_session_save_git_failed", error: "The push was rejected.", status: "failed",
      updatedAt: "2026-10-26T09:00:00.000Z" };
    expect(sessionRepositoryWorkState({ operation: save, unsaved: true }).problem).toEqual({
      message: "The push was rejected.",
      nextStep: "Choose Fix it with AI on the Save notice, or fix the cause and save again.",
      operation: "save"
    });
    expect(sessionRepositoryWorkState({ operation: save, unsaved: true, updateOperation: conflict }).problem.operation)
      .toBe("save");
  });

  it("shows a session whose repository an AI task is fixing as being fixed, not as needing help", async () => {
    const { repositoryWorkStateDescription, repositoryWorkStateIcon, repositoryWorkStateLabel } =
      await import("../../src/lib/vibe64SessionRepositoryWorkState.js");
    const conflict = { code: "vibe64_session_update_conflict", conflictRecovery: { reviewId: "review-1" }, error: "1 file needs review.", status: "failed" };
    const repositoryAiTask = { message: "Fix Update is still running. Wait for it to finish first.", title: "Fix Update" };
    const fixing = sessionRepositoryWorkState({ repositoryAiTask, unsaved: true, updateAvailable: true, updateOperation: conflict });
    expect(fixing).toEqual({ checkedAt: "", repositoryAiTask, state: "fixing", updateAvailable: true });
    const item = { repositoryWorkState: fixing };
    expect(repositoryWorkStateLabel(item)).toBe("Being fixed with AI");
    expect(repositoryWorkStateDescription(item)).toBe("Being fixed with AI: Fix Update is still running. Wait for it to finish first.");
    expect(repositoryWorkStateIcon(item)).toBe("$pending");
    // The task's own Update shows as updating; once the task ends, the stored failure shows again.
    expect(sessionRepositoryWorkState({ repositoryAiTask, updateOperation: { status: "running" } }).state).toBe("updating");
    expect(sessionRepositoryWorkState({ unsaved: true, updateOperation: conflict }).state).toBe("needs_help");
  });

  it("keeps ten uninspected session chips in a bounded honest checking state", () => {
    const sessions = Array.from({ length: 10 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      status: "active"
    }));
    const projected = sessionPanelToolbarSessions({
      runtimeStateBySessionId: {
        "session-1": {
          repositoryWorkState: { checkedAt: "now", state: "unsaved" }
        }
      },
      selectedSession: sessions[0],
      selectedSessionId: "session-1",
      sessions
    });

    expect(projected).toHaveLength(10);
    expect(projected[0].repositoryWorkState.state).toBe("unsaved");
    expect(projected.slice(1).map((session) => session.repositoryWorkState.state))
      .toEqual(Array(9).fill("checking"));
    expect(projected.some((session) => session.repositoryWorkState.state === "saved")).toBe(false);
  });
});


import { computed, effectScope, nextTick, reactive, ref } from "vue";
import { vi } from "vitest";
import { useVibe64SessionPanel } from "../../src/composables/useVibe64SessionPanel.js";

const panelHarness = vi.hoisted(() => ({ data: null, registryInput: null, route: { query: {} } }));
vi.mock("vue-router", () => ({ useRoute: () => panelHarness.route }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => ref("project") }));
vi.mock("@/composables/useVibe64SessionData.js", () => ({ useVibe64SessionData: () => panelHarness.data }));
vi.mock("@/composables/useVibe64SessionRepositoryStatusRegistry.js", () => ({
  useVibe64SessionRepositoryStatusRegistry: input => {
    panelHarness.registryInput = input;
    return { observe: vi.fn(), refresh: vi.fn() };
  }
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: () => ({ data: ref({}), loadError: ref("") })
}));

function mountPanel() {
  const sessions = ref([
    { sessionId: "work", status: "active", draft: "keep working words" },
    { sessionId: "other", status: "active", draft: "keep other words" }
  ]);
  const selectedSessionId = ref("work");
  const selectSessionId = vi.fn(id => { selectedSessionId.value = id; });
  panelHarness.data = {
    sessions, selectedSessionId,
    selectedSession: computed(() => sessions.value.find(s => s.sessionId === selectedSessionId.value) || null),
    isSelectedSessionArchived: ref(false), sessionsApiPath: ref("/original/sessions"),
    sessionList: reactive({ loadError: "", isInitialLoading: false }),
    createSessionRunning: ref(false), canCreateSession: ref(false),
    createSessionVisible: ref(false), createSessionTitle: ref("Unavailable"),
    selectSessionId, refreshSessionData: vi.fn()
  };
  const props = reactive({});
  const scope = effectScope();
  const panel = scope.run(() => useVibe64SessionPanel(props, vi.fn()));
  return { scope, panel, props, data: panelHarness.data };
}

describe("mounted session hosts", () => {
  it("retains mounted sessions through failed refresh and excludes actual archiving sessions", async () => {
    const f = mountPanel();
    try {
      f.data.selectedSessionId.value = "other";
      await nextTick();
      expect(f.panel.selection.selectedSessionId).toBe("other");
      expect(f.panel.toolbar.sessions).toHaveLength(2);
      expect(panelHarness.registryInput.sessions).toBe(f.data.sessions);
      f.data.sessionList.loadError = "Updates unavailable";
      f.data.sessions.value = [];
      await nextTick();
      expect(f.panel.runtimeHostSessionIds.value).toEqual(["work", "other"]);
      f.data.sessionList.loadError = "";
      f.data.sessions.value = [{ sessionId: "other", archiving: true }];
      await nextTick();
      expect(f.panel.runtimeHostSessionIds.value).toEqual([]);
      expect(f.data.selectedSessionId.value).toBe("other");
      expect(f.data.selectSessionId).not.toHaveBeenCalled();
    } finally { f.scope.stop(); }
  });

  it("never mounts a runtime for a selected session this project does not list", async () => {
    const f = mountPanel();
    try {
      f.data.selectedSessionId.value = "another-projects-session";
      await nextTick();
      expect(f.panel.runtimeHostSessionIds.value).toEqual(["work"]);
      expect(panelHarness.registryInput.selectedSessionId()).toBe("");
      f.data.sessionList.loadError = "Updates unavailable";
      f.data.sessions.value = [];
      await nextTick();
      expect(f.panel.runtimeHostSessionIds.value).toEqual(["work"]);
    } finally { f.scope.stop(); }
  });

  it("mounts no runtime before the first list names the selected session", async () => {
    const f = mountPanel();
    try {
      f.data.sessionList.isInitialLoading = true;
      f.data.sessions.value = [];
      f.data.selectedSessionId.value = "linked";
      await nextTick();
      expect(f.panel.runtimeHostSessionIds.value).toEqual([]);
    } finally { f.scope.stop(); }
  });
});

describe("repository work state presentation", () => {
  it("labels and icons every derived state and falls back to checking", async () => {
    const {
      repositoryWorkState,
      repositoryWorkStateIcon,
      repositoryWorkStateLabel
    } = await import("../../src/lib/vibe64SessionRepositoryWorkState.js");
    expect(repositoryWorkState({ repositoryWorkState: { state: "bogus" } })).toBe("checking");
    expect(repositoryWorkStateLabel({ repositoryWorkState: { state: "saved" } })).toBe("All work is saved");
    expect(repositoryWorkStateLabel({ repositoryWorkState: { changedCount: 1, state: "unsaved" } })).toBe("1 change");
    expect(repositoryWorkStateLabel({
      repositoryWorkState: { changedCount: 0, state: "unsaved", updateAvailable: true }
    })).toBe("Unsaved changes; update available");
    // Each state's own icon: the chip tells the states apart by it.
    const icons = Object.fromEntries(["checking", "fixing", "needs_help", "saved", "saving", "unavailable", "unsaved", "update_available", "updating"]
      .map((state) => [state, repositoryWorkStateIcon({ repositoryWorkState: { state } })]));
    expect(icons).toEqual({
      checking: "$pending", fixing: "$pending", needs_help: "$error", saved: "$checkCircle", saving: "$pending",
      unavailable: "$error", unsaved: "$saveAs", update_available: "$cloudDownload", updating: "$pending"
    });
  });

  it("describes needs help with its reason and next step, and other states by their label", async () => {
    const { repositoryWorkStateDescription, repositoryWorkStateProblem } =
      await import("../../src/lib/vibe64SessionRepositoryWorkState.js");
    const problem = { message: "Update failed.", nextStep: "Choose Fix it with AI on the Update notice.", operation: "update" };
    expect(repositoryWorkStateDescription({ repositoryWorkState: { problem, state: "needs_help" } }))
      .toBe("Repository needs help: Update failed. Choose Fix it with AI on the Update notice.");
    expect(repositoryWorkStateProblem({ repositoryWorkState: { problem, state: "needs_help" } })).toBe(problem);
    expect(repositoryWorkStateProblem({ repositoryWorkState: { problem, state: "saved" } })).toBeNull();
    expect(repositoryWorkStateDescription({ repositoryWorkState: { state: "saved" } })).toBe("All work is saved");
  });

  it("warns before archiving work the project does not have", async () => {
    const { sessionArchiveWorkNotice } = await import("../../src/lib/vibe64SessionRepositoryWorkState.js");
    const unsaved = sessionArchiveWorkNotice({ changedCount: 69, state: "unsaved" });
    expect(unsaved).toMatchObject({ confirmLabel: "Archive without saving", kind: "unsaved" });
    expect(unsaved.message).toContain("69 unsaved changes");
    expect(unsaved.message).toContain("Save");
    expect(sessionArchiveWorkNotice({ changedCount: 1, state: "unsaved" }).message).toContain("1 unsaved change ");
    // Edited files with no pin to move: the count says it all, and the warning claims nothing about what they are.
    expect(sessionArchiveWorkNotice({ changedCount: 3, state: "unsaved" }).message).toBe(
      "This session has 3 unsaved changes that the project does not have yet. Archiving keeps them only in the session " +
      "archive, which cannot restore them to the project. To keep them, choose Cancel and use Save first."
    );
    for (const state of ["saved", "update_available"]) {
      expect(sessionArchiveWorkNotice({ state })).toBeNull();
    }
    for (const state of ["checking", "needs_help", "saving", "unavailable", "updating", "bogus"]) {
      expect(sessionArchiveWorkNotice({ state })).toMatchObject({ confirmLabel: "Archive session", kind: "unconfirmed" });
    }
    expect(sessionArchiveWorkNotice(null).kind).toBe("unconfirmed");
  });

  it("gives the archive confirmation the work state of the session being archived", () => {
    const sessions = [
      { repositoryWorkState: { state: "saved" }, sessionId: "session-a" },
      { repositoryWorkState: { changedCount: 3, state: "unsaved" }, sessionId: "session-b" }
    ];
    expect(sessionPanelArchiveWorkState({ archive: { sessionId: "session-b" }, sessions }))
      .toEqual({ changedCount: 3, state: "unsaved" });
    expect(sessionPanelArchiveWorkState({ archive: { sessionId: "session-a" }, sessions }))
      .toEqual({ state: "saved" });
    expect(sessionPanelArchiveWorkState({ archive: { sessionId: "session-x" }, sessions })).toBeNull();
    expect(sessionPanelArchiveWorkState({ archive: { sessionId: "" }, sessions })).toBeNull();
  });
});
