import { afterEach, describe, expect, it, vi } from "vitest";
import { computed, createRenderer, defineComponent, markRaw, nextTick, ref } from "vue";
import { useVibe64TerminalMobileTakeover } from "../../src/composables/useVibe64TerminalMobileTakeover.js";

async function flush() { for (let i = 0; i < 8; i += 1) await nextTick(); }

/** A renderer whose nodes are plain objects: the takeover reads only the elements a test gives it. */
const renderer = createRenderer({
  createComment: () => ({ children: [] }), createElement: () => ({ children: [] }), createText: () => ({ children: [] }),
  insert(child, parent) { child.parent = parent; parent.children.push(child); },
  nextSibling: () => null, parentNode: (node) => node.parent || null, patchProp() {},
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  setElementText() {}, setText() {}
});

function fakePage({ narrow = true } = {}) {
  const page = { activeElement: null };
  function element(name, { inert = false, attributes = {} } = {}) {
    const node = {
      name, inert, isConnected: true, kids: [],
      contains(other) { return other === node || node.kids.some((kid) => kid.contains(other)); },
      focus: vi.fn(() => { page.activeElement = node; }),
      getAttribute: (key) => attributes[key] ?? null,
      querySelectorAll: () => node.kids.flatMap((kid) => [kid, ...kid.querySelectorAll()])
    };
    return node;
  }
  const opener = element("opener");
  const header = element("header");
  const main = element("main");
  const banner = element("banner", { inert: true });
  const toggle = element("toggle");
  const hidden = element("hidden", { attributes: { "aria-hidden": "true" } });
  const close = element("close");
  const root = element("root");
  root.kids.push(toggle, hidden, close);
  main.kids.push(opener);
  const body = { style: { overflow: "auto" }, children: [header, main, banner, root] };
  page.body = body;
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", {
    matchMedia: (query) => ({ matches: narrow && query === "(max-width: 720px)", addEventListener() {}, removeEventListener() {} })
  });
  return { page, opener, header, main, banner, toggle, close, root };
}

const mountedApps = new Set();
function mountTakeover(dom, { collapsible = true } = {}) {
  const expanded = ref(false);
  let takeover;
  const Host = defineComponent({
    setup() {
      takeover = useVibe64TerminalMobileTakeover({
        props: { collapsible, mobileTakeover: true },
        surfaceExpanded: computed(() => expanded.value),
        requestToggle: () => { expanded.value = !expanded.value; }
      });
      // Template refs hold component instances, which Vue never wraps in a reactive proxy.
      takeover.takeoverRoot.value = markRaw({ $el: dom.root });
      takeover.expansionToggle.value = markRaw({ $el: dom.toggle });
      return () => null;
    }
  });
  const app = renderer.createApp(Host);
  app.mount({ children: [] });
  // A test that failed before its own unmount is still released by afterEach.
  const unmount = app.unmount.bind(app);
  app.unmount = () => { mountedApps.delete(app); unmount(); };
  mountedApps.add(app);
  return { app, expanded, takeover };
}

function keydown(key, shiftKey = false) {
  return { key, shiftKey, preventDefault: vi.fn() };
}

describe("the terminal's mobile full-screen takeover", () => {
  afterEach(() => {
    for (const app of [...mountedApps]) app.unmount();
    vi.unstubAllGlobals();
  });

  it("makes the page behind inert and still, then restores it and focus on leaving", async () => {
    const dom = fakePage();
    const { app, expanded, takeover } = mountTakeover(dom);
    dom.opener.focus();
    takeover.toggleExpanded();
    await flush();
    expect(takeover.mobileTakeoverActive.value).toBe(true);
    expect([dom.header.inert, dom.main.inert, dom.banner.inert, dom.root.inert]).toEqual([true, true, true, false]);
    expect(document.body.style.overflow).toBe("hidden");
    expect(dom.page.activeElement).toBe(dom.toggle);

    const escape = keydown("Escape");
    takeover.handleTakeoverKeydown(escape);
    await flush();
    expect(escape.preventDefault).toHaveBeenCalled();
    expect(expanded.value).toBe(false);
    expect([dom.header.inert, dom.main.inert, dom.banner.inert]).toEqual([false, false, true]);
    expect(document.body.style.overflow).toBe("auto");
    expect(dom.page.activeElement).toBe(dom.opener);
    app.unmount();
  });

  it("keeps Tab inside the takeover, skipping what is hidden from assistive technology", async () => {
    const dom = fakePage();
    const { app, takeover } = mountTakeover(dom);
    takeover.toggleExpanded();
    await flush();
    dom.close.focus();
    const forward = keydown("Tab");
    takeover.handleTakeoverKeydown(forward);
    expect(forward.preventDefault).toHaveBeenCalled();
    expect(dom.page.activeElement).toBe(dom.toggle);
    const backward = keydown("Tab", true);
    takeover.handleTakeoverKeydown(backward);
    expect(backward.preventDefault).toHaveBeenCalled();
    expect(dom.page.activeElement).toBe(dom.close);
    const inside = keydown("Tab", true);
    takeover.handleTakeoverKeydown(inside);
    expect(inside.preventDefault).not.toHaveBeenCalled();
    app.unmount();
  });

  it("leaves the page alone on a wide screen and releases it without moving focus when unmounted", async () => {
    const wide = fakePage({ narrow: false });
    const first = mountTakeover(wide);
    first.takeover.toggleExpanded();
    await flush();
    expect(first.takeover.mobileTakeoverActive.value).toBe(false);
    expect(wide.header.inert).toBe(false);
    expect(document.body.style.overflow).toBe("auto");
    first.app.unmount();
    vi.unstubAllGlobals();

    const dom = fakePage();
    const { app, takeover } = mountTakeover(dom);
    dom.opener.focus();
    takeover.toggleExpanded();
    await flush();
    dom.close.focus();
    app.unmount();
    await flush();
    expect([dom.header.inert, dom.main.inert, dom.banner.inert]).toEqual([false, false, true]);
    expect(document.body.style.overflow).toBe("auto");
    expect(dom.page.activeElement).toBe(dom.close);
  });
});
