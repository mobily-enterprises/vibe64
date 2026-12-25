import { computed, createSSRApp, effectScope, h, nextTick, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

const route = reactive({ path: "/app/project/chat-test/dashboard/files", query: {} });
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(async (path) => { route.path = path; }) })
}));
// The panel's own children are stand-ins, as in vibe64AutopilotProjectPanel.vitest.js; Files shows the state it was given.
vi.mock("@/components/studio/Vibe64DashboardShell.vue", async () => {
  const { h: render } = await import("vue");
  return { default: { setup: (_props, { slots }) => () => render("div", { class: "dashboard-shell" }, slots.default?.()) } };
});
vi.mock("@/components/studio/Vibe64DestinationButton.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/common/Vibe64AsyncModuleState.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/learning/Vibe64LessonSheet.vue", () => ({ default: { render: () => null } }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({ LongTextPreviewBlocks: { render: () => null } }));
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks") }));
// The panel loads Files through the app's recoverable async component, whose load a server render does not wait for: here
// it is Vue's own, which the render awaits.
vi.mock("@/lib/vibe64AsyncComponent.js", async () => {
  const { defineAsyncComponent } = await import("vue");
  return { defineVibe64AsyncComponent: ({ loader }) => defineAsyncComponent(async () => (await loader()).default) };
});
vi.mock("@/components/studio/vibe64-session/Vibe64SessionFiles.vue", async () => {
  const { h: render } = await import("vue");
  return { __esModule: true,
    default: { props: { active: Boolean }, setup: (props) => () => render("div", { "data-files-active": String(props.active) }) } };
});

import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import { useVibe64SessionToolPane } from "../../src/composables/useVibe64SessionToolPane.js";
import Vibe64AutopilotProjectPanel from "../../src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue";

let scope = effectScope();
afterEach(() => {
  scope.stop();
  scope = effectScope();
});

function sessionHost({ active, projectPane = "dashboard" }) {
  const props = reactive({ active, page: {}, projectContext: {}, projectPane, session: { sessionId: "session-1", metadata: {} },
    sessionArchive: {}, sessionSelectionArchived: false, sessionsApiPath: "/api/sessions" });
  const pane = scope.run(() => useVibe64SessionToolPane(props, vi.fn(), {
    actorKey: ref("owner"), assistantAccessPending: ref(false), assistantDirectAllowed: ref(true), projectSlug: ref("chat-test"),
    requestSaveWork: vi.fn(), sessionId: computed(() => props.session.sessionId), sessionSourceRoot: ref("/source")
  }));
  const view = { ...pane, props, dashboardContext: pane.dashboardSessionContext, lessonShown: ref(false),
    agentActive: false, assistantAccessScopeKey: "scope", assistantCanUsePurpose: () => true, assistantDraftAvailable: false,
    assistantPurposes: {}, fileBookmarks: [], projectSlug: "chat-test", sessionId: "session-1" };
  return { props, view };
}

async function filesActive(host) {
  const app = createSSRApp({ render: () => h(Vibe64AutopilotProjectPanel, { view: host.view }, { dashboard: () => null }) });
  app.provide(VIBE64_AI_TASKS_KEY, { task: null, start: vi.fn() });
  app.use(createVuetify());
  const html = await renderToString(app);
  return [...html.matchAll(/data-files-active="([^"]+)"/gu)].map(([, value]) => value);
}

// A hidden session's Files (or Files behind another project pane or tool) must report itself inactive, so its editor
// closes its file watch (useVibe64SourceEditorFileSync.vitest.js); only the shown host on the Files tool is active.
it("tells Files it is active only for the shown session on the Files tool of the Dashboard pane", async () => {
  route.path = "/app/project/chat-test/dashboard/files";
  const shown = sessionHost({ active: true });
  await nextTick();
  expect(shown.view.rightPaneTab.value).toBe("editor");
  expect(await filesActive(shown)).toEqual(["true"]);

  shown.props.active = false;
  expect(await filesActive(shown), "a session that is not shown").toEqual(["false"]);

  shown.props.active = true;
  shown.props.projectPane = "preview";
  expect(await filesActive(shown), "another project pane").toEqual(["false"]);
});
