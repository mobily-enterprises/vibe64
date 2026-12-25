import { computed, createSSRApp, effectScope, h, nextTick, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ definitions: [], architecture: { name: "Architecture" }, database: { name: "Database" }, route: null }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/lib/vibe64AsyncComponent.js", () => ({
  defineVibe64AsyncComponent: (options) => {
    mocks.definitions.push(options);
    return { name: options.label, render: () => null };
  }
}));
vi.mock("@local/vibe64-system-graph/client", () => ({ loadVibe64ArchitectureView: async () => mocks.architecture }));
vi.mock("@local/vibe64-database-tools/client", () => ({ loadVibe64DatabaseWorkspace: async () => mocks.database }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionFiles.vue", () => ({ __esModule: true, default: { name: "Files" } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionSourceEditor.vue", () => ({ __esModule: true, default: { name: "SourceEditor" } }));
vi.mock("@/components/studio/Vibe64DashboardShell.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/Vibe64DestinationButton.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/common/Vibe64AsyncModuleState.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/learning/Vibe64LessonSheet.vue", () => ({ default: { render: () => null } }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({ LongTextPreviewBlocks: { render: () => null } }));
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks") }));

import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import { useVibe64SessionToolPane } from "../../src/composables/useVibe64SessionToolPane.js";
import Vibe64AutopilotProjectPanel from "../../src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue";

// A bare async component showed an empty pane when its chunk was stale or slow, with only a console warning: the panes
// load through the app's own, which shows a skeleton and, when the import fails, Retry and Reload Vibe64. The panel
// builds them when it is set up, so the test sets one up as the session's Files tool.
it("loads Files, the source editor, Architecture and Database through the app's recoverable async component", async () => {
  mocks.route = reactive({ path: "/app/project/chat-test/dashboard/files", query: {} });
  const scope = effectScope();
  try {
    const props = reactive({ active: true, page: {}, projectContext: {}, projectPane: "dashboard", session: { sessionId: "session-1", metadata: {} },
      sessionArchive: {}, sessionSelectionArchived: false, sessionsApiPath: "/api/sessions" });
    const pane = scope.run(() => useVibe64SessionToolPane(props, vi.fn(), {
      actorKey: ref("owner"), assistantAccessPending: ref(false), assistantDirectAllowed: ref(true), projectSlug: ref("chat-test"),
      requestSaveWork: vi.fn(), sessionId: computed(() => props.session.sessionId), sessionSourceRoot: ref("/source")
    }));
    const view = { ...pane, props, dashboardContext: pane.dashboardSessionContext, lessonShown: ref(false),
      agentActive: false, assistantAccessScopeKey: "scope", assistantCanUsePurpose: () => true, assistantDraftAvailable: false,
      assistantPurposes: {}, fileBookmarks: [], projectSlug: "chat-test", sessionId: "session-1" };
    await nextTick();
    const app = createSSRApp({ render: () => h(Vibe64AutopilotProjectPanel, { view }, { dashboard: () => null }) });
    app.provide(VIBE64_AI_TASKS_KEY, { task: null, start: vi.fn() });
    app.use(createVuetify());
    await renderToString(app);
  } finally { scope.stop(); }

  expect(mocks.definitions.map((definition) => definition.label)).toEqual(["Files", "the source editor", "Architecture", "Database"]);
  const [files, editor, architecture, database] = await Promise.all(mocks.definitions.map((definition) => definition.loader()));
  expect(files.default.name).toBe("Files");
  expect(editor.default.name).toBe("SourceEditor");
  // The two packages give the component itself; the async component takes a module's default.
  expect(architecture.default).toBe(mocks.architecture);
  expect(database.default).toBe(mocks.database);
});
