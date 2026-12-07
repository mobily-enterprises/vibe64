import { effectScope, nextTick, ref } from "vue";
import { describe, expect, it } from "vitest";

import { useDatabaseDiagramLayout } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseDiagramLayout.js";

// The server refuses a save based on a revision it no longer holds (an agent's move, another viewer's save), so each
// queued save carries the revision the server last acknowledged when it is sent, not when it was queued: two saves in a
// row are never refused by each other (7 Dec 2026: a stale save based on revision 1 was accepted over an agent's move,
// which then vanished).
describe("the diagram's queued layout saves", () => {
  it("send each save on the revision the server acknowledged last", async () => {
    const sent = [];
    let stored = 4;
    const state = ref({ layout: { revision: stored, nodes: [] } });
    const scope = effectScope();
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
    scope.stop();
  });
});
