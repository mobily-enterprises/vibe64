import path from "node:path";
import { computed, defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const mocks = vi.hoisted(() => ({ branches: null, exactBranch: null, endpointOptions: [] }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  // The dialog's first resource is its branch list, the second the exact check of a new branch's name.
  useEndpointResource: (options) => {
    mocks.endpointOptions.push(options);
    return mocks.endpointOptions.length > 1 ? mocks.exactBranch : mocks.branches;
  }
}));
vi.mock("@jskit-ai/http-web/client/components/SelectField", () => ({ default: { render: () => null } }));
vi.mock("@local/vibe64-accounts/client", () => ({
  requestVibe64AiOnboarding: vi.fn(),
  useModelRouting: () => ({ loadError: ref(""), mainChatSelection: computed(() => senior),
    resource: { data: ref({ ok: true }), isInitialLoading: ref(false), reload: vi.fn() } })
}));
vi.mock("@/lib/vibe64AccountConnectionsDialog.js", () => ({ requestVibe64AccountConnectionsDialog: vi.fn() }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue", () => ({ default: { render: () => null } }));

const senior = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
  modelId: "gpt-6-astra", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
const { default: Dialog } = await import("../../src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue");
compileClientRender(Dialog, path.resolve("src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue"), "assistant-dialog-quality");

const CHECK_FAILED = "The new branch name could not be checked.";
let app;
beforeEach(() => {
  vi.useFakeTimers();
  mocks.endpointOptions = [];
  mocks.branches = {
    data: ref({ defaultBranch: "main", branches: [{ name: "main", commit: "a".repeat(40) }] }),
    isLoading: ref(false), isInitialLoading: ref(false), isFetching: ref(false), loadError: ref(""), reload: vi.fn()
  };
  mocks.exactBranch = { data: ref(undefined), isFetching: ref(false), loadError: ref(""), reload: vi.fn() };
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

function widget(tag, name) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, { ...attrs, "data-widget": name }, slots.default?.())
  });
}

function mount() {
  app = createTreeRenderer().createApp(Dialog, {
    modelValue: true,
    toolbar: { createSession: vi.fn(), projectContext: { slug: "app", repository: { mode: "github", defaultBranch: "main" } } }
  });
  for (const [name, tag] of [["VAlert", "div"], ["VBtn", "button"], ["VCard", "div"], ["VCardActions", "div"], ["VCardText", "div"],
    ["VCardTitle", "div"], ["VDialog", "div"], ["VProgressLinear", "div"], ["VSelect", "span"], ["VSkeletonLoader", "div"],
    ["VTextField", "span"]]) app.component(name, widget(tag, name));
  app.provide(ssrContextKey, { modules: new Set() });
  const root = { children: [], props: {}, tag: "root" };
  app.mount(root);
  const widgets = (name) => allNodes(root).filter((node) => node.tag && node.props["data-widget"] === name);
  return { root, state: app._instance.setupState, widgets };
}

it("is named for what it starts", () => {
  expect(mount().widgets("VDialog")[0].props["aria-label"]).toBe("Start an AI session");
});

// The check of a new branch's name that failed left the name field clean and Create enabled: the person learned of a
// taken name, or of the failed check, only from the server's later refusal.
it("tells the person a new branch's name could not be checked, offers Try again, and holds Create until it is", async () => {
  const view = mount();
  view.state.branchMode = "new";
  view.state.newBranchName = "feature/cart";
  await nextTick();
  vi.advanceTimersByTime(300);
  await nextTick();
  expect(view.state.branchSelectionReady, "the name is read and free").toBe(true);
  expect(view.widgets("VAlert")).toEqual([]);

  mocks.exactBranch.loadError.value = CHECK_FAILED;
  await nextTick();
  const [alert] = view.widgets("VAlert");
  expect(alert.props.type).toBe("error");
  expect(textOf(alert)).toContain(CHECK_FAILED);
  const retry = view.widgets("VBtn").find((node) => textOf(node).includes("Try again"));
  retry.props.onClick();
  expect(mocks.exactBranch.reload).toHaveBeenCalledOnce();
  expect(view.state.branchSelectionReady, "a name not known to be free is not created").toBe(false);
  const create = view.widgets("VBtn").find((node) => textOf(node).includes("Create branch & session"));
  expect(create.props.disabled).toBe(true);
});

it("does not blame a name the person has since changed for the failed check of the old one", async () => {
  const view = mount();
  view.state.branchMode = "new";
  view.state.newBranchName = "feature/cart";
  await nextTick();
  vi.advanceTimersByTime(300);
  mocks.exactBranch.loadError.value = CHECK_FAILED;
  await nextTick();
  expect(view.widgets("VAlert")).toHaveLength(1);
  view.state.newBranchName = "feature/checkout";
  await nextTick();
  expect(view.widgets("VAlert"), "the new name's check has not run yet").toEqual([]);
});
