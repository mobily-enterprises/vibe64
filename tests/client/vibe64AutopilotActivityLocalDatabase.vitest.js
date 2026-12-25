import * as vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// The workspace preparation's local database panel loads its own chunk. A bare async component showed nothing when that
// chunk was stale or slow; it loads through the app's own async component, which shows a skeleton and, when the import
// fails, Retry and Reload Vibe64.
const mocks = vi.hoisted(() => ({ definitions: [], server: { name: "LocalDatabaseServer" } }));
vi.mock("@/lib/vibe64AsyncComponent.js", () => ({
  defineVibe64AsyncComponent: (options) => {
    mocks.definitions.push(options);
    return { name: options.label, render: () => null };
  }
}));
vi.mock("@local/vibe64-database-tools/client", () => ({ loadLocalDatabaseServer: async () => mocks.server }));
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks"), Vibe64AiTaskButton: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/WorkspaceSetupToolRows.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/repository/GitStandInIdentityNotice.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/Vibe64TemporaryActionTerminal.vue", () => ({ default: { render: () => null } }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => ({ error: vi.fn(), success: vi.fn() }) }));

const { VIBE64_AI_TASKS_KEY } = await import("@local/vibe64-ai-tasks/client");
const { default: Vibe64AutopilotActivity } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue");

const apps = [];
afterEach(() => { for (const app of apps.splice(0)) app.unmount(); });

it("loads the local database panel through the app's recoverable async component", async () => {
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ ...Vibe64AutopilotActivity, render: () => null }, { view: { props: vue.reactive({}) } });
  app.provide(vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_AI_TASKS_KEY, { task: null, projection: {} });
  app.mount({});
  apps.push(app);

  expect(mocks.definitions.map((definition) => definition.label)).toEqual(["Local database"]);
  // The package gives the component itself; the async component takes a module's default.
  const loaded = await mocks.definitions[0].loader();
  expect(loaded.default).toBe(mocks.server);
});
