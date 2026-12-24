import { afterEach, describe, expect, it, vi } from "vitest";
import { createRenderer, defineComponent, nextTick, ref } from "vue";
import { useVibe64TerminalWindow } from "../../src/composables/useVibe64TerminalWindow.js";

async function flush() { for (let i = 0; i < 8; i += 1) await nextTick(); }

/** A renderer whose nodes are plain objects: the window reads only the panel a test gives it. */
const renderer = createRenderer({
  createComment: () => ({ children: [] }), createElement: () => ({ children: [] }), createText: () => ({ children: [] }),
  insert(child, parent) { child.parent = parent; parent.children.push(child); },
  nextSibling: () => null, parentNode: (node) => node.parent || null, patchProp() {},
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  setElementText() {}, setText() {}
});

/** A 1000 by 800 viewport with its own local storage and event listeners. */
function fakeWindow(saved = {}) {
  const stored = new Map(Object.entries(saved).map(([key, value]) => [key, JSON.stringify(value)]));
  const listeners = new Map();
  const browser = {
    innerHeight: 800,
    innerWidth: 1000,
    localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) || []), listener]),
    removeEventListener: (type, listener) => listeners.set(type, (listeners.get(type) || []).filter((it) => it !== listener)),
    dispatch: (type, event = {}) => { for (const listener of listeners.get(type) || []) listener(event); },
    listening: (type) => (listeners.get(type) || []).length,
    saved: (key) => (stored.has(key) ? JSON.parse(stored.get(key)) : undefined)
  };
  vi.stubGlobal("window", browser);
  return browser;
}

const mountedApps = new Set();
function mountWindow({ active = true, storageKey = "terminal-window" } = {}) {
  const activeRef = ref(active);
  let floating;
  const Host = defineComponent({
    setup() {
      floating = useVibe64TerminalWindow({ active: activeRef, storageKey: ref(storageKey) });
      floating.panel.value = { offsetHeight: 300, offsetWidth: 400 };
      return () => null;
    }
  });
  const app = renderer.createApp(Host);
  app.mount({ children: [] });
  // A test that failed before its own unmount is still released by afterEach.
  const unmount = app.unmount.bind(app);
  app.unmount = () => { mountedApps.delete(app); unmount(); };
  mountedApps.add(app);
  return { active: activeRef, app, floating };
}

function pointer(pointerId, clientX, clientY, extra = {}) {
  return { button: 0, clientX, clientY, pointerId, preventDefault: vi.fn(), ...extra };
}

describe("the floating terminal window", () => {
  afterEach(() => {
    for (const app of [...mountedApps]) app.unmount();
    vi.unstubAllGlobals();
  });

  it("centres itself when it first opens and remembers the place, but only while it shows", async () => {
    const browser = fakeWindow();
    const { active, app, floating } = mountWindow({ active: false });
    await flush();
    expect(browser.saved("terminal-window")).toBeUndefined();
    expect(browser.listening("resize")).toBe(0);
    active.value = true;
    await flush();
    expect(floating.style.value).toEqual({ left: "300px", top: "250px" });
    expect(browser.saved("terminal-window")).toEqual({ height: 300, left: 300, top: 250, width: 400 });
    expect(browser.listening("resize")).toBe(1);
    app.unmount();
    expect(browser.listening("resize")).toBe(0);
  });

  it("restores a remembered place and size, kept inside the viewport", async () => {
    fakeWindow({ "terminal-window": { height: 300, left: 5000, top: -50, width: 400 } });
    const { app, floating } = mountWindow();
    await flush();
    expect(floating.style.value).toEqual({ height: "300px", left: "588px", top: "12px", width: "400px" });
    app.unmount();
  });

  it("centres itself when the remembered state is not a place", async () => {
    const browser = fakeWindow({ "terminal-window": [1, 2] });
    const { app, floating } = mountWindow();
    await flush();
    expect(floating.style.value).toEqual({ left: "300px", top: "250px" });
    expect(browser.saved("terminal-window")).toEqual({ height: 300, left: 300, top: 250, width: 400 });
    app.unmount();
  });

  it("moves with its header's drag, stays inside the viewport and saves where it was dropped", async () => {
    const browser = fakeWindow();
    const { app, floating } = mountWindow();
    await flush();
    const header = { setPointerCapture: vi.fn() };
    const press = pointer(7, 100, 100, { currentTarget: header });
    floating.startDrag(press);
    expect(press.preventDefault).toHaveBeenCalled();
    expect(header.setPointerCapture).toHaveBeenCalledWith(7);
    browser.dispatch("pointermove", pointer(8, 900, 900));
    expect(floating.style.value).toEqual({ left: "300px", top: "250px" });
    browser.dispatch("pointermove", pointer(7, 150, 120));
    expect(floating.style.value).toEqual({ left: "350px", top: "270px" });
    expect(browser.saved("terminal-window")).toMatchObject({ left: 300, top: 250 });
    browser.dispatch("pointermove", pointer(7, 2000, 2000));
    expect(floating.style.value).toEqual({ left: "588px", top: "488px" });
    browser.dispatch("pointerup", pointer(7, 2000, 2000));
    expect(browser.saved("terminal-window")).toMatchObject({ left: 588, top: 488 });
    expect(browser.listening("pointermove")).toBe(0);
    floating.startDrag(pointer(9, 0, 0, { button: 2, currentTarget: header }));
    expect(browser.listening("pointermove")).toBe(0);
    app.unmount();
  });

  it("moves back inside a viewport that shrinks", async () => {
    const browser = fakeWindow({ "terminal-window": { height: 300, left: 580, top: 480, width: 400 } });
    const { app, floating } = mountWindow();
    await flush();
    expect(floating.style.value).toMatchObject({ left: "580px", top: "480px" });
    browser.innerWidth = 600;
    browser.innerHeight = 500;
    browser.dispatch("resize");
    expect(floating.style.value).toMatchObject({ left: "188px", top: "188px" });
    expect(browser.saved("terminal-window")).toMatchObject({ left: 188, top: 188 });
    app.unmount();
  });
});
