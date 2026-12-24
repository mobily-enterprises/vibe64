import { createRenderer, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useModelAccess } from "../../packages/vibe64-accounts/src/client/composables/useModelAccess.js";

// Which models a connection may use: the Zen model check reloads the connections every two seconds while it runs and
// stops when it ends or the page goes; locking paid models applies at once, unlocking asks first.

const ZEN_RUNNING = { id: "opencode", modelAccess: { configurable: true, check: { status: "running" } } };
const ZEN_DONE = { id: "opencode", modelAccess: { configurable: true, check: { status: "complete" } } };

let app;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

function mount({ connections = [ZEN_RUNNING], reload = vi.fn(async () => {}), updateModelAccess = vi.fn(async () => ({ ok: true })) } = {}) {
  const state = { connections: ref(connections), reload, updateModelAccess, updatingModelAccessProviderId: ref(""), emit: vi.fn() };
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ setup() { state.access = useModelAccess(state); return () => null; } });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return state;
}

it("reloads the connections every two seconds while a Zen check runs, and stops once it ends", async () => {
  const state = mount();
  expect(state.access.zenCheckRunning.value).toBe(true);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(state.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.reload).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.reload).toHaveBeenCalledTimes(2);
  state.connections.value = [ZEN_DONE];
  await nextTick();
  expect(state.access.zenCheckRunning.value).toBe(false);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(state.reload).toHaveBeenCalledTimes(2);
  // A later check starts the loop again.
  state.connections.value = [ZEN_RUNNING];
  await nextTick();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.reload).toHaveBeenCalledTimes(3);
});

it("starts no reload for a connection that is not running a Zen check", async () => {
  const state = mount({ connections: [ZEN_DONE, { id: "codex", modelAccess: { check: { status: "running" } } }] });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(state.reload).not.toHaveBeenCalled();
});

it("fires no reload once the page is gone, not even for one that was waiting on its own reload", async () => {
  const waiting = mount();
  await vi.advanceTimersByTimeAsync(1_000);
  app.unmount();
  app = null;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(waiting.reload).not.toHaveBeenCalled();

  let finish;
  const reload = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
  const inFlight = mount({ reload });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(reload).toHaveBeenCalledTimes(1);
  app.unmount();
  app = null;
  finish();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(inFlight.reload).toHaveBeenCalledTimes(1);
});

it("locks paid models at once and asks before unlocking them", async () => {
  const connection = { id: "opencode", modelAccess: { configurable: true } };
  const state = mount({ connections: [] });
  const { access } = state;

  access.requestModelAccess(connection, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.updateModelAccess).toHaveBeenCalledWith("opencode", "disable-additional");
  expect(state.emit).toHaveBeenCalledWith("changed");
  expect(access.modelAccessConfirmOpen.value).toBe(false);
  expect(access.modelAccessTarget.value).toBe(null);

  state.updateModelAccess.mockClear();
  state.emit.mockClear();
  access.requestModelAccess(connection, true);
  expect(access.modelAccessConfirmOpen.value).toBe(true);
  expect(access.modelAccessTarget.value).toEqual(connection);
  expect(state.updateModelAccess).not.toHaveBeenCalled();
  await access.confirmModelAccessUnlock();
  expect(state.updateModelAccess).toHaveBeenCalledWith("opencode", "enable-all");
  expect(state.emit).toHaveBeenCalledWith("changed");
  expect([access.modelAccessConfirmOpen.value, access.modelAccessTarget.value]).toEqual([false, null]);
});

it("changes no model access for a connection that is not configurable or while another change runs", async () => {
  const state = mount({ connections: [] });
  const { access } = state;
  access.requestModelAccess({ id: "codex", modelAccess: { configurable: false } }, true);
  access.requestModelAccess({ id: "codex" }, false);
  access.requestModelAccess(undefined, true);
  expect(access.modelAccessConfirmOpen.value).toBe(false);
  state.updatingModelAccessProviderId.value = "opencode";
  access.requestModelAccess({ id: "opencode", modelAccess: { configurable: true } }, true);
  access.requestModelAccess({ id: "opencode", modelAccess: { configurable: true } }, false);
  expect(access.modelAccessConfirmOpen.value).toBe(false);
  expect(await access.applyModelAccess(true)).toBe(null);
  expect(state.updateModelAccess).not.toHaveBeenCalled();
});

it("says a model access change happened only when the change was not refused", async () => {
  const state = mount({ connections: [], updateModelAccess: vi.fn(async () => ({ ok: false })) });
  const { access } = state;
  access.requestModelAccess({ id: "opencode", modelAccess: { configurable: true } }, true);
  await access.confirmModelAccessUnlock();
  expect(state.updateModelAccess).toHaveBeenCalledTimes(1);
  expect(state.emit).not.toHaveBeenCalled();
  expect(await access.applyZenModelAccess({ id: "opencode" }, "verify")).toEqual({ ok: false });
  expect(state.emit).not.toHaveBeenCalled();
});

it("runs a Zen model access operation only on the OpenCode connection, with an operation, and while idle", async () => {
  const state = mount({ connections: [] });
  const { access } = state;
  expect(await access.applyZenModelAccess({ id: "codex" }, "verify")).toBe(null);
  expect(await access.applyZenModelAccess({ id: "opencode" }, "")).toBe(null);
  expect(await access.applyZenModelAccess(undefined, "verify")).toBe(null);
  state.updatingModelAccessProviderId.value = "opencode";
  expect(await access.applyZenModelAccess({ id: "opencode" }, "verify")).toBe(null);
  expect(state.updateModelAccess).not.toHaveBeenCalled();
  state.updatingModelAccessProviderId.value = "";
  expect(await access.applyZenModelAccess({ id: "opencode" }, "verify")).toEqual({ ok: true });
  expect(state.updateModelAccess).toHaveBeenCalledWith("opencode", "verify");
  expect(state.emit).toHaveBeenCalledWith("changed");
});
