import { createRenderer, defineComponent, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDatabaseRowEditing } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseRowEditing.js";
import { parsedValue } from "../../packages/vibe64-database-tools/src/client/databaseText.js";

describe("a typed cell value", () => {
  it.each(["", "   "])("refuses an emptied number cell instead of writing 0: %j", (text) => {
    expect(() => parsedValue(text, 5)).toThrow("Enter a valid number.");
  });

  it("keeps numbers, booleans, JSON and text typed as the value they replace", () => {
    expect(parsedValue(" 12.5 ", 5)).toBe(12.5);
    expect(() => parsedValue("twelve", 5)).toThrow("Enter a valid number.");
    expect(parsedValue("TRUE", false)).toBe(true);
    expect(parsedValue("{\"a\":1}", "", { databaseType: "jsonb" })).toEqual({ a: 1 });
    expect(parsedValue("", "before")).toBe("");
  });
});

// The composable inside a mounted component, as the row dialogs run it, on a renderer that draws nothing.
function mountedComposable(setup) {
  const node = () => ({});
  const { createApp } = createRenderer({
    createComment: node, createElement: node, createText: node, insert() {}, nextSibling: () => null,
    parentNode: () => null, patchProp() {}, remove() {}, setElementText() {}, setText() {}
  });
  let api;
  const app = createApp(defineComponent({ setup() { api = setup(); return () => null; } }));
  app.mount({});
  return { api, unmount: () => app.unmount() };
}

describe("lookup suggestions", () => {
  afterEach(() => vi.useRealTimers());

  it("keep the latest search's suggestions for the open cell when replies arrive out of order", async () => {
    vi.useFakeTimers();
    const replies = [];
    const searchLookup = vi.fn(() => {
      const reply = Promise.withResolvers();
      replies.push(reply);
      return reply.promise;
    });
    const lookup = {
      relationshipId: "public.orders:orders_customer_fkey", referencedColumns: ["id"],
      referencedTable: "public.customers", sourceColumns: ["customer_id"]
    };
    const queryResult = ref({
      edits: {
        columns: [{ column: "customer_id", source: 0 }], rows: [[0], [0]],
        sources: [{
          deletable: true, keys: [{ columns: [{ column: "customer_id", index: 0 }], name: "orders_customer_key", primary: false }],
          noKeyReason: "", table: { name: "orders", schema: "public" }
        }]
      },
      columns: [{ index: 0, label: "customer_id", lookup, origin: { column: "customer_id" } }],
      rows: [[1], [2]]
    });
    const { api: editing, unmount } = mountedComposable(() => useDatabaseRowEditing({
      changed: vi.fn(), deleteRow: vi.fn(), insertRow: vi.fn(), queryResult, searchLookup,
      selectedTable: ref(null), updateCell: vi.fn()
    }));
    try {
      editing.openCellEditor(0, 0);
      await nextTick();
      await vi.advanceTimersByTimeAsync(220);
      editing.lookupSearch.value = "ali";
      await nextTick();
      await vi.advanceTimersByTimeAsync(220);
      expect(searchLookup).toHaveBeenCalledTimes(2);
      replies[1].resolve({ items: [{ display: "Alice", keys: { id: 2 } }] });
      await vi.advanceTimersByTimeAsync(0);
      replies[0].resolve({ items: [{ display: "Everyone", keys: { id: 1 } }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(editing.lookupItems.value).toEqual([{ display: "Alice", keys: { id: 2 } }]);

      // A reply for the cell edited before the dialog opened on another one is dropped as well.
      editing.lookupSearch.value = "bo";
      await nextTick();
      await vi.advanceTimersByTimeAsync(220);
      editing.openCellEditor(1, 0);
      replies[2].resolve({ items: [{ display: "Bob", keys: { id: 3 } }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(editing.lookupItems.value).toEqual([]);
    } finally {
      unmount();
    }
  });
});
