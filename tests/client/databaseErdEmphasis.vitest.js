import { describe, expect, it } from "vitest";

import { emphasizeErdGraph } from "../../packages/vibe64-database-tools/src/client/erdFlowGraph.js";

const NONE = { selectedTable: "", selectedRelationshipId: "", hoveredRelationshipId: "", searchColumn: "" };

// orders -> users (rel1), items -> orders (rel2), and tags, which no relationship reaches.
function diagram() {
  const routes = [
    { id: "r1", relationshipId: "rel1", source: "public.orders", sourceColumn: "user_id", target: "public.users", targetColumn: "id" },
    { id: "r2", relationshipId: "rel2", source: "public.items", sourceColumn: "order_id", target: "public.orders", targetColumn: "id" }
  ];
  const nodes = ["public.users", "public.orders", "public.items", "public.tags"].map((id) => ({ id, data: {} }));
  const edges = routes.map((route, index) => ({
    id: route.id,
    data: { relationshipId: route.relationshipId, cardinality: { optional: index === 0 } }
  }));
  return { routes, nodes, edges };
}

const emphasis = (graph) => Object.fromEntries(graph.nodes.map((node) => [node.id.replace("public.", ""), {
  columns: node.data.highlightedColumns || [],
  dimmed: node.data.dimmed,
  highlighted: node.data.highlighted
}]));
const lines = (graph) => Object.fromEntries(graph.edges.map((edge) => [edge.id, {
  emphasized: edge.data.emphasized,
  opacity: edge.style.strokeOpacity,
  selected: edge.selected,
  width: edge.style.strokeWidth
}]));

describe("emphasizeErdGraph", () => {
  it("with nothing selected leaves every table and relationship plain", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, NONE);
    for (const node of Object.values(emphasis(graph))) expect(node).toEqual({ columns: [], dimmed: false, highlighted: false });
    for (const edge of Object.values(lines(graph))) expect(edge).toEqual({ emphasized: false, opacity: 0.85, selected: false, width: 1.6 });
    expect(graph.edges[0].style.strokeDasharray).toBe("6 3");
    expect(graph.edges[1].style.strokeDasharray).toBeUndefined();
  });

  it("with a selected table highlights it, its relationships and their columns, and dims what they do not reach", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...NONE, selectedTable: "public.orders", searchColumn: "email" });
    expect(emphasis(graph)).toEqual({
      users: { columns: ["id"], dimmed: false, highlighted: true },
      orders: { columns: ["user_id", "id", "email"], dimmed: false, highlighted: true },
      items: { columns: ["order_id"], dimmed: false, highlighted: true },
      tags: { columns: [], dimmed: true, highlighted: false }
    });
    expect(lines(graph)).toEqual({
      r1: { emphasized: true, opacity: 0.85, selected: false, width: 2.4 },
      r2: { emphasized: true, opacity: 0.85, selected: false, width: 2.4 }
    });
  });

  it("with a selected table that no relationship reaches highlights only that table and dims the rest", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...NONE, selectedTable: "public.tags", searchColumn: "name" });
    expect(emphasis(graph)).toEqual({
      users: { columns: [], dimmed: true, highlighted: false },
      orders: { columns: [], dimmed: true, highlighted: false },
      items: { columns: [], dimmed: true, highlighted: false },
      tags: { columns: ["name"], dimmed: false, highlighted: true }
    });
    for (const edge of Object.values(lines(graph))) expect(edge).toEqual({ emphasized: false, opacity: 0.12, selected: false, width: 1.6 });
  });

  it("with a selected relationship marks that edge selected, and dims every table and edge outside it", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...NONE, selectedRelationshipId: "rel2" });
    expect(emphasis(graph)).toEqual({
      users: { columns: [], dimmed: true, highlighted: false },
      orders: { columns: ["id"], dimmed: false, highlighted: true },
      items: { columns: ["order_id"], dimmed: false, highlighted: true },
      tags: { columns: [], dimmed: true, highlighted: false }
    });
    expect(lines(graph)).toEqual({
      r1: { emphasized: false, opacity: 0.12, selected: false, width: 1.6 },
      r2: { emphasized: true, opacity: 0.85, selected: true, width: 2.4 }
    });
  });

  it("with only a hover emphasizes the hovered relationship and dims nothing", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...NONE, hoveredRelationshipId: "rel1" });
    expect(emphasis(graph)).toEqual({
      users: { columns: ["id"], dimmed: false, highlighted: true },
      orders: { columns: ["user_id"], dimmed: false, highlighted: true },
      items: { columns: [], dimmed: false, highlighted: false },
      tags: { columns: [], dimmed: false, highlighted: false }
    });
    expect(lines(graph)).toEqual({
      r1: { emphasized: true, opacity: 0.85, selected: false, width: 2.4 },
      r2: { emphasized: false, opacity: 0.85, selected: false, width: 1.6 }
    });
  });

  it("adds a hovered relationship to the selected table's and leaves the other relationships dimmed", () => {
    const graph = diagram();
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...NONE, selectedTable: "public.items", hoveredRelationshipId: "rel1" });
    expect(lines(graph)).toEqual({
      r1: { emphasized: true, opacity: 0.85, selected: false, width: 2.4 },
      r2: { emphasized: true, opacity: 0.85, selected: false, width: 2.4 }
    });
    expect(emphasis(graph).tags).toEqual({ columns: [], dimmed: true, highlighted: false });
  });

  it("keeps a table's highlighted columns array while they are unchanged, and replaces it when they change", () => {
    const graph = diagram();
    const selection = { ...NONE, selectedTable: "public.orders" };
    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, selection);
    const [, orders] = graph.nodes;
    const first = orders.data.highlightedColumns;
    expect(first).toEqual(["user_id", "id"]);

    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, selection);
    expect(orders.data.highlightedColumns).toBe(first);

    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, { ...selection, searchColumn: "email" });
    expect(orders.data.highlightedColumns).not.toBe(first);
    expect(orders.data.highlightedColumns).toEqual(["user_id", "id", "email"]);

    emphasizeErdGraph(graph.nodes, graph.edges, graph.routes, NONE);
    expect(orders.data.highlightedColumns).toEqual([]);
    expect(orders.data.highlighted).toBe(false);
  });
});
