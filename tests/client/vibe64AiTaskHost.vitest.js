// The session's AI task host (Vibe64AiTaskHost.vue): a repository task's start and end read the session's work again,
// and the check-output panel shows what the task's own check printed, for each kind. 23 Dec 2026: no test mounted it.
import { createRenderer, h, reactive, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ host: null }));
vi.mock("vue-router", () => ({ useRoute: () => ({ query: {} }), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@local/vibe64-ai-tasks/client", () => ({
  useAiTaskHost: () => mocks.host,
  VIBE64_AI_TASKS_KEY: Symbol("ai-tasks"),
  Vibe64AiTaskTray: { render: () => null },
  Vibe64AiTaskWindow: { render: () => null }
}));
vi.mock("@/composables/useAiTaskConversation.js", () => ({ useAiTaskConversation: () => ({ task: ref(null) }) }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64AiTaskChat.vue", () => ({ default: { render: () => null } }));
import AiTaskHost from "../../src/components/studio/vibe64-session/Vibe64AiTaskHost.vue";

let app;
function mount(viewProps) {
  mocks.host = reactive({ task: null, open: false, projection: null, toast: null });
  const view = {
    aiTaskComposer: ref(null), assistantCanConfigureRouting: ref(false), connectionRecoveryVisible: ref(false),
    mainChat: ref(null), previewAttachmentState: ref(null), projectSlug: ref("shop"), props: viewProps,
    reviewResolvedUpdate: vi.fn(), sessionId: ref("s-1")
  };
  const component = { ...AiTaskHost, render: () => null };
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h(component, { view }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.subTree.component.setupState;
}
const settle = async () => { for (let round = 0; round < 3; round++) await Promise.resolve(); };
afterEach(() => {
  app?.unmount();
  app = null;
});

describe("AI task host", () => {
  it("reads the session's work again when a repository task starts and when it ends, never for another task", async () => {
    const viewProps = reactive({ active: true, sessionsApiPath: "/api/sessions", refreshSessionWork: vi.fn(async () => ({})) });
    mount(viewProps);
    mocks.host.task = { id: "t-1", kind: "update", active: true, repository: true };
    await settle();
    expect(viewProps.refreshSessionWork).toHaveBeenCalledTimes(1);
    mocks.host.task = { id: "t-1", kind: "update", active: false, repository: true };
    await settle();
    expect(viewProps.refreshSessionWork).toHaveBeenCalledTimes(2);
    // A task that is not about the repository changes nothing Save or the tab say.
    mocks.host.task = { id: "t-2", kind: "workspace-setup", active: true, repository: false };
    await settle();
    expect(viewProps.refreshSessionWork).toHaveBeenCalledTimes(2);
  });

  it("shows the check output of the task's own kind: Save's or Update's events, or the workspace setup's transcript", async () => {
    const viewProps = reactive({
      active: true,
      sessionsApiPath: "/api/sessions",
      refreshSessionWork: vi.fn(async () => ({})),
      session: { workspaceSetup: { transcript: "  npm ci\nadded 12 packages  " } },
      workState: {
        operation: { events: [{ message: "Saving." }, { message: "  " }, { message: "Pushed to main." }] },
        updateOperation: { events: [{ message: "Merging." }, { message: "2 files conflict." }] }
      }
    });
    const state = mount(viewProps);
    expect(state.checkOutput).toBe("");
    mocks.host.task = { id: "t-1", kind: "save", active: true, repository: true };
    expect(state.checkOutput).toBe("Saving.\nPushed to main.");
    mocks.host.task = { id: "t-1", kind: "update", active: true, repository: true };
    expect(state.checkOutput).toBe("Merging.\n2 files conflict.");
    mocks.host.task = { id: "t-1", kind: "workspace-setup", active: true, repository: false };
    expect(state.checkOutput).toBe("npm ci\nadded 12 packages");
  });
});
