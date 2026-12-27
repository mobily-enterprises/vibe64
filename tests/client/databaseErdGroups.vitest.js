import { effectScope } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDatabaseErd } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseErd.js";

// A table group is found by its name (a new group with a taken name replaces that group), and the group filter lists
// groups by name, so two groups never share one. Renaming a group to another group's name kept both under that name
// in the shared layout every viewer reads (26 Dec 2026 data pass).
describe("the ERD's table groups", () => {
  const scopes = [];
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
  });

  function diagram(groups) {
    const feedback = { error: vi.fn(), success: vi.fn() };
    const emit = vi.fn();
    const scope = effectScope();
    scopes.push(scope);
    // Outside a component the diagram has no layout worker, so storing a group changes its groups and arranges nothing.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const erd = scope.run(() => useDatabaseErd({
        props: {
          layout: { groups, nodes: [] },
          schema: { tables: [], relationships: [] },
          draggable: true,
          centralTable: ""
        },
        emit,
        feedback
      }));
      return { erd, feedback };
    } finally {
      warn.mockRestore();
    }
  }

  it("refuse renaming a group to another group's name, saying which name is taken", async () => {
    const { erd, feedback } = diagram([{ id: "a", name: "Orders" }, { id: "b", name: "Billing" }]);
    expect(await erd.storeGroup("a", "billing", ["public.orders"])).toBe(false);
    expect(erd.groups.value).toEqual([{ id: "a", name: "Orders" }, { id: "b", name: "Billing" }]);
    expect(feedback.error).toHaveBeenCalledTimes(1);
    expect(feedback.error.mock.calls[0][0].message).toContain("Another table group is called “Billing”");
  });

  it("still rename a group to a new name, or to its own name in other letters", async () => {
    const { erd, feedback } = diagram([{ id: "a", name: "Orders" }, { id: "b", name: "Billing" }]);
    await erd.storeGroup("a", "Sales", ["public.orders"]);
    await erd.storeGroup("b", "BILLING", ["public.invoices"]);
    expect(erd.groups.value.map((group) => [group.id, group.name]).sort()).toEqual([["a", "Sales"], ["b", "BILLING"]]);
    expect(feedback.error).not.toHaveBeenCalled();
  });
});
