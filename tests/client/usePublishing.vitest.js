// The Packages page's connection to the publishing routes: it reads nothing while its page is hidden, follows a
// running release every 2 s and stops the moment nothing runs or the page goes, and a refused change throws the
// route's own message and code instead of looking like it worked.
import { createRenderer, nextTick, ref } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { usePublishing } from "../../packages/vibe64-publishing/src/client/usePublishing.js";

const apps = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.useRealTimers();
});

// The composable inside a component of a renderer with no output, as the page runs it.
function mountPublishing(options) {
  let publishing;
  const app = createRenderer({ createComment: () => ({}), insert() {}, nextSibling: () => null, parentNode: () => null, remove() {} })
    .createApp({
      setup() {
        publishing = usePublishing(options);
        return () => null;
      }
    });
  app.mount({});
  apps.push(app);
  return { publishing, unmount: () => app.unmount() };
}

const IDLE = { ok: true, targets: [], releases: [{ id: "r0", status: "succeeded" }] };
const RUNNING = { ok: true, targets: [], activeRelease: { id: "r1" }, releases: [{ id: "r1", status: "running" }] };

it("follows a running release every 2 seconds and stops once nothing runs", async () => {
  let answer = RUNNING;
  const request = vi.fn(async () => answer);
  const { publishing } = mountPublishing({ active: () => true, request });
  expect(vi.getTimerCount(), "nothing runs yet, so nothing polls").toBe(0);

  await publishing.refresh();
  await nextTick();
  expect(publishing.busy.value).toBe(true);
  expect(vi.getTimerCount()).toBe(1);
  expect(request).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(4);

  answer = IDLE;
  await vi.advanceTimersByTimeAsync(2000);
  expect(request).toHaveBeenCalledTimes(5);
  expect(publishing.busy.value).toBe(false);
  expect(vi.getTimerCount(), "the poll ended with the release").toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request).toHaveBeenCalledTimes(5);
});

it("a page opened while a release runs keeps following it, with one timer however often the state changes", async () => {
  const request = vi.fn(async () => RUNNING);
  const { publishing } = mountPublishing({ active: () => true, request });
  await publishing.refresh();
  await nextTick();
  await publishing.refresh();
  await nextTick();
  expect(vi.getTimerCount()).toBe(1);
  for (const running of [
    { ...IDLE, checks: { status: "running" } },
    { ...IDLE, toolchains: { install: { status: "running" } } }
  ]) {
    publishing.state.value = running;
    await nextTick();
    expect(publishing.busy.value).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  }
});

it("stops polling when the page unmounts", async () => {
  const request = vi.fn(async () => RUNNING);
  const { publishing, unmount } = mountPublishing({ active: () => true, request });
  await publishing.refresh();
  await nextTick();
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(1);
});

it("reads nothing while its page is hidden, and reads again once it is shown", async () => {
  const shown = ref(false);
  const request = vi.fn(async () => IDLE);
  const { publishing } = mountPublishing({ active: () => shown.value, request });
  expect(await publishing.refresh()).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(publishing.loading.value).toBe(false);

  shown.value = true;
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("");
  expect(publishing.state.value).toEqual(IDLE);
});

it("says why the state could not load, and keeps the last good state", async () => {
  const answers = [IDLE, { ok: false, error: "Publishing is unavailable.", code: "vibe64_publishing_unavailable" }, { ok: false }, new Error("offline"), IDLE];
  const request = vi.fn(async () => {
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const { publishing } = mountPublishing({ active: () => true, request });
  await publishing.refresh();
  expect([publishing.loadError.value, publishing.state.value]).toEqual(["", IDLE]);
  await publishing.refresh();
  expect(publishing.loadError.value).toBe("Publishing is unavailable.");
  expect(publishing.state.value, "a refused read keeps what was shown").toEqual(IDLE);
  await publishing.refresh();
  expect(publishing.loadError.value).toBe("Publishing could not load.");
  await publishing.refresh();
  expect(publishing.loadError.value).toBe("offline");
  await publishing.refresh();
  expect(publishing.loadError.value).toBe("");
  expect(publishing.loading.value).toBe(false);
});

it("a change that is refused throws the route's message, code and details, and a change that lands refreshes the page", async () => {
  const request = vi.fn(async (suffix, options = {}) => {
    if (suffix === "/targets" && options.method === "POST") return { ok: false, error: "That target exists.", code: "vibe64_publishing_target_exists", details: { id: "sdk-npm" } };
    if (suffix === "/nothing") return { ok: false };
    if (suffix === "") return IDLE;
    return { ok: true, added: suffix };
  });
  const { publishing } = mountPublishing({ active: () => true, request });

  await expect(publishing.call("/targets", { body: { package: "sdk" } })).rejects.toMatchObject({
    message: "That target exists.", code: "vibe64_publishing_target_exists", details: { id: "sdk-npm" }
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenLastCalledWith("/targets", { method: "POST", body: { package: "sdk" } });
  await expect(publishing.call("/nothing")).rejects.toMatchObject({ message: "Publishing failed." });
  expect(request, "a refused change is not followed by a refresh").toHaveBeenCalledTimes(2);

  expect(await publishing.call("/accounts")).toEqual({ ok: true, added: "/accounts" });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith("");
  expect(publishing.state.value).toEqual(IDLE);

  expect(await publishing.call("/quiet", { method: "DELETE", refreshAfter: false })).toEqual({ ok: true, added: "/quiet" });
  expect(request).toHaveBeenCalledTimes(5);
  expect(request).toHaveBeenLastCalledWith("/quiet", { method: "DELETE", body: undefined });
});
