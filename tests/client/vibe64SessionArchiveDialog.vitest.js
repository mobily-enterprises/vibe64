// The Archive session dialog (Vibe64SessionArchiveDialog.vue) warns when an AI task is still running in the session it
// is open for. 23 Dec 2026: an answer from an earlier opening, arriving late, set the warning for the current one, and
// a check that failed hid the warning without saying it could not be made.
import { createRenderer, h, nextTick, reactive, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: null }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
import ArchiveDialog from "../../src/components/studio/vibe64-session/Vibe64SessionArchiveDialog.vue";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, reject, resolve };
}
const settle = async () => { for (let round = 0; round < 5; round++) await Promise.resolve(); await nextTick(); };

let app;
function mount() {
  const archive = reactive({ open: false, sessionId: "s-1", sessionTitle: "Rooms", command: { isRunning: false }, cancel: vi.fn(), confirm: vi.fn() });
  const component = { ...ArchiveDialog, render: () => null };
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h(component, { archive, shortSessionId: (id) => id, sessionsApiPath: "/api/app/shop/vibe64/sessions" }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { archive, state: app._instance.subTree.component.setupState };
}
afterEach(() => {
  app?.unmount();
  app = null;
});

describe("Archive session dialog", () => {
  it("warns about the running AI task of the session it is open for", async () => {
    mocks.request = vi.fn(async () => ({ ok: true, tasks: [{ id: "t-1", active: true }] }));
    const { archive, state } = mount();
    archive.open = true;
    await settle();
    expect(mocks.request).toHaveBeenCalledWith("/api/app/shop/vibe64/sessions/s-1/ai-tasks", { method: "GET" });
    expect(state.aiTaskRunning).toBe(true);
  });

  it("never takes a late answer from an earlier opening, for this session or another", async () => {
    const answers = [deferred(), deferred(), deferred()];
    mocks.request = vi.fn(() => answers[mocks.request.mock.calls.length - 1].promise);
    const { archive, state } = mount();
    archive.open = true;
    await settle();
    archive.open = false;
    await settle();
    // Opened again for another session before the first answer came back.
    archive.sessionId = "s-2";
    archive.open = true;
    await settle();
    answers[1].resolve({ ok: true, tasks: [] });
    await settle();
    answers[0].resolve({ ok: true, tasks: [{ id: "t-1", active: true }] });
    await settle();
    expect(state.aiTaskRunning).toBe(false);

    // The opening after takes only its own answer.
    archive.open = false;
    await settle();
    expect(state.aiTaskRunning).toBe(false);
    archive.open = true;
    await settle();
    expect(state.aiTaskRunning).toBe(false);
    answers[2].resolve({ ok: true, tasks: [{ id: "t-2", active: true }] });
    await settle();
    expect(state.aiTaskRunning).toBe(true);
  });

  it("says when it could not check for a running AI task", async () => {
    mocks.request = vi.fn(async () => { throw Object.assign(new Error("offline"), { status: 0 }); });
    const { archive, state } = mount();
    archive.open = true;
    await settle();
    expect(state.aiTaskRunning).toBe(false);
    expect(state.aiTaskCheckFailed).toBe(true);
    archive.open = false;
    await settle();
    expect(state.aiTaskCheckFailed).toBe(false);
  });
});
