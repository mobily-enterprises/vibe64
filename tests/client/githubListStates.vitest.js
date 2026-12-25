// The Issues and Pull requests lists: an empty list says whether nothing matches the filters (and offers to clear
// them) or the repository has none yet (and offers to create one); one reads as "1 pull request" and "1 comment";
// a deleted author is named instead of leaving an empty gap.
import { h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const mocks = vi.hoisted(() => ({ route: null, navigate: null, resources: new Map(), issues: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", async () => {
  const { ref: vueRef, toValue } = await import("vue");
  return {
    useEndpointResource: (options) => {
      const resource = { reload: vi.fn(async () => null), data: vueRef(null), isFetching: vueRef(false),
        isInitialLoading: vueRef(false), loadError: vueRef("") };
      mocks.resources.set(toValue(options.queryKey)[0], resource);
      return resource;
    }
  };
});
vi.mock("@tanstack/vue-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/composables/useRouteQueryNavigation.js", () => ({ useRouteQueryNavigation: () => ({ navigate: mocks.navigate }) }));
vi.mock("@/composables/useVibe64Issues.js", () => ({ useVibe64Issues: () => mocks.issues }));
vi.mock("@jskit-ai/http-web/client/components/SelectField", () => ({ default: { inheritAttrs: false, render: () => null } }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({ LongTextPreviewBlocks: { render: () => null } }));
for (const file of ["Vibe64DestinationButton", "GithubBrowserTabs", "GithubPullRequestActions", "GithubIssueEditorDialog",
  "GithubCommentEditor", "GithubBulkLabelsDialog", "GithubLabelChip", "GithubNewLabelButton", "GithubMentionTextarea", "GithubMarkdown"]) {
  vi.doMock(`../../src/components/studio/${file}.vue`, () => ({ default: { inheritAttrs: false, render: () => null } }));
}
vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue", () => ({ default: { render: () => null } }));

const studio = new URL("../../src/components/studio/", import.meta.url).pathname;
const { default: PullRequestsPanel } = await import("../../src/components/studio/GithubPullRequestsPanel.vue");
const { default: IssuesPanel } = await import("../../src/components/studio/GithubIssuesPanel.vue");
const RenderedPullRequests = compileClientRender({ ...PullRequestsPanel }, `${studio}GithubPullRequestsPanel.vue`, "GithubPullRequestsPanel.vue");
const RenderedIssues = compileClientRender({ ...IssuesPanel }, `${studio}GithubIssuesPanel.vue`, "GithubIssuesPanel.vue");

const dashboardContext = { projectContext: { githubRepository: { fullName: "acme/shop" }, repositoryMode: "github" },
  active: true, sessionId: "s1", session: null, sessionToolbar: {}, sourceOperationsSuspended: false };
const byTest = (root, id) => allNodes(root).find((node) => node.props?.["data-test"] === id);
const words = (root) => textOf(root).replace(/\s+/gu, " ");

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  mocks.resources.clear();
});

// A Vuetify element that shows every slot it was given, as the real one does, not only its default one.
const allSlots = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h("div", attrs, Object.values(slots).map((slot) => slot())) };

function mount(component, props = {}) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  const instance = ref();
  app = createTreeRenderer().createApp({ render: () => h(component, { ref: instance, ...props }) });
  app.config.warnHandler = () => {};
  app.provide(ssrContextKey, { modules: new Set() });
  app.config.globalProperties.$route = mocks.route;
  app.component("v-list-item", allSlots);
  app.mount(root);
  return { root, state: instance.value.$.setupState };
}

describe("Pull requests", () => {
  const route = (query = {}) => { mocks.route = reactive({ params: { slug: "shop" }, query, path: "/app/project/shop/dashboard/pull-requests" }); };
  const pull = (fields = {}) => ({ number: 12, title: "Add checkout", state: "OPEN", isDraft: false, author: null, updatedAt: "2026-12-05T10:00:00Z",
    headRefName: "feature", baseRefName: "main", ...fields });
  function mountList(data, query) {
    route(query);
    mocks.navigate = vi.fn();
    const view = mount(RenderedPullRequests, { dashboardContext });
    mocks.resources.get("vibe64.pullRequests").data.value = data;
    return view;
  }

  it("counts one pull request in the singular and names a deleted author instead of leaving a gap", async () => {
    const view = mountList({ total: 1, pullRequests: [pull()] });
    await nextTick();
    expect(words(view.root)).toContain("1 pull request");
    expect(words(view.root)).not.toContain("1 pull requests");
    expect(words(view.root)).toContain("#12 · Open · Deleted user ·");
    mocks.resources.get("vibe64.pullRequests").data.value = { total: 2, pullRequests: [pull(), pull({ number: 13 })] };
    await nextTick();
    expect(words(view.root)).toContain("2 pull requests");
  });

  it("reads one changed file in the singular, and a deleted author by name, in a pull request's header", async () => {
    route({ pr: "12" });
    mocks.navigate = vi.fn();
    const view = mount(RenderedPullRequests, { dashboardContext });
    mocks.resources.get("vibe64.pullRequest").data.value = { pullRequest: pull({ changedFiles: 1, additions: 3, deletions: 1 }) };
    await nextTick();
    expect(words(view.root)).toContain("#12 · Deleted user");
    expect(words(view.root)).toContain("1 file changed");
    expect(words(view.root)).not.toContain("1 files changed");
    mocks.resources.get("vibe64.pullRequest").data.value = { pullRequest: pull({ changedFiles: 3, author: { login: "kim" } }) };
    await nextTick();
    expect(words(view.root)).toContain("3 files changed");
    expect(words(view.root)).toContain("#12 · kim");
  });

  it("offers Create from session on a repository with no pull requests yet", async () => {
    const view = mountList({ total: 0, pullRequests: [] });
    await nextTick();
    expect(words(view.root)).toContain("No open pull requests");
    expect(byTest(view.root, "pull-requests-nothing-matches")).toBeUndefined();
    byTest(view.root, "pull-requests-create").props.onClick();
    expect(view.state.createDialog).toBe(true);
  });

  it("says nothing matches a search or a closed state, and Clear filters returns to the open list without the search", async () => {
    for (const query of [{ prSearch: "checkout" }, { prState: "merged" }]) {
      app?.unmount();
      const view = mountList({ total: 0, pullRequests: [] }, query);
      await nextTick();
      expect(words(view.root)).toContain("Nothing matches");
      expect(byTest(view.root, "pull-requests-first-use")).toBeUndefined();
      byTest(view.root, "pull-requests-clear-filters").props.onClick();
      expect(mocks.navigate).toHaveBeenCalledWith({ prState: "open", prSearch: undefined, prCursor: undefined, pr: undefined });
    }
  });
});

describe("Issues", () => {
  const issue = (number, comments) => ({ number, title: `Issue ${number}`, state: "OPEN", updatedAt: "2026-12-05T10:00:00Z", comments: { totalCount: comments }, labels: { nodes: [], totalCount: 0 } });
  function mountIssues({ data, state = "open", selectedLabels = [], search = "" }) {
    mocks.route = reactive({ params: { slug: "shop" }, query: search ? { issueSearch: search } : {}, path: "/app/project/shop/dashboard/issues" });
    const resource = (value) => ({ data: ref(value), isFetching: ref(false), isInitialLoading: ref(false), isLoading: ref(false), loadError: ref(""), reload: vi.fn() });
    const filter = vi.fn();
    mocks.issues = { available: ref(true), projectSlug: ref("shop"), basePath: ref("/api/vibe64/issues"), list: resource(data), detail: resource(null),
      labelCatalog: resource({ labels: [], canCreateLabels: false, canEditLabels: false }), issue: ref(null), number: ref(""), state: ref(state),
      searchDraft: ref(search), selectedLabels: ref(selectedLabels), draft: ref(""), pending: ref(""), comments: ref([]), commentCount: ref(0),
      commentCursor: ref(""), navigate: vi.fn(), filter, filterLabel: vi.fn(), mutate: vi.fn(), issueSaved: vi.fn(), issueUpdated: vi.fn(), retryComment: vi.fn() };
    return { ...mount(RenderedIssues, { dashboardContext }), filter };
  }

  it("reads one comment in the singular for a screen reader, and the rest in the plural", () => {
    const view = mountIssues({ data: { total: 2, issues: [issue(1, 1), issue(2, 3)] } });
    const labels = allNodes(view.root).map((node) => node.props?.["aria-label"]).filter((label) => /^\d+ comments?$/u.test(label || ""));
    expect(labels).toEqual(["1 comment", "3 comments"]);
  });

  it("offers New issue, not a filter, on a repository with no issues yet", () => {
    const view = mountIssues({ data: { total: 0, issues: [] } });
    expect(words(view.root)).toContain("No open issues");
    expect(byTest(view.root, "issues-nothing-matches")).toBeUndefined();
    byTest(view.root, "issues-create").props.onClick();
    expect(view.state.editorOpen).toBe(true);
  });

  it("says nothing matches a search, a label or the closed state, and Clear filters resets all three", () => {
    for (const fields of [{ search: "label:bug foo" }, { selectedLabels: ["bug"] }, { state: "closed" }]) {
      app?.unmount();
      const view = mountIssues({ data: { total: 0, issues: [] }, ...fields });
      expect(words(view.root)).toContain("Nothing matches");
      expect(byTest(view.root, "issues-first-use")).toBeUndefined();
      byTest(view.root, "issues-clear-filters").props.onClick();
      expect(mocks.issues.searchDraft.value).toBe("");
      expect(view.filter).toHaveBeenCalledWith("open", []);
    }
  });
});
