import { createRenderer, effectScope, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ branches: null, branchOptions: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options) => (mocks.branchOptions = options, mocks.branches)
}));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent() {} }));
// The repository workspace's own reads: its changes and its update check, with nothing to update.
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({
    request: async (path) => String(path).includes("/updates/check")
      ? { ok: true, branch: "feature/booking", updateAvailable: false }
      : { ok: true, branch: "feature/booking", files: [], totalCount: 0, unsaved: false }
  })
}));
import BringInBranchDialog from "../../src/components/studio/repository/Vibe64BringInBranchDialog.vue";
import { useVibe64RepositoryWorkspace } from "../../src/composables/useVibe64RepositoryWorkspace.js";

const project = { slug: "app", repository: { mode: "github", defaultBranch: "main" } };
let app;
function mount({ sessionBranch = "feature/booking", bringIn = vi.fn(async () => ({ ok: true })) } = {}) {
  const update = vi.fn();
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const dialog = { ...BringInBranchDialog, render: () => null };
  app = renderer.createApp({ render: () => h(dialog, {
    modelValue: true, projectContext: project, sessionBranch, bringIn, "onUpdate:modelValue": update
  }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { state: app._instance.subTree.component.setupState, bringIn, update };
}
beforeEach(() => {
  mocks.branches = {
    data: ref({ defaultBranch: "main", total: 3, branches: [
      { name: "main", commit: "a".repeat(40) },
      { name: "feature/booking", commit: "b".repeat(40) },
      { name: "feature/rooms", commit: "c".repeat(40) }
    ] }),
    isLoading: ref(false), isInitialLoading: ref(false), isFetching: ref(false), loadError: ref(""), reload: vi.fn()
  };
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

describe("Bring in a branch dialog", () => {
  it("searches the project's branches on the server, leaves out the session's own and preselects main", async () => {
    vi.useFakeTimers();
    const f = mount();
    expect(mocks.branchOptions.readQuery.value).toEqual({ limit: 10 });
    expect(f.state.branchItems.map((item) => item.name)).toEqual(["main", "feature/rooms"]);
    expect(f.state.branchName).toBe("main");
    f.state.branchSearch = "rooms";
    await nextTick();
    vi.advanceTimersByTime(300);
    expect(mocks.branchOptions.readQuery.value).toEqual({ limit: 10, search: "rooms" });
    expect(mocks.branchOptions.queryKey.value).toEqual(["vibe64.branches", mocks.branchOptions.path.value, "rooms"]);
  });

  it("counts only the branches it can offer: no hint while all are listed, the rest past a page", () => {
    // The 3 branches the server counts include the session's own, which the dialog leaves out.
    expect(mount().state.branchListHint).toBe("");
    app.unmount();
    mocks.branches.data.value = { ...mocks.branches.data.value, total: 25 };
    expect(mount().state.branchListHint).toBe("Showing 2 of 24 branches. Type to search.");
  });

  it("chooses nothing for a session on main, which it leaves out", () => {
    const f = mount({ sessionBranch: "main" });
    expect(f.state.branchName).toBe("");
    expect(f.state.branchItems.map((item) => item.name)).toEqual(["feature/booking", "feature/rooms"]);
  });

  it("Bring in asks for the chosen branch and closes once it is brought in", async () => {
    const f = mount();
    f.state.branchName = "feature/rooms";
    await f.state.submit();
    expect(f.bringIn).toHaveBeenCalledWith("feature/rooms");
    expect(f.update).toHaveBeenCalledWith(false);
  });

  it("shows a refusal in its own words and stays open", async () => {
    const error = "Save this session's work before bringing in a branch.";
    const f = mount({ bringIn: vi.fn(async () => ({ ok: false, code: "vibe64_session_bring_in_save_first", error })) });
    await f.state.submit();
    expect(f.state.refusal).toBe(error);
    expect(f.state.pending).toBe(false);
    expect(f.update).not.toHaveBeenCalled();
  });
});

describe("the repository workspace's bring-in", () => {
  async function workspaceWith(requestUpdateWork) {
    const scope = effectScope();
    const workspace = scope.run(() => useVibe64RepositoryWorkspace(ref({
      requestUpdateWork,
      sessionId: "session-1",
      sessionsApiPath: "/api/app/sample/vibe64/sessions",
      workState: { unsaved: false }
    }), { view: ref("changes") }));
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    return { scope, workspace };
  }

  it("runs the session's Update with the branch to bring in", async () => {
    const requestUpdateWork = vi.fn(async () => ({ ok: true, updateAvailable: false }));
    const { scope, workspace } = await workspaceWith(requestUpdateWork);
    try {
      await expect(workspace.bringInBranch("feature/rooms")).resolves.toMatchObject({ ok: true });
      expect(requestUpdateWork).toHaveBeenCalledWith({ fromBranch: "feature/rooms" });
      expect(workspace.updates.error).toBe("");
    } finally { scope.stop(); }
  });

  it("answers a refusal to the dialog, and shows a conflict as the Update's", async () => {
    const refused = Object.assign(new Error("Save this session's work before bringing in a branch."),
      { code: "vibe64_session_bring_in_save_first" });
    const { scope, workspace } = await workspaceWith(vi.fn(async () => { throw refused; }));
    try {
      await expect(workspace.bringInBranch("feature/rooms")).resolves.toEqual({
        code: "vibe64_session_bring_in_save_first", error: refused.message, ok: false
      });
      expect(workspace.updates.error).toBe("");
      expect(workspace.updates.applying).toBe(false);
    } finally { scope.stop(); }
    const conflict = Object.assign(new Error("feature/rooms has conflicts to review."), { code: "vibe64_session_update_conflict" });
    const second = await workspaceWith(vi.fn(async () => { throw conflict; }));
    try {
      await expect(second.workspace.bringInBranch("feature/rooms")).resolves.toBe(false);
      expect(second.workspace.updates.error).toBe(conflict.message);
      expect(second.workspace.updates.errorCode).toBe("vibe64_session_update_conflict");
    } finally { second.scope.stop(); }
  });
});
