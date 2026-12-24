import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createErdLayoutWorker } from "../../packages/vibe64-database-tools/src/client/erdLayoutWorker.js";

const REQUEST_TIMEOUT_MS = 15000;

// A Worker the test answers by hand: what the page posts is kept, and replies and errors are dispatched on demand.
class FakeWorker {
  static instances = [];

  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.posted = [];
    this.listeners = { message: [], error: [] };
    this.terminated = false;
    FakeWorker.instances.push(this);
  }

  addEventListener(type, listener) {
    this.listeners[type].push(listener);
  }

  postMessage(message) {
    this.posted.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  reply(data) {
    for (const listener of this.listeners.message) listener({ data });
  }

  fail(event) {
    for (const listener of this.listeners.error) listener(event);
  }
}

// A settled request's outcome, read without leaving a rejection unhandled while the test is still driving the worker.
function watch(promise) {
  const outcome = { settled: false, value: undefined, error: undefined };
  promise.then((value) => Object.assign(outcome, { settled: true, value }), (error) => Object.assign(outcome, { settled: true, error }));
  return outcome;
}

// Lets the promise handlers of settled requests run, without moving the fake clock.
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  FakeWorker.instances = [];
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createErdLayoutWorker", () => {
  it("starts one module worker and posts each request with its own id", () => {
    const layout = createErdLayoutWorker();
    watch(layout.request({ kind: "groups" }));
    watch(layout.request({ kind: "rings" }));
    expect(FakeWorker.instances).toHaveLength(1);
    const [worker] = FakeWorker.instances;
    expect(worker.options).toEqual({ type: "module" });
    expect(worker.posted).toEqual([{ kind: "groups", id: 1 }, { kind: "rings", id: 2 }]);
    layout.terminate();
  });

  it("settles each request with the answer carrying its id, in any order", async () => {
    const layout = createErdLayoutWorker();
    const [worker] = FakeWorker.instances;
    const first = layout.request({ kind: "a" });
    const second = layout.request({ kind: "b" });
    worker.reply({ id: 2, ok: true, positions: "second" });
    worker.reply({ id: 1, positions: "first" });
    await expect(second).resolves.toEqual({ id: 2, ok: true, positions: "second" });
    await expect(first).resolves.toEqual({ id: 1, positions: "first" });
    expect(vi.getTimerCount()).toBe(0);
    layout.terminate();
  });

  it("ignores an answer nobody waits for, and one that came after its request timed out", async () => {
    const layout = createErdLayoutWorker();
    const [worker] = FakeWorker.instances;
    const late = watch(layout.request({ kind: "a" }));
    worker.reply({ id: 99, ok: true });
    expect(late.settled).toBe(false);
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    await flush();
    expect(late.settled).toBe(true);
    worker.reply({ id: 1, ok: true, positions: "too late" });
    expect(late.error.message).toBe("The layout worker timed out.");
    expect(late.value).toBeUndefined();
    layout.terminate();
  });

  it("rejects a request the worker answered with ok false, with the worker's error", async () => {
    const layout = createErdLayoutWorker();
    const [worker] = FakeWorker.instances;
    const request = layout.request({ kind: "a" });
    const rejected = expect(request).rejects.toThrow("elk could not place a table");
    worker.reply({ id: 1, ok: false, error: "elk could not place a table" });
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    layout.terminate();
  });

  it("rejects a request nobody answered after 15 seconds, and not before", async () => {
    const layout = createErdLayoutWorker();
    const request = watch(layout.request({ kind: "a" }));
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS - 1);
    await flush();
    expect(request.settled).toBe(false);
    vi.advanceTimersByTime(1);
    await flush();
    expect(request.settled).toBe(true);
    expect(request.error.message).toBe("The layout worker timed out.");
    expect(vi.getTimerCount()).toBe(0);
    layout.terminate();
  });

  it("rejects every pending request when the worker fails, and leaves no timer running", async () => {
    const layout = createErdLayoutWorker();
    const [worker] = FakeWorker.instances;
    const first = watch(layout.request({ kind: "a" }));
    const second = watch(layout.request({ kind: "b" }));
    worker.fail({ message: "Script error in the layout worker" });
    await flush();
    expect([first.settled, second.settled]).toEqual([true, true]);
    expect(first.error.message).toBe("Script error in the layout worker");
    expect(second.error.message).toBe("Script error in the layout worker");
    expect(vi.getTimerCount()).toBe(0);

    const afterwards = watch(layout.request({ kind: "c" }));
    worker.fail({});
    await flush();
    expect(afterwards.settled).toBe(true);
    expect(afterwards.error.message).toBe("The layout worker failed.");
    layout.terminate();
  });

  it("rejects every pending request when closed, clears their timers and ends the worker", async () => {
    const layout = createErdLayoutWorker();
    const [worker] = FakeWorker.instances;
    const first = watch(layout.request({ kind: "a" }));
    const second = watch(layout.request({ kind: "b" }));
    layout.terminate();
    await flush();
    expect([first.settled, second.settled]).toEqual([true, true]);
    expect(first.error.message).toBe("ERD closed.");
    expect(second.error.message).toBe("ERD closed.");
    expect(worker.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    worker.reply({ id: 1, ok: true });
  });
});
