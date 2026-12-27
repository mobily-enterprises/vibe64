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
    // The second is queued while the first is in flight: one queued before the first was sent would replace it.
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await saveDiagramLayout({ nodes: [{ table: "orders", x: 2, y: 0 }] });
    expect(sent).toEqual([4, 5]);
    expect(stored).toBe(6);
  });

  // Each save sends the whole layout (every node, routed path and saved view), and each pause of a pan or zoom queues
  // one: saves queued behind one in flight send only the newest, so their count does not grow with the pauses
  // (26 Dec 2026 data pass: every queued save was sent in turn, each making every viewer reload the workspace).
  it("send only the newest of the saves queued behind one in flight, whatever their number", async () => {
    async function sendsFor(queued) {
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
          sent.push(layout.nodes[0].x);
          if (sent.length === 1) await firstHeld;
          if (layout.revision !== stored) throw new Error("conflict");
          stored += 1;
          return { layout: { ...layout, revision: stored } };
        }
      }));
      await nextTick();
      const saves = [saveDiagramLayout({ nodes: [{ table: "orders", x: 0, y: 0 }] })];
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      for (let x = 1; x <= queued; x += 1) saves.push(saveDiagramLayout({ nodes: [{ table: "orders", x, y: 0 }] }));
      releaseFirst();
      await Promise.all(saves);
      await nextTick();
      expect(erdLayout.value.nodes[0].x).toBe(queued);
      expect(erdLayout.value.revision).toBe(stored);
      return sent;
    }
    expect(await sendsFor(3)).toEqual([0, 3]);
    expect(await sendsFor(40)).toEqual([0, 40]);
  });

  // A failed save restores the layout the server last acknowledged, not a newer one of this viewer's that was never sent.
  it("restore the acknowledged layout when the newest queued save fails", async () => {
    let releaseFirst;
    const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    const state = ref({ layout: { revision: 4, nodes: [] } });
    const scope = effectScope();
    scopes.push(scope);
    const { erdLayout, saveDiagramLayout } = scope.run(() => useDatabaseDiagramLayout({
      active: () => true,
      sessionId: () => "session",
      state: { get value() { return state.value; } },
      saveLayout: async (layout) => {
        calls += 1;
        if (calls === 1) {
          await firstHeld;
          return { layout: { ...layout, revision: 5 } };
        }
        throw new Error("refused");
      }
    }));
    await nextTick();
    const first = saveDiagramLayout({ nodes: [{ table: "orders", x: 1, y: 0 }] });
    await vi.waitFor(() => expect(calls).toBe(1));
    saveDiagramLayout({ nodes: [{ table: "orders", x: 2, y: 0 }] });
    const last = saveDiagramLayout({ nodes: [{ table: "orders", x: 3, y: 0 }] });
    releaseFirst();
    await Promise.all([first, last]);
    expect(calls).toBe(2);
    expect(erdLayout.value).toEqual({ nodes: [{ table: "orders", x: 1, y: 0 }], revision: 5 });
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
    // The second is queued while the first is in flight: one queued before the first was sent would replace it.
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const second = saveDiagramLayout({ nodes: [{ table: "orders", x: 2, y: 0 }] });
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
