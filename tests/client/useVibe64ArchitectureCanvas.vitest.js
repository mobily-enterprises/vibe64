// Architecture's Map reader: opening a file or a Program from the map, Back one view at a time, closing the reader,
// leaving it when the open Program is gone from a new snapshot, and the camera that follows. The composable runs
// inside a real component on a renderer with no page, over a camera that records where it is sent.
import { createRenderer, nextTick, reactive, ref, shallowRef } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useVibe64ArchitectureCanvas } from "../../packages/vibe64-system-graph/src/client/composables/useVibe64ArchitectureCanvas.js";

const CORE_PROGRAM = "program:core";
const ARCHITECTURE = Object.freeze({
  subsystems: [
    { id: "core", root: "core", title: "Core", description: "", fileIds: ["core.js"] },
    { id: "app", root: "app", title: "App", description: "", fileIds: ["app.js"] }
  ],
  files: [
    { id: "core.js", path: "core/index.js", subsystemId: "core", sourceLines: 20 },
    { id: "app.js", path: "app/main.js", subsystemId: "app", sourceLines: 10 }
  ],
  program: {
    modules: [
      { id: CORE_PROGRAM, path: "genesis/program/core.md", subsystemId: "core", sources: ["core/index.js"] },
      { id: "program:app", path: "genesis/program/app.md", subsystemId: "app", sources: ["app/main.js"] }
    ]
  }
});
const READING_CAMERA = { x: 24, y: 24, zoom: 1 };

// A VueFlow stand-in: the camera is wherever the last setViewport put it.
function fakeFlow() {
  let viewport = { x: 0, y: 0, zoom: 1 };
  return {
    getViewport: () => ({ ...viewport }),
    setViewport: vi.fn(async (next) => { viewport = { ...next }; }),
    getNodes: [],
    fitView: vi.fn(async () => {}),
    updateNodeData: vi.fn()
  };
}

async function until(condition, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const cameraAt = (flow, viewport) => () => {
  const last = flow.setViewport.mock.calls.at(-1)?.[0];
  return last?.x === viewport.x && last?.y === viewport.y && last?.zoom === viewport.zoom;
};

const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

async function mountCanvas() {
  // Animation frames arrive on the next turn of the event loop.
  vi.stubGlobal("requestAnimationFrame", (callback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", (handle) => clearTimeout(handle));
  // The page's motion setting: the camera sweeps unless a test says the person asked for less.
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const props = reactive({ active: true, sessionId: "s1", openProgramRequest: null });
  const architecture = ref(ARCHITECTURE);
  const canvas = shallowRef({
    clientWidth: 1000,
    clientHeight: 700,
    focus() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 700 })
  });
  let api;
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({
    setup() {
      api = useVibe64ArchitectureCanvas({ props, architecture, usageState: ref({ view: "map" }), canvas });
      return () => null;
    }
  });
  app.mount({});
  apps.push(app);
  const flow = fakeFlow();
  await api.initialize(flow);
  return { api, architecture, flow, props };
}

describe("the Map reader's navigation", () => {
  it("goes back one view at a time through a file, a Program and the map", async () => {
    const { api, flow } = await mountCanvas();
    expect(api.expandedSubsystemId.value).toBe("");

    await api.openFile({ path: "app/main.js" });
    expect(api.expandedSubsystemId.value).toBe("app");
    expect(api.fileRequest.value).toMatchObject({ path: "app/main.js", presentation: "interface" });
    expect(api.retainedFileRequest.value.path).toBe("app/main.js");

    await api.openProgram(CORE_PROGRAM);
    expect(api.expandedSubsystemId.value).toBe("core");
    expect(api.programId.value).toBe(CORE_PROGRAM);
    expect(api.currentProgram.value.id).toBe(CORE_PROGRAM);
    expect(api.fileRequest.value).toBeNull();
    // The file stays the one Back returns to.
    expect(api.retainedFileRequest.value.path).toBe("app/main.js");

    await api.previousView();
    expect(api.expandedSubsystemId.value).toBe("app");
    expect(api.programId.value).toBe("");
    expect(api.fileRequest.value.path).toBe("app/main.js");

    await api.previousView();
    expect(api.expandedSubsystemId.value).toBe("");
    expect(api.fileRequest.value).toBeNull();
    expect(api.programId.value).toBe("");
    // The camera is back where it was before the first file opened.
    expect(flow.setViewport).toHaveBeenLastCalledWith({ x: 0, y: 0, zoom: 1 }, { duration: 0 });
  });

  it("opens a Program's document as the Program, leaves subsystem documents alone and adds one view for one file", async () => {
    const { api } = await mountCanvas();
    await api.openFile({ path: "genesis/subsystems.md" });
    expect(api.expandedSubsystemId.value).toBe("");
    expect(api.fileRequest.value).toBeNull();

    await api.openFile({ path: "genesis/program/core.md" });
    expect(api.programId.value).toBe(CORE_PROGRAM);
    expect(api.expandedSubsystemId.value).toBe("core");

    await api.openFile({ path: "app/main.js" });
    expect(api.programId.value).toBe("");
    expect(api.fileRequest.value.path).toBe("app/main.js");
    // Asking for the file already open adds no view of its own.
    await api.openFile({ path: "app/main.js" });

    await api.previousView();
    expect(api.programId.value).toBe(CORE_PROGRAM);
    expect(api.expandedSubsystemId.value).toBe("core");
    expect(api.fileRequest.value).toBeNull();
    await api.previousView();
    expect(api.expandedSubsystemId.value).toBe("");
    expect(api.programId.value).toBe("");
  });

  it("follows a file's own symbol and view, and ignores another file's", async () => {
    const { api } = await mountCanvas();
    await api.openFile({ path: "app/main.js" });
    api.updateFileLocation({ path: "core/index.js", symbolId: "other", presentation: "steps", symbolPresentation: "x" });
    expect(api.fileRequest.value.symbolId).toBeUndefined();
    api.updateFileLocation({ path: "app/main.js", symbolId: "symbol:run", presentation: "steps", symbolPresentation: "pseudocode" });
    expect(api.fileRequest.value).toMatchObject({ path: "app/main.js", symbolId: "symbol:run", presentation: "steps", symbolPresentation: "pseudocode" });
    expect(api.retainedFileRequest.value.symbolId).toBe("symbol:run");
  });

  it("closes the reader entirely: file, Program, retained views and Back history", async () => {
    const { api } = await mountCanvas();
    await api.openFile({ path: "app/main.js" });
    await api.openProgram(CORE_PROGRAM);
    api.retainedOutline.value = { owner: { id: "core" } };

    await api.closeDetail();

    expect(api.expandedSubsystemId.value).toBe("");
    expect(api.fileRequest.value).toBeNull();
    expect(api.retainedFileRequest.value).toBeNull();
    expect(api.retainedOutline.value).toBeNull();
    expect(api.programId.value).toBe("");
    expect(api.retainedProgram.value).toBeUndefined();
    // No view is left to go back to: Back from here is the map.
    await api.previousView();
    expect(api.expandedSubsystemId.value).toBe("");
  });

  it("returns from a subsystem entered on the map to the map's camera, by Back", async () => {
    const { api, flow } = await mountCanvas();
    flow.setViewport({ x: 30, y: 40, zoom: 0.5 }, { duration: 0 });
    const subsystem = api.nodes.value.find((node) => node.id === "app");
    api.selectNode({ node: subsystem, event: { target: { closest: () => null } } });
    expect(api.expandedSubsystemId.value).toBe("app");
    // The reader is at its own magnification when Back is pressed.
    await flow.setViewport({ x: 10, y: 10, zoom: 1 }, { duration: 0 });

    await api.previousView();

    expect(api.expandedSubsystemId.value).toBe("");
    // The camera moves back out to the zoom the map had when the subsystem was entered, and arrives there.
    await until(() => flow.getViewport().zoom === 0.5, "the camera to return to the map's zoom");
  });

  it("goes back to the subsystem when a new snapshot no longer has the open Program", async () => {
    const { api, architecture, flow } = await mountCanvas();
    await api.openProgram(CORE_PROGRAM);
    await until(cameraAt(flow, READING_CAMERA), "the camera to reach the reading position");
    await flow.setViewport({ x: 500, y: 400, zoom: 2 }, { duration: 0 });
    const moves = flow.setViewport.mock.calls.length;

    architecture.value = { ...ARCHITECTURE, program: { modules: ARCHITECTURE.program.modules.filter((program) => program.id !== CORE_PROGRAM) } };
    await nextTick();

    expect(api.programId.value).toBe("");
    expect(api.fileRequest.value).toBeNull();
    expect(api.expandedSubsystemId.value).toBe("core");
    await until(() => flow.setViewport.mock.calls.length > moves && cameraAt(flow, READING_CAMERA)(), "the camera to return to the subsystem");
  });

  it("keeps the open Program when the new snapshot still has it", async () => {
    const { api, architecture } = await mountCanvas();
    await api.openProgram(CORE_PROGRAM);

    architecture.value = { ...ARCHITECTURE };
    await nextTick();
    await nextTick();

    expect(api.programId.value).toBe(CORE_PROGRAM);
    expect(api.expandedSubsystemId.value).toBe("core");
  });

  it("forgets the reader when the session changes", async () => {
    const { api, props } = await mountCanvas();
    await api.openFile({ path: "app/main.js" });
    await api.openProgram(CORE_PROGRAM);
    api.moveSubsystem("app", 1);
    expect(Object.keys(api.layoutPositions.value)).toEqual(["app"]);

    props.sessionId = "s2";
    await nextTick();

    expect(api.expandedSubsystemId.value).toBe("");
    expect(api.fileRequest.value).toBeNull();
    expect(api.retainedFileRequest.value).toBeNull();
    expect(api.programId.value).toBe("");
    expect(api.layoutPositions.value).toEqual({});
  });
});

describe("the Map's arrangement", () => {
  it("remembers where a subsystem was dragged, and moves one by 32 px a key press", async () => {
    const { api } = await mountCanvas();
    const positionOf = () => api.nodes.value.find((node) => node.id === "app").position;
    const start = { ...positionOf() };

    api.startDrag();
    api.rearrangeSubsystem({ node: { ...api.nodes.value.find((node) => node.id === "app"), position: { x: start.x + 10, y: start.y } } });
    await nextTick();
    expect(api.layoutPositions.value.app).toEqual({ x: start.x + 10, y: start.y });
    expect(positionOf()).toEqual({ x: start.x + 10, y: start.y });

    api.moveSubsystem("app", 1);
    await nextTick();
    expect(positionOf()).toEqual({ x: start.x + 42, y: start.y });
    api.moveSubsystem("app", -1);
    await nextTick();
    expect(positionOf()).toEqual({ x: start.x + 10, y: start.y });
  });
});

describe("keys and reduced motion", () => {
  // A focused node as the DOM names it: the element is its own target, and a control inside it finds it as an ancestor.
  const nodeElement = (id) => {
    const element = { dataset: { id } };
    element.closest = (selector) => (selector === ".vue-flow__node" ? element : null);
    return element;
  };
  const press = (key, target) => ({ key, target, preventDefault: vi.fn() });

  it("opens a focused subsystem on Enter or Space like a click, and leaves a control inside it alone", async () => {
    const { api } = await mountCanvas();
    const element = nodeElement("app");
    api.selectNodeFromKeyboard(press("Tab", element));
    api.selectNodeFromKeyboard(press("Enter", { closest: () => element }));
    expect(api.expandedSubsystemId.value).toBe("");

    const enter = press("Enter", element);
    api.selectNodeFromKeyboard(enter);
    expect(api.expandedSubsystemId.value).toBe("app");
    expect(enter.preventDefault).toHaveBeenCalled();

    const other = await mountCanvas();
    other.api.selectNodeFromKeyboard(press(" ", nodeElement("core")));
    expect(other.api.expandedSubsystemId.value).toBe("core");
  });

  it("moves the camera in one step when the person asked for less motion", async () => {
    const { api, flow } = await mountCanvas();
    vi.stubGlobal("matchMedia", (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }));
    await api.openFile({ path: "app/main.js" });
    // The reading position is reached when the call returns, with no frames in between.
    expect(cameraAt(flow, READING_CAMERA)()).toBe(true);
  });

  it("sweeps the camera there over several frames otherwise", async () => {
    const { api, flow } = await mountCanvas();
    await api.openFile({ path: "app/main.js" });
    expect(cameraAt(flow, READING_CAMERA)()).toBe(false);
    await until(cameraAt(flow, READING_CAMERA), "the camera to reach the reading position");
  });
});
