import { computed, createRenderer, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resource: null, branches: null, exactBranch: null, branchOptions: null, endpointOptions: [],
  routingOptions: null, openSettings: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  // The dialog's first resource is its branch list, the second the exact check of a new branch's name.
  useEndpointResource: (options) => {
    mocks.endpointOptions.push(options);
    if (mocks.endpointOptions.length > 1) return mocks.exactBranch;
    mocks.branchOptions = options;
    return mocks.branches;
  }
}));
vi.mock("@local/vibe64-accounts/client", () => ({
  useModelRouting: (options) => (mocks.routingOptions = options, { resource: mocks.resource, loadError: ref(""),
    mainChatSelection: computed(() => mocks.resource.data.value?.setups?.owner?.roles?.senior?.effective ||
      mocks.resource.data.value?.setups?.owner?.roles?.senior?.recommendation || null) })
}));
vi.mock("@/lib/vibe64AccountConnectionsDialog.js", () => ({ requestVibe64AccountConnectionsDialog: mocks.openSettings }));
import AssistantSessionDialog from "../../src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue";

const senior = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
  modelId: "gpt-6-astra", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
const deepseek = { schema: "vibe64.assistant-selection.v1", engineId: "opencode", agentId: "build", modelProviderId: "deepseek",
  modelId: "deepseek-v4-pro", variantId: "high", catalogRevision: `sha256:${"b".repeat(64)}` };
let app;
function mount(toolbar = {}, open = ref(true)) {
  const createSession = vi.fn(async () => ({ ok: true, sessionId: "new-chat" }));
  const created = vi.fn();
  const update = vi.fn();
  mocks.endpointOptions = [];
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const dialog = { ...AssistantSessionDialog, render: () => null };
  app = renderer.createApp({ render: () => h(dialog, {
    modelValue: open.value, toolbar: { createSession, ...toolbar }, onCreated: created, "onUpdate:modelValue": update
  }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { state: app._instance.subTree.component.setupState, createSession, created, update };
}
beforeEach(() => {
  mocks.openSettings.mockReset();
  mocks.branchOptions = null;
  mocks.branches = {
    data: ref({ defaultBranch: "main", branches: [{ name: "main", commit: "a".repeat(40) }] }),
    isLoading: ref(false), isInitialLoading: ref(false), isFetching: ref(false), loadError: ref(""), reload: vi.fn()
  };
  mocks.exactBranch = { data: ref(undefined), isFetching: ref(false), loadError: ref("") };
  mocks.resource = { data: ref({ ok: true, setups: { owner: { roles: { senior: { effective: senior, recommendation: null } } } } }),
    isInitialLoading: ref(false), reload: vi.fn() };
});
afterEach(() => {
  app?.unmount();
  vi.useRealTimers();
});

it("shows main chat's AI from the owner's setup and submits no tool or model choice", async () => {
  const f = mount();
  expect(f.state.mainSelection).toEqual(senior);
  // The dialog never waits for every engine's live model catalogue.
  expect(mocks.routingOptions.view).toBe("main");
  f.state.openConnectionSettings();
  expect(mocks.openSettings).toHaveBeenCalledWith({ section: "ai" });
  await f.state.submit();
  expect(f.createSession).toHaveBeenCalledWith({}, {});
  expect(f.created).toHaveBeenCalledWith({ ok: true, sessionId: "new-chat" });
  expect(f.update).toHaveBeenCalledWith(false);
});

it("uses Senior's recommendation before the setup is saved and cannot submit without an AI", async () => {
  mocks.resource.data.value.setups.owner.roles.senior = { effective: null, recommendation: senior };
  expect(mount().state.mainSelection).toEqual(senior);
  app.unmount();
  mocks.resource.data.value.setups.owner.roles.senior = { effective: null, recommendation: null };
  const f = mount();
  await f.state.submit();
  expect(f.createSession).not.toHaveBeenCalled();
});

it("creation stays open on failure", async () => {
  const f = mount();
  f.createSession.mockResolvedValue({ ok: false, error: "Routing changed" });
  await f.state.submit();
  expect(f.created).not.toHaveBeenCalled();
  expect(f.update).not.toHaveBeenCalled();
});

it("creation publishes a reviewed branch selection", async () => {
  const f = mount({ projectContext: { slug: "app", repository: { mode: "github", defaultBranch: "main" } } });
  expect(mocks.branchOptions.enabled.value).toBe(false);
  f.state.branchMode = "new";
  f.state.newBranchName = "feature/review";
  await f.state.submit();
  expect(f.createSession).toHaveBeenCalledWith({}, {
    repositoryBranch: { name: "feature/review", fromBranch: "main", expectedCommit: "a".repeat(40) }
  });
});

it("the branch list reads 10 branches, searches on the server once typing pauses, and checks a new name exactly", async () => {
  vi.useFakeTimers();
  const f = mount({ projectContext: { slug: "app", repository: { mode: "github", defaultBranch: "main" } } });
  const [list, exact] = mocks.endpointOptions;
  f.state.branchMode = "existing";
  expect(list.enabled.value).toBe(true);
  expect(list.readQuery.value).toEqual({ limit: 10 });
  f.state.branchSearch = "feat";
  await nextTick();
  expect(list.readQuery.value).toEqual({ limit: 10 });
  vi.advanceTimersByTime(300);
  expect(list.readQuery.value).toEqual({ limit: 10, search: "feat" });
  expect(list.queryKey.value).toEqual(["vibe64.branches", list.path.value, "feat"]);
  // A search's page need not list the chosen branch: it stays chosen and shown, with the commit read for it.
  mocks.branches.data.value = { defaultBranch: "main", defaultCommit: "a".repeat(40), total: 1, branches: [{ name: "feature-1", commit: "b".repeat(40) }] };
  await nextTick();
  expect(f.state.selectedBranch).toEqual({ name: "main", commit: "a".repeat(40) });
  expect(f.state.branchItems.map((item) => item.name)).toEqual(["main", "feature-1"]);
  // The field showing the chosen name is no search.
  f.state.branchSearch = "main";
  await nextTick();
  vi.advanceTimersByTime(300);
  expect(list.readQuery.value).toEqual({ limit: 10 });

  f.state.branchMode = "new";
  f.state.newBranchName = "feature/taken";
  await nextTick();
  expect(exact.enabled.value).toBe(false);
  vi.advanceTimersByTime(300);
  expect(exact.enabled.value).toBe(true);
  expect(exact.readQuery.value).toEqual({ name: "feature/taken" });
  mocks.exactBranch.data.value = { branches: [{ name: "feature/taken", commit: "c".repeat(40) }] };
  expect(f.state.branchAlreadyExists).toBe(true);
  await f.state.submit();
  expect(f.createSession).not.toHaveBeenCalled();
  f.state.newBranchName = "feature/free";
  await f.state.submit();
  expect(f.createSession).toHaveBeenCalledWith({}, {
    repositoryBranch: { name: "feature/free", fromBranch: "main", expectedCommit: "a".repeat(40) }
  });
});

it("Change chooses this new session's AI in place, and Create starts its chat on that choice", async () => {
  mocks.resource.data.value.canConfigure = true;
  const f = mount();
  expect(f.state.aiSummary).toBe("Runs on your main AI: Codex (gpt-6-astra default)");
  expect(f.state.customOpen).toBe(false);
  f.state.openSessionAiChoice();
  // The existing Custom picker opens here; it is not the workspace's AI setup.
  expect(f.state.customOpen).toBe(true);
  expect(mocks.openSettings).not.toHaveBeenCalled();
  expect(await f.state.chooseSessionAi(deepseek)).toEqual({ ok: true });
  expect(f.state.aiSummary).toBe("This session runs on: OpenCode (deepseek-v4-pro high)");
  await f.state.submit();
  expect(f.createSession).toHaveBeenCalledWith(deepseek, {});
});

it("main chat's own model, Use main AI and reopening the dialog keep the main AI", async () => {
  mocks.resource.data.value.canConfigure = true;
  const open = ref(true);
  const f = mount({}, open);
  f.state.chooseSessionAi({ ...senior, catalogRevision: `sha256:${"c".repeat(64)}` });
  expect(f.state.sessionAi).toBe(null);
  f.state.chooseSessionAi(deepseek);
  f.state.useMainAi();
  expect(f.state.sessionAi).toBe(null);
  f.state.chooseSessionAi(deepseek);
  open.value = false; await nextTick(); open.value = true; await nextTick();
  expect(f.state.sessionAi).toBe(null);
  await f.state.submit();
  expect(f.createSession).toHaveBeenCalledWith({}, {});
});

it("only someone who manages AI can choose another model for the session", () => {
  mocks.resource.data.value.canConfigure = false;
  const f = mount();
  expect(f.state.canChooseSessionAi).toBe(false);
  f.state.openSessionAiChoice();
  expect(f.state.customOpen).toBe(false);
});
