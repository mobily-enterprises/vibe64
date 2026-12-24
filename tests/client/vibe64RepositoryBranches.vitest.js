// The Branches tab (Vibe64RepositoryBranches.vue): the project's branches compared with the open session's branch,
// searched and paged on the server, each opening to its commits and files, and one the session lacks brought in
// through the session's Update. 20 Dec 2026: a session on another branch had no way to see the project's branches.
import { createRenderer, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ overview: null, overviewOptions: null, compare: null, compareOptions: null, request: null }));
vi.mock("@jskit-ai/http-web/client/composables/usePagedCollection", () => ({
  usePagedCollection: (options) => (mocks.overviewOptions = options, mocks.overview)
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options) => (mocks.compareOptions = options, mocks.compare)
}));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
import RepositoryBranches from "../../src/components/studio/repository/Vibe64RepositoryBranches.vue";

const project = { slug: "app", repository: { mode: "github", defaultBranch: "main" } };
const rooms = { name: "feature/rooms", commit: "c".repeat(40), ahead: 2, behind: 1, author: "Tony", subject: "Rooms" };
const level = { name: "feature/level", commit: "d".repeat(40), ahead: 0, behind: 3 };
let app;
function mount(dashboardContext) {
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const page = { ...RepositoryBranches, render: () => null };
  app = renderer.createApp({ render: () => h(page, { dashboardContext: { projectContext: project, ...dashboardContext } }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.subTree.component.setupState;
}
const sessionContext = (extra = {}) => ({
  sessionId: "session-1",
  workState: { destination: { branch: "tony" } },
  requestUpdateWork: vi.fn(async () => ({ ok: true, status: "ready", broughtIn: { branch: "feature/rooms", commit: "c".repeat(40), mergeCommit: "m".repeat(40) } })),
  ...extra
});
beforeEach(() => {
  mocks.request = vi.fn(async () => ({ ok: true }));
  mocks.overview = {
    items: ref([rooms, level]), pages: ref([{ base: "tony", total: 41, nextOffset: 20 }]),
    isInitialLoading: ref(false), isLoadingMore: ref(false), hasMore: ref(true), loadError: ref(""),
    reload: vi.fn(), loadMore: vi.fn()
  };
  mocks.compare = { data: ref(null), isInitialLoading: ref(false), loadError: ref("") };
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

describe("Branches tab", () => {
  it("reads each page compared with the session's branch, and searches on the server once typing pauses", async () => {
    vi.useFakeTimers();
    const state = mount(sessionContext());
    const path = mocks.overviewOptions.queryKey.value[1];
    expect(path).toMatch(/\/repository\/branches\/overview$/u);
    await mocks.overviewOptions.queryFn({ pageParam: 20, signal: undefined });
    expect(mocks.request).toHaveBeenLastCalledWith(`${path}?limit=20&offset=20&base=tony`, { signal: undefined });
    expect(mocks.overviewOptions.getNextPageParam({ nextOffset: 40 })).toBe(40);
    expect(mocks.overviewOptions.getNextPageParam({ nextOffset: null })).toBe(null);
    expect(state.listHint).toBe("Showing 2 of 41 branches.");
    expect(state.description).toMatch(/compared with tony, this session’s branch/u);

    state.search = "rooms";
    await nextTick();
    vi.advanceTimersByTime(300);
    expect(mocks.overviewOptions.queryKey.value).toEqual(["vibe64.branches.overview", path, "tony", "rooms"]);
    await mocks.overviewOptions.queryFn({ pageParam: 0 });
    expect(mocks.request).toHaveBeenLastCalledWith(`${path}?limit=20&offset=0&base=tony&search=rooms`, { signal: undefined });
  });

  it("compares with the session's branch from its record while its work has not loaded", async () => {
    const state = mount(sessionContext({
      workState: { checkedAt: "", loading: true, unsaved: null },
      session: { sessionId: "session-1", metadata: { repository_branch: "tony", base_branch: "tony" } }
    }));
    await mocks.overviewOptions.queryFn({ pageParam: 0 });
    expect(mocks.request).toHaveBeenLastCalledWith(`${mocks.overviewOptions.queryKey.value[1]}?limit=20&offset=0&base=tony`, { signal: undefined });
    app.unmount();
    // A session on the project's branch records it as the branch it started from.
    mount(sessionContext({ workState: null, session: { sessionId: "session-1", metadata: { base_branch: "main" } } }));
    expect(mocks.overviewOptions.queryKey.value[2]).toBe("main");
    expect(state.sessionBranch).toBe("tony");
  });

  it("waits for the open session's record before reading, so it never compares with the wrong branch first", () => {
    mount(sessionContext({ workState: null, session: null }));
    expect(mocks.overviewOptions.enabled.value).toBe(false);
    app.unmount();
    mount(sessionContext({ workState: null, session: { sessionId: "session-1", metadata: {} } }));
    expect(mocks.overviewOptions.enabled.value).toBe(true);
    app.unmount();
    mount({});
    expect(mocks.overviewOptions.enabled.value).toBe(true);
  });

  it("compares with the project's branch while no session is open, and offers no Bring in", async () => {
    mocks.overview.pages.value = [{ base: "main", total: 2, nextOffset: null }];
    const state = mount({});
    await mocks.overviewOptions.queryFn({ pageParam: 0 });
    expect(mocks.request).toHaveBeenLastCalledWith(`${mocks.overviewOptions.queryKey.value[1]}?limit=20&offset=0`, { signal: undefined });
    expect(state.description).toBe("Every branch of the repository compared with main. Open one to see its commits and files.");
    state.openBranch(rooms);
    expect(state.bringInShown).toBe(false);
  });

  it("opens a branch to its comparison, and offers Bring in only for one with commits the session lacks", async () => {
    const state = mount(sessionContext());
    state.openBranch(level);
    await nextTick();
    expect(mocks.compareOptions.enabled.value).toBe(true);
    expect(mocks.compareOptions.readQuery.value).toEqual({ branch: "feature/level", base: "tony" });
    expect(state.aheadBehindWords(level)).toBe("3 commits behind tony");
    expect(state.bringInShown).toBe(false);
    state.openBranch(rooms);
    await nextTick();
    expect(mocks.compareOptions.readQuery.value).toEqual({ branch: "feature/rooms", base: "tony" });
    expect(state.aheadBehindWords(rooms)).toBe("2 commits ahead of tony, 1 commit behind tony");
    expect(state.bringInShown).toBe(true);
  });

  it("Bring in runs the session's Update for the branch, says what Save does next and reloads the list", async () => {
    const context = sessionContext();
    const state = mount(context);
    state.openBranch(rooms);
    await state.bringIn();
    expect(context.requestUpdateWork).toHaveBeenCalledWith({ fromBranch: "feature/rooms" });
    expect(state.broughtIn).toBe("Brought feature/rooms into this session. Save takes the merge to tony.");
    expect(state.detailOpen).toBe(false);
    expect(mocks.overview.reload).toHaveBeenCalled();
  });

  // 23 Dec 2026: the page said "Brought …" whatever the Update answered: when the session already had the branch (no
  // merge made), and when the Update did not finish here (no session selected, or the person left it meanwhile).
  it("says nothing was brought in when the session already has the branch: the Update made no merge commit", async () => {
    const context = sessionContext({
      requestUpdateWork: vi.fn(async () => ({ ok: true, status: "ready", broughtIn: { branch: "feature/rooms", commit: "c".repeat(40) } }))
    });
    const state = mount(context);
    state.openBranch(rooms);
    await state.bringIn();
    expect(state.broughtIn).toBe("This session already has feature/rooms: nothing was brought in.");
    expect(state.bringInRefusal).toBe("");
  });

  it("brings nothing in, and says so beside the branch, when the session's Update did not finish here", async () => {
    const context = sessionContext({ requestUpdateWork: vi.fn(async () => false) });
    const state = mount(context);
    state.openBranch(rooms);
    await state.bringIn();
    expect(state.broughtIn).toBe("");
    expect(state.bringInRefusal).toBe("feature/rooms was not brought in: the session's Update did not finish here.");
    expect(state.detailOpen).toBe(true);
    expect(mocks.overview.reload).not.toHaveBeenCalled();
  });

  it("shows a refused Bring in in its own words and stays open; it waits while the session's source is in use", async () => {
    const words = "Save this session's work first, then bring in feature/rooms.";
    const context = sessionContext({ requestUpdateWork: vi.fn(async () => { throw new Error(words); }) });
    const state = mount(context);
    state.openBranch(rooms);
    await state.bringIn();
    expect(state.bringInRefusal).toBe(words);
    expect(state.detailOpen).toBe(true);
    expect(state.broughtIn).toBe("");

    app.unmount();
    const busy = sessionContext({ sourceOperationsSuspended: true });
    const waiting = mount(busy);
    waiting.openBranch(rooms);
    expect(waiting.bringInReady).toBe(false);
    await waiting.bringIn();
    expect(busy.requestUpdateWork).not.toHaveBeenCalled();
  });
});
