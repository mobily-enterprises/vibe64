import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";

const harness = vi.hoisted(() => ({ socket: null }));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeSocket: () => harness.socket
}));

const { useVibe64ProjectWatch } = await import("../../src/composables/useVibe64ProjectWatch.js");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeSocket() {
  const listeners = new Map();
  return {
    connected: true,
    emitted: [],
    listeners,
    emit(name, input) { this.emitted.push([name.split(".").at(-1), input]); },
    on(name, listener) { listeners.set(name, listener); },
    off(name) { listeners.delete(name); }
  };
}

// A page receives a session's changes in full only while it shows the
// session, and its project's summaries while it has the project open.
describe("useVibe64ProjectWatch", () => {
  it("watches the session a page shows, renews after reconnecting and releases when it goes", async () => {
    const socket = harness.socket = fakeSocket();
    const projectSlug = ref("alpha");
    const sessionId = ref("");
    const scope = effectScope();
    scope.run(() => useVibe64ProjectWatch({ projectSlug, sessionId }));
    expect(socket.emitted).toEqual([], "no session is shown yet");
    sessionId.value = "s1";
    await nextTick();
    socket.listeners.get("connect")();
    sessionId.value = "s2";
    await nextTick();
    const { watchId, originId } = socket.emitted[0][1];
    // The tab's own id, the same in every watch, names it in the session's timeline.
    expect(originId).toMatch(/^tab:/u);
    expect(socket.emitted).toEqual([
      ["watch", { watchId, projectSlug: "alpha", sessionId: "s1", originId }],
      ["watch", { watchId, projectSlug: "alpha", sessionId: "s1", originId }],
      ["watch", { watchId, projectSlug: "alpha", sessionId: "s2", originId }]
    ]);
    scope.stop();
    expect(socket.emitted.at(-1)).toEqual(["release", { watchId }]);
    expect(socket.listeners.has("connect")).toBe(false);
  });

  it("watches a project without naming a session", async () => {
    const socket = harness.socket = fakeSocket();
    const projectSlug = ref("alpha");
    const scope = effectScope();
    scope.run(() => useVibe64ProjectWatch({ projectSlug }));
    projectSlug.value = "";
    await nextTick();
    expect(socket.emitted.map(([name, input]) => [name, input.projectSlug || ""])).toEqual([["watch", "alpha"], ["release", ""]]);
    scope.stop();
  });

  // Browsers offer crypto.randomUUID only on https or localhost pages: an editor opened over plain HTTP on another
  // machine has only crypto.getRandomValues.
  it("watches from a page without crypto.randomUUID, each watch with its own id", async () => {
    const pageCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: (bytes) => pageCrypto.getRandomValues(bytes) });
    const socket = harness.socket = fakeSocket();
    const scope = effectScope();
    scope.run(() => {
      useVibe64ProjectWatch({ projectSlug: ref("alpha") });
      useVibe64ProjectWatch({ projectSlug: ref("beta") });
    });
    const [[, first], [, second]] = socket.emitted;
    expect(first).toEqual({ watchId: expect.stringMatching(UUID), projectSlug: "alpha" });
    expect(second).toEqual({ watchId: expect.stringMatching(UUID), projectSlug: "beta" });
    expect(first.watchId).not.toBe(second.watchId);
    scope.stop();
  });
});
