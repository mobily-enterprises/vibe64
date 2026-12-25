// The standalone folder's Git controls (Vibe64LocalRemoteControls.vue) on the page: what each operation sends (the
// repository state it was reviewed against), when it refreshes in the background, the Git install step, and that a
// reply for a previous project never lands on the next. 23 Dec 2026: no client test covered any of it.
import { createRenderer, h, nextTick, reactive, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: null,
  feedback: { error: vi.fn(), success: vi.fn() }
}));
vi.mock("vuetify", () => ({ useDisplay: () => ({ xs: { value: false } }) }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => mocks.feedback }));
vi.mock("@/components/common/Vibe64CopyCommand.vue", () => ({ default: { render: () => null } }));
import LocalRemoteControls from "../../src/components/studio/repository/Vibe64LocalRemoteControls.vue";

const review = { branch: "trunk", head: "h".repeat(40), configId: "config-1", upstreamCommit: "u".repeat(40), pushCommit: "p".repeat(40) };
const repositoryState = (extra = {}) => ({
  ok: true, supported: true, branch: "trunk", head: review.head,
  remotes: [{ name: "company", url: "https://git.example.test/shop.git" }],
  localBranches: ["trunk", "feature/search"],
  upstream: { remote: "company", branch: "trunk", url: "https://git.example.test/shop.git" },
  push: { remote: "company", branch: "trunk", url: "https://git.example.test/shop.git" },
  incoming: 2, localAhead: 0, outgoing: 1, checkedAt: "2026-12-23T08:00:00.000Z", error: "",
  review: { ...review }, ...extra
});
const settle = async () => { for (let round = 0; round < 5; round++) await Promise.resolve(); await nextTick(); };
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

let app;
let project;
function mount(initial = {}) {
  project = reactive({ slug: "shop", repositoryMode: "local_source", ...initial });
  const component = { ...LocalRemoteControls, render: () => null };
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h(component, { project }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.subTree.component.setupState;
}
const bodies = () => mocks.request.mock.calls.map(([, options]) => options.body);

beforeEach(() => {
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/app/project/shop") }));
  mocks.request = vi.fn(async () => repositoryState());
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Local Git controls", () => {
  it("refreshes in the background on opening, once a minute and on focus, while an explicit Fetch is not background", async () => {
    vi.useFakeTimers();
    const state = mount();
    await settle();
    expect(bodies()).toEqual([{ action: "fetch", background: true }]);
    expect(mocks.request.mock.calls[0][0]).toMatch(/shop/u);
    expect(mocks.request.mock.calls[0][0]).toMatch(/vibe64\/repository\/remote$/u);
    expect(mocks.request.mock.calls[0][1].method).toBe("POST");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toEqual({ action: "fetch", background: true });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(bodies()[2]).toEqual({ action: "fetch", background: true });

    // A hidden page asks for nothing.
    document.hidden = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodies()).toHaveLength(3);
    document.hidden = false;

    await state.refresh(false);
    expect(bodies().at(-1)).toEqual({ action: "fetch", background: false });
  });

  it("does not start a background check while the person has the menu open, and an explicit Fetch still runs", async () => {
    vi.useFakeTimers();
    const state = mount();
    await settle();
    expect(bodies()).toHaveLength(1);
    state.detailsOpen = true;
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(bodies(), "no check greys the buttons out under the cursor").toHaveLength(1);
    expect(state.busy).toBe("");
    await state.refresh(false);
    expect(bodies().at(-1)).toEqual({ action: "fetch", background: false });
    state.detailsOpen = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodies().at(-1)).toEqual({ action: "fetch", background: true });
    expect(bodies()).toHaveLength(3);
  });

  it("sends Pull and Push with the repository state they were reviewed against, and merges only when both sides moved", async () => {
    const state = mount();
    await settle();
    state.review("pull");
    expect(state.pendingReview).toMatchObject({ action: "pull", merge: false, review, target: { remote: "company", branch: "trunk" } });
    await state.confirmOperation();
    expect(bodies().at(-1)).toEqual({ action: "pull", review, merge: false });
    expect(state.pendingReview).toBe(null);

    mocks.request.mockImplementation(async () => repositoryState({ localAhead: 3 }));
    await state.refresh(false);
    state.review("pull");
    expect(state.pendingReview.merge).toBe(true);
    await state.confirmOperation();
    expect(bodies().at(-1)).toEqual({ action: "pull", review, merge: true });

    state.review("push");
    expect(state.pendingReview).toMatchObject({ action: "push", merge: false, count: 1 });
    await state.confirmOperation();
    expect(bodies().at(-1)).toEqual({ action: "push", review, merge: false });

    // The review is a copy: a refresh that lands while the dialog is open never changes what it sends.
    mocks.request.mockImplementation(async () => repositoryState({ localAhead: 0, incoming: 0 }));
    state.review("push");
    state.state.review.head = "changed";
    await state.confirmOperation();
    expect(bodies().at(-1).review).toEqual(review);
  });

  it("saves Remote settings and switches or creates a branch, each with the reviewed state", async () => {
    const state = mount();
    await settle();
    state.openSettings();
    expect({ ...state.settings }).toEqual({ remote: "company", branch: "trunk", pushRemote: "company", pushBranch: "trunk" });
    state.settings.pushBranch = "feature/demo";
    await state.saveSettings();
    const sent = bodies();
    expect(sent.at(-2)).toEqual({ action: "configure", review,
      settings: { remote: "company", branch: "trunk", pushRemote: "company", pushBranch: "feature/demo" } });
    // Saved settings are checked at once.
    expect(sent.at(-1)).toEqual({ action: "fetch", background: false });

    state.openBranch("switch");
    state.branchName = "feature/search";
    await state.execute({ action: state.branchAction, branch: state.branchName, review: state.branchReview });
    expect(bodies().at(-1)).toEqual({ action: "switch", branch: "feature/search", review });
    expect(state.branchAction).toBe("");

    state.openBranch("create");
    await state.execute({ action: state.branchAction, branch: "feature/new", review: state.branchReview });
    expect(bodies().at(-1)).toEqual({ action: "create", branch: "feature/new", review });
  });

  it("drops a reply for the previous project once the page moves to another", async () => {
    const first = deferred();
    mocks.request.mockImplementationOnce(() => first.promise);
    const state = mount();
    await settle();
    const firstUrl = mocks.request.mock.calls[0][0];
    project.slug = "garden";
    await settle();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][0]).not.toBe(firstUrl);
    expect(state.state).toMatchObject({ branch: "trunk" });
    state.state = null;
    first.resolve(repositoryState({ branch: "previous-project" }));
    await settle();
    expect(state.state).toBe(null);
    expect(state.busy).toBe("");
  });

  it("turns into the install step when Git is missing, and says when it is still not found", async () => {
    const missing = { ok: false, code: "vibe64_git_missing", error: "Git isn't installed on this computer.",
      details: { installCommand: "sudo apt install git" } };
    mocks.request = vi.fn(async () => missing);
    const state = mount();
    await settle();
    expect(state.gitUnavailable).toMatchObject({ chip: "Git needed" });
    expect(state.installCommand).toBe("sudo apt install git");
    expect(state.chipLabel).toBe("Git needed");
    // A background check never raises a message of its own.
    expect(mocks.feedback.error).not.toHaveBeenCalled();
    await state.checkAgain();
    expect(state.stillMissing).toBe(true);
    expect(mocks.feedback.error).not.toHaveBeenCalled();
    mocks.request.mockImplementation(async () => repositoryState());
    await state.checkAgain();
    expect(state.stillMissing).toBe(false);
    expect(state.gitUnavailable).toBe(null);
  });

  it("starts version control only on the person's click, and says it is on", async () => {
    mocks.request = vi.fn(async () => ({ ok: true, supported: true, repository: false }));
    const state = mount();
    await settle();
    expect(state.notRepository).toBe(true);
    expect(state.chipLabel).toBe("No Git yet");
    expect(bodies()).toEqual([{ action: "fetch", background: true }]);
    mocks.request.mockImplementation(async () => repositoryState({ upstream: null, push: null, incoming: null, outgoing: null }));
    await state.startVersionControl();
    expect(bodies().at(-1)).toEqual({ action: "init" });
    expect(mocks.feedback.success).toHaveBeenCalledWith("Version control is on for this folder.");
  });
});
