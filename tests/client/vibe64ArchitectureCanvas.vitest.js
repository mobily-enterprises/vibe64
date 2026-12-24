// The Map canvas's pure geometry: the reading sheet's width, the camera's easing, the viewport kept across a resize,
// the pinch distance, the nodes' clamped arrangement, the reading nodes and a call's line.
import { describe, expect, it } from "vitest";

import {
  adaptViewport,
  arrangedMapNodes,
  controllerPath,
  easedViewport,
  readingNodes,
  readingWidth,
  touchDistance
} from "../../packages/vibe64-system-graph/src/client/architectureCanvas.js";

describe("readingWidth", () => {
  it("is the canvas less its 48 px inset, within 280 and 960 px", () => {
    expect(readingWidth(1000)).toBe(952);
    expect(readingWidth(400)).toBe(352);
    expect(readingWidth(328)).toBe(280);
    expect(readingWidth(300)).toBe(280);
    expect(readingWidth(0)).toBe(280);
    expect(readingWidth(1008)).toBe(960);
    expect(readingWidth(3000)).toBe(960);
  });
});

describe("easedViewport", () => {
  const from = { x: 0, y: 0, zoom: 1 };
  const to = { x: 100, y: 50, zoom: 2 };

  it("moves a share of the way to the destination that grows with the frame's time, and stops growing after 50 ms", () => {
    const amount = (elapsed) => easedViewport(from, to, elapsed).next.x / 100;
    expect(amount(0)).toBe(0);
    expect(amount(45)).toBeCloseTo(1 - Math.exp(-1), 10);
    expect(amount(16)).toBeLessThan(amount(45));
    expect(amount(50)).toBeCloseTo(1 - Math.exp(-50 / 45), 10);
    expect(amount(5000)).toBe(amount(50));
    const { next } = easedViewport(from, to, 45);
    expect(next.y / 50).toBeCloseTo(next.x / 100, 10);
    expect(next.zoom - 1).toBeCloseTo(next.x / 100, 10);
  });

  it("reports arrival only once the camera is within a zoom of 0.001 and 0.3 px of the destination", () => {
    expect(easedViewport(from, to, 16).complete).toBe(false);
    expect(easedViewport({ x: 99.9, y: 49.9, zoom: 1.9995 }, to, 0).complete).toBe(true);
    expect(easedViewport({ x: 99.6, y: 50, zoom: 2 }, to, 0).complete).toBe(false);
    expect(easedViewport({ x: 100, y: 49.6, zoom: 2 }, to, 0).complete).toBe(false);
    expect(easedViewport({ x: 100, y: 50, zoom: 1.99 }, to, 0).complete).toBe(false);
  });

  it("never overshoots its destination and arrives in a bounded number of frames", () => {
    let viewport = from;
    let frames = 0;
    for (; frames < 500; frames += 1) {
      const { next, complete } = easedViewport(viewport, to, 16);
      expect(next.x).toBeLessThanOrEqual(to.x + 1e-9);
      expect(next.y).toBeLessThanOrEqual(to.y + 1e-9);
      expect(next.zoom).toBeLessThanOrEqual(to.zoom + 1e-9);
      expect(next.x).toBeGreaterThanOrEqual(viewport.x);
      viewport = next;
      if (complete) break;
    }
    expect(frames).toBeLessThan(100);
    expect(viewport.x).toBeCloseTo(100, 0);
  });

  it("eases down as well as up", () => {
    const { next } = easedViewport({ x: 100, y: 50, zoom: 2 }, from, 45);
    expect(next.x).toBeLessThan(100);
    expect(next.x).toBeGreaterThan(0);
    expect(next.zoom).toBeLessThan(2);
  });
});

describe("adaptViewport", () => {
  it("passes no viewport through", () => {
    expect(adaptViewport(null, 800, 1000)).toBeNull();
    expect(adaptViewport(undefined, 800, 1000)).toBeUndefined();
  });

  it("keeps a viewport as it is when the width did not change", () => {
    expect(adaptViewport({ x: 10, y: 5, zoom: 2 }, 1000, 1000)).toEqual({ x: 10, y: 5, zoom: 2 });
  });

  it("keeps the sheet's offset from the canvas centre across a resize, scaled by the magnification", () => {
    // 1000 -> 1400 px: the centre moves 200 px, and the sheet grows from 952 to 960 px.
    expect(adaptViewport({ x: 10, y: 5, zoom: 2 }, 1400, 1000)).toEqual({ x: 202, y: 5, zoom: 2 });
    // 1000 -> 400 px: the centre moves -300 px, and the sheet shrinks from 952 to 352 px.
    expect(adaptViewport({ x: 10, y: 5, zoom: 1 }, 400, 1000)).toEqual({ x: 10, y: 5, zoom: 1 });
    expect(adaptViewport({ x: 10, y: 5, zoom: 1.5 }, 400, 1000)).toEqual({ x: 160, y: 5, zoom: 1.5 });
    // Narrower than the sheet's floor: the sheet stays 280 px, so only the centre moves.
    expect(adaptViewport({ x: 0, y: 0, zoom: 3 }, 200, 300)).toEqual({ x: -50, y: 0, zoom: 3 });
  });

  it("does not change the viewport it was given", () => {
    const viewport = { x: 10, y: 5, zoom: 2 };
    adaptViewport(viewport, 1400, 1000);
    expect(viewport).toEqual({ x: 10, y: 5, zoom: 2 });
  });
});

describe("touchDistance", () => {
  it("is the straight distance between the two fingers", () => {
    expect(touchDistance([{ clientX: 0, clientY: 0 }, { clientX: 3, clientY: 4 }])).toBe(5);
    expect(touchDistance([{ clientX: 10, clientY: 10 }, { clientX: 7, clientY: 6 }])).toBe(5);
    expect(touchDistance([{ clientX: 2, clientY: 2 }, { clientX: 2, clientY: 2 }])).toBe(0);
  });
});

describe("arrangedMapNodes", () => {
  const node = (id, data = {}) => ({
    id, data, extent: [[0, 0], [500, 300]], style: { width: "100px", height: "50px" }, position: { x: 1, y: 2 }
  });

  it("puts an arrangeable subsystem at its remembered position", () => {
    const [arranged] = arrangedMapNodes([node("a", { arrangeable: true })], { a: { x: 120, y: 60 } });
    expect(arranged.position).toEqual({ x: 120, y: 60 });
  });

  it("keeps a subsystem inside its layer, whole, however far it was dragged", () => {
    const nodes = [node("a", { arrangeable: true }), node("b", { arrangeable: true })];
    const [far, near] = arrangedMapNodes(nodes, { a: { x: 1000, y: 1000 }, b: { x: -20, y: -30 } });
    expect(far.position).toEqual({ x: 400, y: 250 });
    expect(near.position).toEqual({ x: 0, y: 0 });
  });

  it("leaves a node that is not arrangeable, or has no remembered position, where it is", () => {
    const nodes = [node("fixed", {}), node("loose", { arrangeable: true }), node("other", { arrangeable: true })];
    const arranged = arrangedMapNodes(nodes, { fixed: { x: 300, y: 200 }, other: { x: 5, y: 5 } });
    expect(arranged.map(({ position }) => position)).toEqual([{ x: 1, y: 2 }, { x: 1, y: 2 }, { x: 5, y: 5 }]);
  });

  it("gives every node a class, and changes none of the nodes it was given", () => {
    const nodes = [{ ...node("a", { arrangeable: true }), class: "keep" }, node("b")];
    const arranged = arrangedMapNodes(nodes, { a: { x: 50, y: 50 } });
    expect(arranged.map((entry) => entry.class)).toEqual(["keep", ""]);
    expect(nodes[0].position).toEqual({ x: 1, y: 2 });
    expect(arranged[0].position).not.toBe(nodes[0].position);
    expect(nodes[1].class).toBeUndefined();
  });
});

describe("readingNodes", () => {
  it("hides every map node and adds one reading sheet for the open owner", () => {
    const arranged = [{ id: "a", class: "", position: { x: 1, y: 2 } }, { id: "b", class: "x", position: { x: 3, y: 4 } }];
    const outline = { owner: { id: "a" } };
    const owner = { id: "a", title: "A" };
    const nodes = readingNodes(arranged, outline, owner);
    expect(nodes.map((entry) => [entry.id, entry.class])).toEqual([
      ["a", "architecture-map-node--hidden"], ["b", "architecture-map-node--hidden"], ["visual:subsystem-detail", undefined]
    ]);
    expect(nodes[0].position).toEqual({ x: 1, y: 2 });
    expect(nodes[2]).toMatchObject({ type: "subsystem-detail", draggable: false, position: { x: 0, y: 0 }, data: { outline, owner } });
    expect(nodes[2].style.width).toBe("clamp(280px, calc(100cqw - 48px), 960px)");
    expect(arranged[0].class).toBe("");
  });
});

describe("controllerPath", () => {
  it("is a straight line from the page to its operation", () => {
    expect(controllerPath({ sourceX: 1, sourceY: 2, targetX: 30, targetY: 40 })).toBe("M 1,2 L 30,40");
  });
});
