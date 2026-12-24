// Creating an issue, editing one issue's labels, and creating a label.
import { createRenderer, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  catalog: null,
  cancel: vi.fn(async () => null),
  setQueryData: vi.fn(),
  feedback: { error: vi.fn(), success: vi.fn() }
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", async () => {
  const { ref: vueRef, toValue } = await import("vue");
  return {
    useEndpointResource: (options) => toValue(options.queryKey)[0] === "vibe64.issueLabels"
      ? { data: mocks.catalog, reload: vi.fn(), isFetching: vueRef(false), isLoading: vueRef(false),
        isInitialLoading: vueRef(false), loadError: vueRef("") }
      : { save: mocks.save, data: vueRef(null) }
  };
});
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => mocks.feedback }));
vi.mock("@jskit-ai/http-web/client/components/SelectField", () => ({ default: { render: () => null } }));
vi.mock("@tanstack/vue-query", () => ({
  useQueryClient: () => ({ cancelQueries: mocks.cancel, setQueryData: mocks.setQueryData })
}));

const { default: GithubIssueEditorDialog } = await import("../../src/components/studio/GithubIssueEditorDialog.vue");
const { default: GithubNewLabelButton } = await import("../../src/components/studio/GithubNewLabelButton.vue");

const basePath = "/api/projects/shop/vibe64/issues";
const labelsPath = "/api/projects/shop/vibe64/issue-labels";
const repositoryLabels = [{ name: "Bug", color: "d73a4a" }, { name: "docs", color: "0075ca" }, { name: "ui", color: "8957e5" }];
const issue = { number: 12, title: "Login breaks", body: "Steps", viewerCanUpdate: true,
  labels: { nodes: [{ name: "Bug" }, { name: "docs" }, { name: "ui" }] } };

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  vi.clearAllMocks();
});

function mount(component, props) {
  const view = ref();
  const logicOnly = { ...component, render: () => null };
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h(logicOnly, { ref: view, ...props }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return view.value.$.setupState;
}

function mountEditor(fields, permissions = {}) {
  mocks.catalog = ref({ labels: repositoryLabels, ...permissions });
  const props = reactive({ modelValue: true, basePath, onSaved: vi.fn(), "onUpdate:modelValue": vi.fn(), ...fields });
  return { props, state: mount(GithubIssueEditorDialog, props) };
}

it("saves an issue's labels as its whole remaining set, which GitHub takes as a replacement", async () => {
  mocks.save.mockResolvedValue({ ok: true, issue: { number: 12 } });
  const { props, state } = mountEditor({ mode: "labels", issue }, { canEditLabels: true });
  expect(state.heading).toBe("Edit labels");
  expect(state.selectedLabels).toEqual(["Bug", "docs", "ui"]);
  state.selectedLabels = ["Bug", "ui"];
  await state.submit();
  expect(state.path).toBe(`${basePath}/12/labels`);
  expect(mocks.save).toHaveBeenCalledWith({ labels: ["Bug", "ui"] }, { method: "PUT" });
  expect(props.onSaved).toHaveBeenCalledWith({ number: 12, basePath });
  expect(props["onUpdate:modelValue"]).toHaveBeenCalledWith(false);
});

it("saves no labels for an account GitHub does not let edit them", async () => {
  const { state } = mountEditor({ mode: "labels", issue }, { canEditLabels: false });
  expect(state.canSubmit).toBe(false);
  await state.submit();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("creates an issue with its trimmed title, description and chosen labels", async () => {
  mocks.save.mockResolvedValue({ ok: true, issue: { number: 13 } });
  const { props, state } = mountEditor({ mode: "create", issue: null }, { canCreateWithLabels: true });
  expect([state.heading, state.selectedLabels, state.canSetLabels]).toEqual(["New issue", [], true]);
  expect(state.canSubmit).toBe(false);
  Object.assign(state, { title: "  Broken login  ", body: "Steps to reproduce", selectedLabels: ["Bug"] });
  await state.submit();
  expect(state.path).toBe(basePath);
  expect(mocks.save).toHaveBeenCalledWith({ title: "Broken login", body: "Steps to reproduce", labels: ["Bug"] }, { method: "POST" });
  expect(mocks.feedback.success).toHaveBeenCalledWith("Issue created.");
  expect(props.onSaved).toHaveBeenCalledWith({ number: 13, basePath });
});

it("keeps a new issue's labels closed to an account without write access", () => {
  const { state } = mountEditor({ mode: "create", issue: null }, { canCreateWithLabels: false, canEditLabels: true });
  expect(state.canSetLabels).toBe(false);
});

it("refuses a new label whose name an existing label already has, in any case, or that spans lines", async () => {
  const state = mount(GithubNewLabelButton, { basePath, labels: repositoryLabels });
  state.name = "bug";
  expect(state.nameError).toBe("A label with this name already exists.");
  expect(state.canSubmit).toBe(false);
  await state.submit();
  expect(mocks.save).not.toHaveBeenCalled();
  state.name = "Ready\nnow";
  expect(state.nameError).toBe("Use up to 50 characters, on one line.");
  state.name = "Ready";
  state.color = "#ABCDEF";
  expect([state.nameError, state.canSubmit]).toEqual(["", true]);
});

it("adds a created label to the repository's labels and hands it to the issue dialog to select", async () => {
  const created = { name: "Ready", color: "abcdef" };
  mocks.save.mockResolvedValue({ ok: true, label: created });
  const onCreated = vi.fn();
  const state = mount(GithubNewLabelButton, { basePath, labels: repositoryLabels, onCreated });
  state.open = true;
  await nextTick();
  Object.assign(state, { name: " Ready ", color: "#ABCDEF" });
  await state.submit();
  expect(mocks.save).toHaveBeenCalledWith({ name: "Ready", color: "abcdef" }, { path: labelsPath, method: "POST" });
  expect(mocks.cancel).toHaveBeenCalledWith({ queryKey: ["vibe64.issueLabels", labelsPath] });
  const [queryKey, update] = mocks.setQueryData.mock.calls[0];
  expect(queryKey).toEqual(["vibe64.issueLabels", labelsPath]);
  expect(update({ canCreateLabels: true, labels: repositoryLabels }).labels.map((label) => label.name)).toEqual(["Bug", "docs", "Ready", "ui"]);
  expect(onCreated).toHaveBeenCalledWith(created);
  expect(state.open).toBe(false);
});
