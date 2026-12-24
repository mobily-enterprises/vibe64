import { computed, createSSRApp, effectScope, h, nextTick, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

const route = reactive({ path: "/app/project/chat-test/dashboard/changes", query: {} });
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(async (path) => { route.path = path; }) })
}));
// The panel's own children are stand-ins: the Dashboard shell shows its content, the rest show nothing.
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

import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import { useVibe64SessionToolPane } from "../../src/composables/useVibe64SessionToolPane.js";
import Vibe64AutopilotProjectPanel from "../../src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue";

// Each test's tool panes live in a scope of their own, stopped after it.
let scope = effectScope();
afterEach(() => {
  scope.stop();
  scope = effectScope();
});

// A session host's project side: the session tool pane as the Autopilot view builds it, on this session's props.
function sessionHost(sessionId, active) {
  const props = reactive({ active, page: {}, projectContext: {}, projectPane: "dashboard", session: { sessionId, metadata: {} },
    sessionArchive: {}, sessionSelectionArchived: false, sessionsApiPath: "/api/sessions" });
  const pane = scope.run(() => useVibe64SessionToolPane(props, vi.fn(), {
    actorKey: ref("owner"), assistantAccessPending: ref(false), assistantDirectAllowed: ref(true), projectSlug: ref("chat-test"),
    requestSaveWork: vi.fn(), sessionId: computed(() => props.session.sessionId), sessionSourceRoot: ref("")
  }));
  return { props, view: { ...pane, props, dashboardContext: pane.dashboardSessionContext, lessonShown: ref(false) } };
}

// The Dashboard pages the panels mount, as their server render shows them (this suite compiles components for it).
async function mountedPages(hosts) {
  const app = createSSRApp({ render: () => hosts.map(({ view }) => h(Vibe64AutopilotProjectPanel, { view }, {
    dashboard: ({ dashboardContext }) => h("div", { "data-dashboard-page": dashboardContext.sessionId })
  })) });
  app.provide(VIBE64_AI_TASKS_KEY, { task: null, start: vi.fn() });
  app.use(createVuetify());
  const html = await renderToString(app);
  return [...html.matchAll(/data-dashboard-page="([^"]+)"/gu)].map(([, sessionId]) => sessionId);
}

// A session left on Current changes kept the routed Dashboard page mounted in its hidden host after another session was
// selected: Current changes renders the page outside the Dashboard shell, with no check that its host is the shown one,
// so every such host repeated the page's reads and render.
it("mounts the routed Dashboard page only in the shown host, a hidden one left on Current changes included", async () => {
  route.path = "/app/project/chat-test/dashboard/changes";
  const hosts = [sessionHost("session-1", true), sessionHost("session-2", false), sessionHost("session-3", false)];
  await nextTick();
  expect(hosts[0].view.rightPaneTab.value).toBe("changes");
  expect(await mountedPages(hosts)).toEqual(["session-1"]);

  hosts[0].props.active = false;
  hosts[1].props.active = true;
  route.path = "/app/project/chat-test/dashboard/env";
  await nextTick();
  await nextTick();
  expect(hosts[0].view.rightPaneTab.value, "the hidden host keeps its tool").toBe("changes");
  expect(await mountedPages(hosts)).toEqual(["session-2"]);

  // Back on the session left on Current changes, its page is mounted there again, and only there.
  hosts[1].props.active = false;
  hosts[0].props.active = true;
  route.path = "/app/project/chat-test/dashboard/changes";
  await nextTick();
  await nextTick();
  expect(await mountedPages(hosts)).toEqual(["session-1"]);
});

// The Changes page reads the session's work again after its own read (vibe64RepositoryWorkspace.vitest.js): it takes the
// refresh from the Dashboard context the session's tool pane hands its pages.
it("hands the session's work refresh to the Dashboard pages", () => {
  const host = sessionHost("session-1", true);
  const refreshSessionWork = vi.fn();
  host.props.refreshSessionWork = refreshSessionWork;
  expect(host.view.dashboardContext.value.refreshSessionWork).toBe(refreshSessionWork);
});
