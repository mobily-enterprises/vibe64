// The Preview bridge's pending requests: each is answered by its id, times out, is cancelled by its signal, or is
// rejected when the frame changes, and none leaves a timer or an abort listener behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPreviewBridgeRequestRegistry } from "../../src/lib/vibe64PreviewFrame.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function frame() {
  const posted = [];
  return { posted, window: { postMessage: (message, origin) => posted.push({ message, origin }) } };
}

function start(registry, target, overrides = {}) {
  const promise = registry.request({
    frameRequestId: 7,
    message: { type: "collect" },
    targetOrigin: "https://preview.example",
    targetWindow: target.window,
    ...overrides
  });
  // The assertions below read each outcome, so none is ever left unhandled.
  const outcome = promise.then((value) => ({ value }), (error) => ({ error }));
  return { outcome, requestId: target.posted.at(-1)?.message.requestId };
}

describe("createPreviewBridgeRequestRegistry", () => {
  it("posts the message with its id to the frame's origin and resolves with the matching answer", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const first = start(registry, target);
    const second = start(registry, target);
    expect(target.posted[0]).toEqual({ message: { type: "collect", requestId: first.requestId }, origin: "https://preview.example" });
    expect(first.requestId).not.toBe(second.requestId);
    expect(registry.resolve(second.requestId, "two")).toBe(true);
    expect(await second.outcome).toEqual({ value: "two" });
    // The first is still waiting, and an answer already taken matches nothing.
    expect(registry.resolve(second.requestId, "again")).toBe(false);
    expect(registry.resolve(first.requestId, "one")).toBe(true);
    expect(await first.outcome).toEqual({ value: "one" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores an answer or a rejection for an unknown id", () => {
    const registry = createPreviewBridgeRequestRegistry();
    expect(registry.resolve("nope", 1)).toBe(false);
    expect(registry.reject("nope", new Error("x"))).toBe(false);
  });

  it("rejects by id with the given error", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const pending = start(registry, target);
    expect(registry.reject(pending.requestId, new Error("Frame said no."))).toBe(true);
    expect((await pending.outcome).error.message).toBe("Frame said no.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out with the default message after 3 seconds, and with its own message and time", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const slow = start(registry, target);
    const custom = start(registry, target, { timeoutMessage: "Too slow.", timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(499);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await custom.outcome).error.message).toBe("Too slow.");
    await vi.advanceTimersByTimeAsync(2499);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await slow.outcome).error.message).toBe("The application preview did not respond in time.");
    expect(registry.resolve(slow.requestId, "late")).toBe(false);
  });

  it("rejects every pending request when the frame changes, with the given or the default message", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const a = start(registry, target);
    const b = start(registry, target);
    registry.rejectAll();
    expect((await a.outcome).error.message).toBe("The application preview changed.");
    expect((await b.outcome).error.message).toBe("The application preview changed.");
    expect(vi.getTimerCount()).toBe(0);
    const c = start(registry, target);
    registry.rejectAll("Reloaded.");
    expect((await c.outcome).error.message).toBe("Reloaded.");
  });

  it("is cancelled by its signal as an AbortError and removes its listener and timer", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const pending = start(registry, target, { signal: controller.signal });
    controller.abort();
    const { error } = await pending.outcome;
    expect(error.name).toBe("AbortError");
    expect(error.message).toBe("Preview diagnostics collection was cancelled.");
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes the abort listener when the answer arrives first", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const pending = start(registry, target, { signal: controller.signal });
    registry.resolve(pending.requestId, "done");
    expect(await pending.outcome).toEqual({ value: "done" });
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses at once, without posting, when its signal is already aborted", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    const controller = new AbortController();
    controller.abort();
    const { outcome } = start(registry, target, { signal: controller.signal });
    expect((await outcome).error.name).toBe("AbortError");
    expect(target.posted).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with what postMessage threw", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = { posted: [], window: { postMessage() { throw new Error("Frame is gone."); } } };
    const { outcome } = start(registry, target);
    expect((await outcome).error.message).toBe("Frame is gone.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is not ready without a target origin or a target window, and posts nothing", async () => {
    const registry = createPreviewBridgeRequestRegistry();
    const target = frame();
    expect((await start(registry, target, { targetOrigin: "" }).outcome).error.message).toBe("The application preview is not ready.");
    expect((await start(registry, target, { targetWindow: null }).outcome).error.message).toBe("The application preview is not ready.");
    expect(target.posted).toEqual([]);
  });
});
