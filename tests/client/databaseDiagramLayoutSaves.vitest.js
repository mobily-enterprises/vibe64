import { effectScope, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDatabaseDiagramLayout } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseDiagramLayout.js";

// The server refuses a save based on a revision it no longer holds (an agent's move, another viewer's save), so each
// queued save carries the revision the server last acknowledged when it is sent, not when it was queued: two saves in a
// row are never refused by each other (7 Dec 2026: a stale save based on revision 1 was accepted over an agent's move,
// which then vanished).
describe("the diagram's queued layout saves", () => {
  // The scopes stop after every test, so a failed assertion leaves no watcher alive for the next one.
  const scopes = [];
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
  });

  it("send each save on the revision the server acknowledged last", async () => {
    const sent = [];
    let stored = 4;
    const state = ref({ layout: { revision: stored, nodes: [] } });
    const scope = effectScope();
    scopes.push(scope);
    const { saveDiagramLayout } = scope.run(() => useDatabaseDiagramLayout({
      active: () => true,
      sessionId: () => "session",
      state: { get value() { return state.value; } },
      saveLayout: async (layout) => {
        sent.push(layout.revision);
        if (layout.revision !== stored) throw new Error("conflict");
        stored += 1;
        return { layout: { ...layout, revision: stored } };
      }
    }));
    await nextTick();
    saveDiagramLayout({ nodes: [{ table: "orders", x: 1, y: 0 }] });
    await saveDiagramLayout({ nodes: [{ table: "orders", x: 2, y: 0 }] });
    expect(sent).toEqual([4, 5]);
    expect(stored).toBe(6);
  });

  // 23 Dec 2026 review: a remote revision seen while this viewer's saves waited raised the revision its next save was
  // sent on, so a save built without the other viewer's change was accepted over it.
  it("refuse a queued save over another viewer's change that arrived while it waited, then show that change", async () => {
    const sent = [];
    let stored = 4;
    let releaseFirst;
    const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
    const state = ref({ layout: { revision: stored, nodes: [] } });
    const scope = effectScope();
    scopes.push(scope);
    const { erdLayout, saveDiagramLayout } = scope.run(() => useDatabaseDiagramLayout({
      active: () => true,
      sessionId: () => "session",
      state: { get value() { return state.value; } },
      saveLayout: async (layout) => {
        sent.push(layout.revision);
        if (sent.length === 1) await firstHeld;
        if (layout.revision !== stored) throw new Error("conflict");
        stored += 1;
        return { layout: { ...layout, revision: stored } };
      }
    }));
    await nextTick();
    saveDiagramLayout({ nodes: [{ table: "orders", x: 1, y: 0 }] });
    const second = saveDiagramLayout({ nodes: [{ table: "orders", x: 2, y: 0 }] });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // Another viewer saves while the first save is in flight, and the refresh brings its layout here.
    const remote = { revision: 5, nodes: [{ table: "customers", x: 9, y: 9 }] };
    stored = 5;
    state.value = { layout: remote };
    await nextTick();
    releaseFirst();
    await second;
    expect(sent).toEqual([4, 4]);
    expect(stored).toBe(5);
    await nextTick();
    expect(erdLayout.value).toEqual(remote);
  });
});
