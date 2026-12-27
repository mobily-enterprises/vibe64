import { effectScope } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDatabaseErd } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseErd.js";

// The ERD's camera (pan and zoom) was part of the session's shared layout: each pause of a pan saved the whole layout,
// every node and routed path, and made every viewer of the session reload its Database state (27 Dec 2026 data pass).
// The camera is each viewer's own: a pan saves nothing, a shared save carries no camera, and a saved view keeps its own.
describe("the ERD's camera", () => {
  const scopes = [];
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
    vi.useRealTimers();
  });

  function diagram() {
    const emit = vi.fn();
    const scope = effectScope();
    scopes.push(scope);
    // Outside a component the diagram has no layout worker; its one table is placed by hand.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const erd = scope.run(() => useDatabaseErd({
        props: { layout: { nodes: [], revision: 3 }, schema: { tables: [], relationships: [] }, draggable: true, centralTable: "" },
        emit,
        feedback: { error: vi.fn(), success: vi.fn() }
      }));
      erd.nodes.value = [{ id: "public.orders", position: { x: 40, y: 80 }, data: { collapsed: false, expanded: false, pinned: false, group: "" } }];
      erd.onFlowInit({ getViewport: () => ({ x: -120, y: 35, zoom: 0.6 }) });
      return { erd, emit };
    } finally {
      warn.mockRestore();
    }
  }

  const sharedSaves = (emit) => emit.mock.calls.filter(([event]) => event === "save-layout").map(([, layout]) => layout);

  it("save nothing when the person pans or zooms", () => {
    vi.useFakeTimers();
    const { erd, emit } = diagram();
    // Vue Flow's move-end, as the diagram handled it.
    erd.onViewportMove?.();
    vi.advanceTimersByTime(5_000);
    expect(sharedSaves(emit)).toEqual([]);
  });

  it("leave the camera out of a shared save, while a saved view keeps its own", () => {
    const { erd, emit } = diagram();
    erd.storeView("Orders close up");
    const [saved] = sharedSaves(emit);
    expect(saved).not.toHaveProperty("viewport");
    expect(saved.nodes).toEqual([{ table: "public.orders", x: 40, y: 80, collapsed: false, expanded: false, pinned: false, group: "", hidden: false }]);
    expect(saved.views.map((view) => [view.name, view.viewport])).toEqual([["Orders close up", { x: -120, y: 35, zoom: 0.6 }]]);
  });
});
