import { describe, expect, it, vi } from "vitest";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";

vi.mock("/src/components/menus/MenuLinkItem.vue", () => ({ default: { name: "MenuLinkItem" } }));
vi.mock("/src/components/menus/SurfaceAwareMenuLinkItem.vue", () => ({
  default: { name: "SurfaceAwareMenuLinkItem" }
}));
vi.mock("/src/components/menus/TabLinkItem.vue", () => ({ default: { name: "TabLinkItem" } }));
vi.mock("/src/components/studio/Vibe64ActiveSessionNavItem.vue", () => ({
  default: { name: "Vibe64ActiveSessionNavItem" }
}));

import {
  attachVibe64RealtimeQueryRecovery
} from "../../packages/main/src/client/vibe64RealtimeQueries.js";
import { MainClientProvider } from "../../packages/main/src/client/providers/MainClientProvider.js";
import {
  isVibe64LiveQuery,
  refetchOnBrowserReconnect,
  withRetryJitter
} from "../../src/lib/vibe64LiveQueryRecovery.js";

function createRealtimeDouble() {
  const listeners = new Map();
  const listenersOf = (event) => listeners.get(event) || listeners.set(event, new Set()).get(event);
  const pings = new Set();

  return {
    pingListeners: () => pings.size,
    socket: {
      // Socket.IO's manager, which emits the server's pings.
      io: {
        on(event, listener) {
          if (event === "ping") pings.add(listener);
        },
        off(event, listener) {
          if (event === "ping") pings.delete(listener);
        }
      },
      on(event, listener) {
        listenersOf(event).add(listener);
      },
      off(event, listener) {
        listenersOf(event).delete(listener);
      }
    },
    emit(event) {
      return Promise.all([...listenersOf(event)].map((listener) => listener()));
    }
  };
}

describe("MainClientProvider realtime integration", () => {
  it("captures current client capabilities and recovers active Vibe64 queries after reconnect", async () => {
    const registeredComponents = new Map();
    const realtime = createRealtimeDouble();
    const invalidateQueries = vi.fn(async () => null);
    const refetchQueries = vi.fn(async () => null);
    const runtime = createCapabilityRuntime({
      providers: [MainClientProvider],
      inputs: {
        "client.components": {
          register(id, component) {
            registeredComponents.set(id, component);
          }
        },
        "client.query": { invalidateQueries, refetchQueries },
        "client.realtime": realtime
      }
    });

    await runtime.start();
    // JSKIT's application link renderers, the ones placementTopology.js names and the active session item: a component
    // registered for no placement is never shown.
    expect([...registeredComponents.keys()]).toEqual([
      "local.main.ui.menu-link-item",
      "local.main.ui.surface-aware-menu-link-item",
      "local.main.ui.tab-link-item",
      "local.main.vibe64.active-session-nav-item"
    ]);
    await realtime.emit("connect");

    // Every Vibe64 query is marked stale, and the ones on screen are read again in the same tick.
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    const [{ predicate, refetchType }] = invalidateQueries.mock.calls[0];
    expect(refetchType).toBe("none");
    expect(predicate({ queryKey: ["vibe64", "project", "shop", "sessions"] })).toBe(true);
    expect(predicate({ queryKey: ["other", "project", "shop"] })).toBe(false);
    expect(refetchQueries).toHaveBeenCalledTimes(1);
    const [{ predicate: refetched, type }, options] = refetchQueries.mock.calls[0];
    expect(type).toBe("active");
    expect(options).toBeUndefined();
    expect(refetched({ queryKey: ["vibe64", "project", "shop", "sessions"] })).toBe(true);
    expect(refetched({ queryKey: ["other", "project", "shop"] })).toBe(false);

    await runtime.shutdown();
    await realtime.emit("connect");
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(refetchQueries).toHaveBeenCalledTimes(1);
  });

  it("watches the connection's liveness from start to shutdown", async () => {
    const realtime = createRealtimeDouble();
    const runtime = createCapabilityRuntime({
      providers: [MainClientProvider],
      inputs: {
        "client.components": { register() {} },
        "client.query": { invalidateQueries: vi.fn(), refetchQueries: vi.fn() },
        "client.realtime": realtime
      }
    });

    await runtime.start();
    expect(realtime.pingListeners()).toBe(1);
    await runtime.shutdown();
    expect(realtime.pingListeners()).toBe(0);
  });

  it("recognises Vibe64 live queries by their key", () => {
    expect(isVibe64LiveQuery({ queryKey: ["vibe64", "sessions"] })).toBe(true);
    expect(isVibe64LiveQuery({ queryKey: ["other", "sessions"] })).toBe(false);
  });

  it("leaves Vibe64 queries to the socket's recovery when the browser comes back online", () => {
    expect(refetchOnBrowserReconnect({ queryKey: ["vibe64", "sessions"] })).toBe(false);
    expect(refetchOnBrowserReconnect({ queryKey: ["other", "sessions"] })).toBe(true);
  });

  it("spreads a retry wait between half and all of it", () => {
    expect([0, 0.5, 1].map((random) => withRetryJitter(1_000, () => random))).toEqual([500, 750, 1_000]);
  });

  it("attaches directly to the realtime capability and returns an explicit detach function", () => {
    const realtime = createRealtimeDouble();
    const invalidateQueries = vi.fn();
    const refetchQueries = vi.fn();
    const detach = attachVibe64RealtimeQueryRecovery({
      queryClient: { invalidateQueries, refetchQueries },
      realtime
    });

    realtime.emit("connect");
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(refetchQueries).toHaveBeenCalledTimes(1);
    detach();
    realtime.emit("connect");
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(refetchQueries).toHaveBeenCalledTimes(1);
  });
});
