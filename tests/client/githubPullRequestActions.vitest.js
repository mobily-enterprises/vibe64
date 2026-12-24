// A pull request's actions (Ready for review, Update branch, Merge) and how
// the pull request panel follows one that finished.
import { createRenderer, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  invalidate: vi.fn(async () => null),
  resources: new Map(),
  feedback: { error: vi.fn(), success: vi.fn() },
  route: null
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", async () => {
  const { ref: vueRef, toValue } = await import("vue");
  return {
    useEndpointResource: (options) => {
      const name = toValue(options.queryKey)[0];
      const resource = { save: mocks.save, reload: vi.fn(async () => null), data: vueRef(null),
        isFetching: vueRef(false), isInitialLoading: vueRef(false), loadError: vueRef("") };
      mocks.resources.set(name, resource);
      return resource;
    }
  };
});
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => mocks.feedback }));
vi.mock("@tanstack/vue-query", () => ({ useQueryClient: () => ({ invalidateQueries: mocks.invalidate }) }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/composables/useRouteQueryNavigation.js", () => ({ useRouteQueryNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("../../src/components/studio/Vibe64DestinationButton.vue", () => ({ default: { render: () => null } }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({ LongTextPreviewBlocks: { render: () => null } }));

const { default: GithubPullRequestActions } = await import("../../src/components/studio/GithubPullRequestActions.vue");
const { default: GithubPullRequestsPanel } = await import("../../src/components/studio/GithubPullRequestsPanel.vue");

const apiPath = "/api/projects/shop/vibe64/pull-requests/7";
const review = { number: 7, repository: "acme/shop", baseBranch: "main", headRepository: "acme/shop", headBranch: "feature", headCommit: "a1" };
const pullRequest = (fields = {}) => ({
  number: 7, state: "OPEN", isDraft: false, baseRefName: "main", headRefOid: "a1", url: "https://github.com/acme/shop/pull/7",
  mergeMethods: ["squash", "merge"], actions: { merge: "", "update-branch": "", ready: "" }, review: { ...review }, ...fields
});

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  mocks.resources.clear();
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

function mountActions(fields = {}) {
  const props = reactive({ pullRequest: pullRequest(), apiPath, disabled: false, onChanged: vi.fn(), ...fields });
  return { props, state: mount(GithubPullRequestActions, props) };
}

it("merges the pull request as it was reviewed, with the chosen merge method", async () => {
  mocks.save.mockResolvedValue({ ok: true, message: "Merged." });
  const { props, state } = mountActions();
  state.open("merge");
  expect(state.confirmation).toMatchObject({ operation: "merge", title: "Merge into main?", from: "acme/shop:feature", to: "acme/shop:main" });
  expect(state.mergeMethod).toBe("squash");
  state.mergeMethod = "merge";
  // A newer read of the pull request does not change what the person confirmed.
  props.pullRequest = pullRequest({ headRefOid: "b2", review: { ...review, headCommit: "b2" } });
  await nextTick();
  await state.submit();
  expect(mocks.save).toHaveBeenCalledWith({ review, mergeMethod: "merge" }, { method: "POST", path: `${apiPath}/merge` });
  expect(state.confirmation).toBe(null);
  expect(mocks.feedback.success).toHaveBeenCalledWith("PR #7: Merged.");
  expect(props.onChanged).toHaveBeenCalledWith({ apiPath, operation: "merge" });
});

it("sends no merge method for the other actions", async () => {
  mocks.save.mockResolvedValue({ ok: true, message: "Ready for review." });
  const { state } = mountActions({ pullRequest: pullRequest({ isDraft: true }) });
  state.open("ready");
  await state.submit();
  expect(mocks.save).toHaveBeenCalledWith({ review }, { method: "POST", path: `${apiPath}/ready` });
});

it("opens no confirmation for an action GitHub refuses", () => {
  const { state } = mountActions({ pullRequest: pullRequest({ actions: { merge: "Checks must pass first." } }) });
  state.open("merge");
  expect(state.confirmation).toBe(null);
});

it("keeps the confirmation after a result it could not confirm, and refuses a repeat until it is reopened", async () => {
  mocks.save.mockRejectedValue(new Error("Network lost"));
  const { props, state } = mountActions();
  state.open("merge");
  await state.submit();
  expect(state.failed).toBe(true);
  expect(state.confirmation).toMatchObject({ operation: "merge" });
  expect(mocks.feedback.error).toHaveBeenCalledWith(expect.any(Error),
    "The result could not be confirmed. Refresh this pull request before trying again.");
  expect(props.onChanged).not.toHaveBeenCalled();
  state.open("merge");
  expect(state.failed).toBe(false);
});

it("leaves another pull request's view alone when a result arrives after the person moved on", async () => {
  let finish;
  mocks.save.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const { props, state } = mountActions();
  state.open("update-branch");
  const submitted = state.submit();
  props.apiPath = "/api/projects/shop/vibe64/pull-requests/8";
  props.pullRequest = pullRequest({ number: 8 });
  await nextTick();
  finish({ ok: true, pending: true, message: "GitHub is updating the branch." });
  await submitted;
  expect([state.notice, state.updatingHead, state.confirmation]).toEqual(["", "", null]);
  expect(props.onChanged).toHaveBeenCalledWith({ apiPath, operation: "update-branch" });
});

it("says when the branch update GitHub started has brought new commits", async () => {
  mocks.save.mockResolvedValue({ ok: true, pending: true, message: "GitHub is updating the branch." });
  const { props, state } = mountActions();
  state.open("update-branch");
  expect(state.confirmation).toMatchObject({ from: "acme/shop:main", to: "acme/shop:feature", title: "Update branch from main?" });
  await state.submit();
  expect(state.notice).toBe("GitHub is updating the branch.");
  props.pullRequest = pullRequest({ headRefOid: "b2" });
  await nextTick();
  expect(state.notice).toBe("New commits are available. Update your session to load them.");
});

it("rereads the pull request list, and the open pull request with the session's work when the action was its own", async () => {
  mocks.route = reactive({ params: { slug: "shop" }, query: { pr: "7" }, path: "/app/project/shop/dashboard/pull-requests" });
  const refreshSessionWork = vi.fn();
  const state = mount(GithubPullRequestsPanel, { dashboardContext: {
    projectContext: { githubRepository: { fullName: "acme/shop" }, repositoryMode: "github" },
    active: true, sessionId: "", session: null, sessionToolbar: {}, refreshSessionWork
  } });
  const detail = mocks.resources.get("vibe64.pullRequest");
  await state.actionFinished({ apiPath: `${state.basePath}/7` });
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["vibe64.pullRequests", state.basePath] });
  expect(detail.reload).toHaveBeenCalledTimes(1);
  expect(refreshSessionWork).toHaveBeenCalledTimes(1);
  await state.actionFinished({ apiPath: `${state.basePath}/8` });
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  expect(detail.reload).toHaveBeenCalledTimes(1);
});
