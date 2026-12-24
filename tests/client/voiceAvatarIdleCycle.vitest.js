// 7 Dec 2026: an idle session page restyled about four times a second for each face: the timed blinks, gestures and
// idle smiles changed the avatar's classes and mouth. While idle the face's life is now CSS's own cycle on its
// layers, so the page is written to only when the face's state changes; the active faces keep their timed expressions.
import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { createRenderer, nextTick, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MercIllustratedAvatar from "../../packages/vibe64-voice/src/client/MercIllustratedAvatar.vue";
import MercBlueMangaIllustratedAvatar from "../../packages/vibe64-voice/src/client/MercBlueMangaIllustratedAvatar.vue";

// The real template of each artwork, compiled as the app compiles it.
for (const [component, file] of [[MercIllustratedAvatar, "MercIllustratedAvatar.vue"], [MercBlueMangaIllustratedAvatar, "MercBlueMangaIllustratedAvatar.vue"]]) {
  const filename = path.resolve("packages/vibe64-voice/src/client", file);
  const { descriptor } = parse(fs.readFileSync(filename, "utf8"), { filename });
  const script = compileScript(descriptor, { id: file });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: script.bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

let app;
let writes = 0;
const node = (tag) => ({ tag, props: {}, children: [], parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => ({ ...node("#text"), text }),
  createComment: (text) => ({ ...node("#comment"), text }),
  setText(target, text) { writes += 1; target.text = text; },
  setElementText(target, text) { writes += 1; target.text = text; },
  insert(child, parent, anchor) {
    writes += 1;
    child.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, child);
  },
  remove(child) { writes += 1; child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  parentNode: (child) => child.parent,
  nextSibling: (child) => (child.parent ? child.parent.children[child.parent.children.indexOf(child) + 1] || null : null),
  patchProp(target, key, previous, next) { writes += 1; target.props[key] = next; }
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(globalThis.window || {}, {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (id) => clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  }));
});
afterEach(() => {
  app?.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function writesOver(component, props, ms) {
  const root = node("root");
  app = renderer.createApp(component, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(root);
  await vi.advanceTimersByTimeAsync(3_000);
  await nextTick();
  writes = 0;
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
  return { writes, rootClass: String(root.children[0].props.class || "") };
}

for (const [name, component] of [["Merc", MercIllustratedAvatar], ["Yu", MercBlueMangaIllustratedAvatar]]) {
  it(`${name} idle writes nothing to the page while it blinks, glances and smiles in CSS`, async () => {
    const idle = await writesOver(component, { state: "idle" }, 30_000);
    expect(idle.writes).toBe(0);
    expect(idle.rootClass).toContain("merc-avatar--idle-cycle");
  });

  it(`${name} thinking keeps its timed expressions, and a still face holds one pose`, async () => {
    expect((await writesOver(component, { state: "thinking" }, 10_000)).writes).toBeGreaterThan(0);
    app.unmount();
    const still = await writesOver(component, { state: "idle", still: true }, 30_000);
    expect(still.rootClass).not.toContain("merc-avatar--idle-cycle");
    expect(still.writes).toBe(0);
  });
}

// What a screen reader announces for each artwork, as rendered: the name the avatar chooser gives it.
for (const [name, component, label] of [
  ["Merc", MercIllustratedAvatar, "Illustrated AI avatar of Merc"],
  ["Yu", MercBlueMangaIllustratedAvatar, "Illustrated blue-haired manga AI avatar of Yu"]
]) {
  it(`${name}'s image is announced by its own name`, () => {
    const root = node("root");
    app = renderer.createApp(component, { state: "idle" });
    app.provide(ssrContextKey, { modules: new Set() });
    app.mount(root);
    const { role, "aria-label": announced } = root.children[0].props;
    expect([role, announced]).toEqual(["img", label]);
  });
}
