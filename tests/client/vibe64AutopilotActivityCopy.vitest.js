import * as vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// The session activity's Save, Update and workspace preparation output, copied with its Copy button: the person hears
// that it was copied, or that the browser would not copy it, which before went unreported (a rejection nobody caught).
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks"), Vibe64AiTaskButton: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/WorkspaceSetupToolRows.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/repository/GitStandInIdentityNotice.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/Vibe64TemporaryActionTerminal.vue", () => ({ default: { render: () => null } }));
const feedback = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => feedback }));
const clipboard = vi.hoisted(() => ({ write: null }));
vi.mock("@/lib/clipboard.js", () => ({ writeClipboardText: (...args) => clipboard.write(...args) }));

const { VIBE64_AI_TASKS_KEY } = await import("@local/vibe64-ai-tasks/client");
const { default: Vibe64AutopilotActivity } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue");

const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  feedback.error.mockReset();
  feedback.success.mockReset();
});

// The session activity's own setup, on a view holding no more than its props.
function mountActivity() {
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ ...Vibe64AutopilotActivity, render: () => null }, { view: { props: vue.reactive({}) } });
  app.provide(vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_AI_TASKS_KEY, { task: null, projection: {} });
  app.mount({});
  apps.push(app);
  return app._instance.setupState;
}

it("says the output was copied once it is on the clipboard", async () => {
  clipboard.write = vi.fn(async () => true);
  const activity = mountActivity();
  await activity.copyActivityOutput("npm ci\nadded 12 packages");
  expect(clipboard.write).toHaveBeenCalledWith("npm ci\nadded 12 packages");
  expect(feedback.success).toHaveBeenCalledWith("Output copied.");
  expect(feedback.error).not.toHaveBeenCalled();
});

it("tells the person when the browser refuses to copy the output, and the refusal goes no further", async () => {
  clipboard.write = vi.fn(async () => { throw new Error("Clipboard API is unavailable."); });
  const activity = mountActivity();
  await expect(activity.copyActivityOutput("npm ci")).resolves.toBe(false);
  expect(feedback.error).toHaveBeenCalledWith(null, "This browser would not copy the output. Select it in the details and copy it yourself.");
  expect(feedback.success).not.toHaveBeenCalled();
});
