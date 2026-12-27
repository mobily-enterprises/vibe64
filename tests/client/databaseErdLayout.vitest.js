import { describe, expect, it } from "vitest";
import ELK from "elkjs/lib/elk.bundled.js";
import { denseErdSchema } from "../fixtures/denseErdSchema.js";
import { buildErdRelationshipRoutes } from "../../packages/vibe64-database-tools/src/shared/erdRelationships.js";
import { __testables, erdColumns, erdLayoutGroups, placeErdNodes } from "../../packages/vibe64-database-tools/src/shared/erdModel.js";

import {
  buildErdLayoutGraph,
  fallbackErdLayout,
  layoutErdGroups,
  layoutErdRings
} from "../../packages/vibe64-database-tools/src/client/workers/erdLayout.js";

const { erdNodeHeight } = __testables;

const nodes = [
  { height: 180, id: "parent", width: 280 },
  { height: 220, id: "child-a", width: 280 },
  { height: 200, id: "child-b", width: 280 },
  { height: 160, id: "isolated", width: 280 }
];
const edges = [
  { id: "parent-child-a", source: "parent", target: "child-a" },
  { id: "parent-child-b", source: "parent", target: "child-b" }
];

describe("Database ERD layout", () => {
  it("finishes a dense 130-table schema without dropping any relationship", async () => {
    const schema = denseErdSchema();
    const nodes = schema.tables.map((table) => {
      const columns = erdColumns(table, schema.relationships);
      return { id: table.qualifiedName, data: { table, columns }, position: { x: 0, y: 0 }, dimensions: { width: 296, height: erdNodeHeight(columns) } };
    });
    const graph = buildErdRelationshipRoutes(nodes, schema.relationships, { fixedSides: true, calculatePaths: false });
    const layout = await layoutErdGroups(new ELK(), nodes.map((node) => ({ id: node.id, ...node.dimensions, ports: graph.portsByNode.get(node.id) })), graph.routes, erdLayoutGroups(nodes, schema.relationships));
    const placed = placeErdNodes(nodes, layout.nodes);
    const result = buildErdRelationshipRoutes(placed, schema.relationships, { fixedSides: true, layoutPaths: new Map(layout.paths.map((path) => [path.id, path.points])) });
    expect(layout.nodes).toHaveLength(130);
    expect(result.routes).toHaveLength(479);
    for (const route of result.routes) {
      expect(route.points[0]).toEqual(route.start);
      expect(route.points.at(-1)).toEqual(route.end);
      expect(route.points.slice(1).every((point, index) => Math.abs(point.x - route.points[index].x) < 1e-6 || Math.abs(point.y - route.points[index].y) < 1e-6), JSON.stringify(route.points)).toBe(true);
    }
  });

  it("builds a relationship graph along the column port direction", () => {
    const graph = buildErdLayoutGraph(nodes, [
      ...edges,
      { id: "missing", source: "parent", target: "missing" }
    ]);

    expect(graph.layoutOptions).toMatchObject({
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.compaction.connectedComponents": "true"
    });
    expect(graph.edges).toHaveLength(2);
  });

  it("returns real ELK routes joining the fixed column ports and separates named groups", async () => {
    const source = { id: "parent", width: 296, height: 148, ports: [{ id: "source", x: 296, y: 78, position: "right" }] };
    const target = { id: "child", width: 296, height: 176, ports: [{ id: "target", x: 0, y: 106, position: "left" }] };
    const isolated = { id: "isolated", width: 296, height: 120 };
    const result = await layoutErdGroups(new ELK(), [source, target, isolated], [{ id: "fk", source: "parent", target: "child", sourceHandle: "source", targetHandle: "target" }], [
      { id: "domain", tables: ["parent", "child"] }, { id: "erd-disconnected", tables: ["isolated"] }
    ]);
    const positions = new Map(result.nodes.map((node) => [node.id, node]));
    expect(result.fallback).toBe(false);
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0].points[0]).toEqual({ x: positions.get("parent").x + 296, y: positions.get("parent").y + 78 });
    expect(result.paths[0].points.at(-1)).toEqual({ x: positions.get("child").x, y: positions.get("child").y + 106 });
    const island = positions.get("isolated");
    const connected = positions.get("child");
    expect(island.y > connected.y + target.height || island.x > connected.x + target.width).toBe(true);
  });

  it("keeps the fallback non-overlapping and parents above children", () => {
    const positions = new Map(fallbackErdLayout(nodes, edges).map((position) => [
      position.id,
      position
    ]));

    expect(positions.get("parent").y).toBeLessThan(positions.get("child-a").y);
    expect(positions.get("parent").y).toBeLessThan(positions.get("child-b").y);

    for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
        const left = { ...nodes[leftIndex], ...positions.get(nodes[leftIndex].id) };
        const right = { ...nodes[rightIndex], ...positions.get(nodes[rightIndex].id) };
        const overlaps = left.x < right.x + right.width &&
          left.x + left.width > right.x &&
          left.y < right.y + right.height &&
          left.y + left.height > right.y;
        expect(overlaps).toBe(false);
      }
    }
  });

  it("orders the fallback's walk without re-sorting its queue, so its comparisons grow with n log n, not n squared", () => {
    // Half the tables are referenced by one other each, so half the walk's nodes are queued as it goes.
    const schemaOf = (count) => {
      const tables = Array.from({ length: count }, (_, index) => ({ id: `public.t${String(index).padStart(5, "0")}`, width: 280, height: 180 }));
      const links = tables.slice(0, count / 2).map((table, index) => ({ id: `fk${index}`, source: table.id, target: tables[index + count / 2].id }));
      return { tables, links };
    };
    const comparisonsPerTable = (count) => {
      const { tables, links } = schemaOf(count);
      const original = String.prototype.localeCompare;
      let comparisons = 0;
      String.prototype.localeCompare = function countedLocaleCompare(...args) {
        comparisons += 1;
        return original.apply(this, args);
      };
      try {
        fallbackErdLayout(tables, links);
      } finally {
        String.prototype.localeCompare = original;
      }
      return comparisons / count;
    };
    const few = comparisonsPerTable(100);
    const many = comparisonsPerTable(3_000);
    expect(many / few).toBeLessThan(3);

    const diamond = new Map(fallbackErdLayout(
      ["a", "b", "c", "d", "z"].map((id) => ({ id })),
      [{ source: "z", target: "c" }, { source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "d" }]
    ).map((position) => [position.id, position.y]));
    expect(diamond.get("a")).toBe(diamond.get("z"));
    expect(diamond.get("b")).toBeLessThan(diamond.get("c"));
    expect(diamond.get("c")).toBeLessThan(diamond.get("d"));
  });
});


describe("Overview ring spacing", () => {
  it.each([9, 10])("packs sparse rings of %i cards without empty outer rows", (count) => {
    const cards = Array.from({ length: count }, (_, index) => ({ id: `actor:${index}`, count: count - index, width: 360, height: 144 }));
    const rings = [["actor:0"], ["actor:1", "actor:2", "actor:3", "actor:4"], ["actor:5", "actor:6", "actor:7", "actor:8"]];
    const placed = layoutErdRings(cards, rings, 64);
    expect(placed).toHaveLength(count);
    expect(placed[0]).toMatchObject({ id: "actor:0", x: -180, y: -72 });
    const width = Math.max(...placed.map(node => node.x + node.width)) - Math.min(...placed.map(node => node.x));
    const height = Math.max(...placed.map(node => node.y + node.height)) - Math.min(...placed.map(node => node.y));
    expect(width).toBeLessThan(1240);
    expect(height).toBeLessThan(count === 9 ? 600 : 800);
    for (const [index, left] of placed.entries()) {
      for (const right of placed.slice(index + 1)) {
        expect(left.x + left.width + 64 <= right.x || right.x + right.width + 64 <= left.x ||
          left.y + left.height + 64 <= right.y || right.y + right.height + 64 <= left.y).toBe(true);
      }
    }
  });

  it.each([1, 4, 9, 25, 40])("keeps %i varied cards separate in compact rings", (count) => {
    const cards = Array.from({ length: count }, (_, index) => ({ id: `actor:${index}`, count: count - index, width: 300 + index % 3 * 60, height: 144 + index % 3 * 28 }));
    const compact = layoutErdRings(cards);
    expect(new Set(compact.map(node => node.id)).size).toBe(count);
    for (let i = 0; i < compact.length; i++) {
      for (const right of compact.slice(i + 1)) {
        const left = compact[i];
        expect(left.x + left.width + 48 <= right.x || right.x + right.width + 48 <= left.x ||
          left.y + left.height + 48 <= right.y || right.y + right.height + 48 <= left.y).toBe(true);
      }
    }
    if (count <= 9) {
      const width = Math.max(...compact.map(node => node.x + node.width)) - Math.min(...compact.map(node => node.x));
      const height = Math.max(...compact.map(node => node.y + node.height)) - Math.min(...compact.map(node => node.y));
      expect(width).toBeLessThanOrEqual(1516);
      expect(height).toBeLessThanOrEqual(856);
    }
  });

  it("retains authored ring membership and includes unclassified cards", () => {
    const cards = Array.from({ length: 9 }, (_, index) => ({ id: `actor:${index}`, count: 9 - index, width: 300, height: 144 }));
    const placed = layoutErdRings(cards, [["actor:2"], ["actor:0", "actor:1", "actor:3", "actor:4", "actor:5", "actor:6", "actor:7"]]);
    expect(placed.find(node => node.id === "actor:2")).toMatchObject({ x: -150, y: -72 });
    expect(placed.map(node => node.id).sort()).toEqual(cards.map(node => node.id).sort());
  });
});
