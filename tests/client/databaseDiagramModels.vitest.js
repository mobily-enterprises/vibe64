import { describe, expect, it } from "vitest";

import { editedDataOverview } from "../../packages/vibe64-database-tools/src/client/dataOverviewModel.js";
import {
  erdFlowEdges,
  erdTableNames,
  sameErdGraph,
  withDraggedPositions
} from "../../packages/vibe64-database-tools/src/client/erdFlowGraph.js";

// Tables whose element reads are counted, to compare the work at two schema sizes.
function countedTables(count) {
  const counter = { reads: 0 };
  const tables = Array.from({ length: count }, (_, index) => ({ name: `t${index}`, qualifiedName: `public.t${index}` }));
  return {
    counter,
    tables: new Proxy(tables, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) counter.reads += 1;
        return Reflect.get(target, key, receiver);
      }
    })
  };
}

function chainedRoutes(count) {
  return Array.from({ length: count }, (_, index) => ({
    cardinality: { child: "0..n", optional: false, parent: "1" },
    id: `route-${index}`,
    points: [],
    relationship: { constraintName: `fk_${index}` },
    relationshipId: `relationship-${index}`,
    source: `public.t${index}`,
    sourceColumn: "next_id",
    sourceHandle: "out",
    target: `public.t${(index + 1) % count}`,
    targetColumn: "id",
    targetHandle: "in"
  }));
}

describe("the ERD's flow graph", () => {
  it("names each drag frame's edges with one pass over the tables, however many the schema has", () => {
    const readsPerTable = [200, 2_000].map((count) => {
      const { counter, tables } = countedTables(count);
      const edges = erdFlowEdges(chainedRoutes(count), erdTableNames(tables));
      expect(edges[0].ariaLabel).toBe("t0.next_id → t1.id; 1 parent(s) per child; 0..n children per parent; fk_0");
      expect(edges).toHaveLength(count);
      return counter.reads / count;
    });
    expect(readsPerTable[1]).toBeLessThanOrEqual(readsPerTable[0]);
    expect(readsPerTable[1]).toBeLessThanOrEqual(1);
  });

  it("keeps another viewer's move during a drag for every table the drag did not move", () => {
    const beforeDrag = [{ table: "a", x: 0, y: 0 }, { table: "b", x: 10, y: 10 }];
    const afterDrag = [{ table: "a", x: 50, y: 60 }, { table: "b", x: 10, y: 10 }];
    const shared = [{ table: "a", x: 1, y: 1, pinned: true }, { table: "b", x: 300, y: 400 }, { table: "c", x: 5, y: 5 }];
    expect(withDraggedPositions(shared, beforeDrag, afterDrag)).toEqual([
      { table: "a", x: 50, y: 60, pinned: true }, { table: "b", x: 300, y: 400 }, { table: "c", x: 5, y: 5 }
    ]);
  });

  it("counts a saved layout as the same graph whatever its views and camera", () => {
    const graph = {
      activeGroup: "", columnMode: "keys", focusTable: "", groups: [{ id: "g", name: "Orders" }],
      nodes: [{ collapsed: false, table: "a", x: 1, y: 2 }]
    };
    expect(sameErdGraph({ ...graph, viewport: { x: 9, y: 9, zoom: 2 }, views: [{ name: "Mine" }] }, graph)).toBe(true);
    expect(sameErdGraph({ ...graph, nodes: [{ collapsed: false, table: "a", x: 1, y: 3 }] }, graph)).toBe(false);
    expect(sameErdGraph({ ...graph, groups: [] }, graph)).toBe(false);
    expect(sameErdGraph({ ...graph, columnMode: "all" }, graph)).toBe(false);
  });
});

describe("the Data overview's edited definition", () => {
  it("drops removed actors' positions and rings and adds new actors as one outer ring", () => {
    const base = {
      actors: [
        { table: "public.users", tables: ["public.users", "public.sessions"] },
        { table: "public.orders", tables: ["public.orders"] }
      ],
      positions: { "other-tables": { x: 3, y: 3 }, "public.orders": { x: 2, y: 2 }, "public.users": { x: 1, y: 1 } },
      reviewedTables: ["public.audit"],
      rings: [["public.users"], ["public.orders"]],
      version: 1
    };
    const actors = [
      { table: "public.users", tables: ["public.users"] },
      { table: "public.items", tables: ["public.items"] },
      { table: "public.tags", tables: ["public.tags"] }
    ];
    const edited = editedDataOverview(base, actors);
    expect(edited.actors).toBe(actors);
    expect(edited.positions).toEqual({ "other-tables": { x: 3, y: 3 }, "public.users": { x: 1, y: 1 } });
    expect(edited.rings).toEqual([["public.users"], ["public.items", "public.tags"]]);
    expect(edited.reviewedTables).toEqual([
      "public.audit", "public.users", "public.sessions", "public.orders", "public.items", "public.tags"
    ]);
  });
});
