// What the Colleague avatar shows, as rendered: which artwork the chooser gives, which mouth each speech pose draws,
// the resting mouth of a still face, and the expressions the active faces cycle through. The artwork's own markup
// (coordinates, colours, imports) is no part of it: tests/server/voiceAvatarArtwork.unit.test.js keeps only the rules
// no render shows (each gesture and expression has its style).
import path from "node:path";
import { createRenderer, nextTick, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { compileClientRender } from "./helpers/compiledComponent.js";
import MercAvatar from "../../packages/vibe64-voice/src/client/MercAvatar.vue";
import MercIllustratedAvatar from "../../packages/vibe64-voice/src/client/MercIllustratedAvatar.vue";
import MercBlueMangaIllustratedAvatar from "../../packages/vibe64-voice/src/client/MercBlueMangaIllustratedAvatar.vue";

// The real template of each component, compiled as the app compiles it.
for (const [component, file] of [
  [MercAvatar, "MercAvatar.vue"], [MercIllustratedAvatar, "MercIllustratedAvatar.vue"],
  [MercBlueMangaIllustratedAvatar, "MercBlueMangaIllustratedAvatar.vue"]
]) {
  compileClientRender(component, path.resolve("packages/vibe64-voice/src/client", file), file);
}

let app;
const node = (tag) => ({ tag, props: {}, children: [], parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => ({ ...node("#text"), text }),
  createComment: (text) => ({ ...node("#comment"), text }),
  setText(target, text) { target.text = text; },
  setElementText(target, text) { target.text = text; },
  insert(child, parent, anchor) {
    child.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, child);
  },
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  parentNode: (child) => child.parent,
  nextSibling: (child) => (child.parent ? child.parent.children[child.parent.children.indexOf(child) + 1] || null : null),
  patchProp(target, key, previous, next) { target.props[key] = next; }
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
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(component, props) {
  const root = node("root");
  app = renderer.createApp(component, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(root);
  await nextTick();
  return root.children[0];
}

const classOf = (element) => String(element.props.class || "");
const descendants = (element) => element.children.flatMap((child) => [child, ...descendants(child)]);
// The drawn mouth: the class and shape of everything inside its group, in order.
const mouthOf = (face) => {
  const [mouth] = descendants(face).filter((element) => classOf(element).split(" ").includes("merc-avatar__mouth"));
  return JSON.stringify(descendants(mouth).map(({ tag, props }) => [tag, props]));
};

it("the avatar chooser gives Merc for 'merc' and Yu for anything else, and passes the face's state through", async () => {
  expect((await render(MercAvatar, { avatar: "merc" })).props["aria-label"]).toBe("Illustrated AI avatar of Merc");
  app.unmount();
  expect((await render(MercAvatar, {})).props["aria-label"]).toBe("Illustrated blue-haired manga AI avatar of Yu");
  app.unmount();
  const speaking = await render(MercAvatar, { avatar: "yu", state: "speaking", mouthLevel: 0.5, mouthPose: "open" });
  expect(classOf(speaking)).toContain("merc-avatar--speaking");
  expect(classOf(speaking)).toContain("merc-avatar--mouth-open");
});

for (const [name, component] of [["Merc", MercIllustratedAvatar], ["Yu", MercBlueMangaIllustratedAvatar]]) {
  it(`${name} draws a different mouth for each speech pose, and a closed one when quiet`, async () => {
    const mouths = new Map();
    for (const pose of ["open", "round", "small", "wide"]) {
      const face = await render(component, { state: "speaking", mouthLevel: 0.6, mouthPose: pose });
      expect(classOf(face)).toContain(`merc-avatar--mouth-${pose}`);
      mouths.set(pose, mouthOf(face));
      app.unmount();
    }
    const quiet = await render(component, { state: "speaking", mouthLevel: 0.01, mouthPose: "open" });
    expect(classOf(quiet)).toContain("merc-avatar--mouth-closed");
    mouths.set("closed", mouthOf(quiet));
    expect(new Set(mouths.values()).size, JSON.stringify([...mouths])).toBe(mouths.size);
  });
}

it("Yu's still face rests in a soft smile, and a thinking face draws another mouth", async () => {
  const still = await render(MercBlueMangaIllustratedAvatar, { state: "idle", still: true });
  expect(classOf(still)).toContain("merc-avatar--mouth-soft-smile");
  expect(classOf(still)).toContain("merc-avatar--still");
  const rest = mouthOf(still);
  app.unmount();
  // The first thinking expression is a random one, and "idea" keeps the soft smile: one draw in six was that one. The
  // first of them, looking up to the left, draws the thoughtful mouth.
  vi.spyOn(Math, "random").mockReturnValue(0);
  const thinking = await render(MercBlueMangaIllustratedAvatar, { state: "thinking" });
  expect(classOf(thinking)).toContain("merc-avatar--thinking-look-up-left");
  expect(classOf(thinking)).toContain("merc-avatar--mouth-thoughtful");
  expect(mouthOf(thinking)).not.toBe(rest);
});

for (const [name, component] of [["Merc", MercIllustratedAvatar], ["Yu", MercBlueMangaIllustratedAvatar]]) {
  for (const state of ["listening", "pre-thinking", "thinking"]) {
    it(`${name} shows a series of different ${state} expressions while it is ${state}`, async () => {
      const seen = new Set();
      const face = await render(component, { state });
      for (let step = 0; step < 24; step += 1) {
        const match = classOf(face).match(new RegExp(`merc-avatar--${state}-([a-z-]+)`, "u"));
        if (match) seen.add(match[1]);
        await vi.advanceTimersByTimeAsync(1_000);
        await nextTick();
      }
      expect(seen.size, [...seen].join(",")).toBeGreaterThanOrEqual(3);
      expect(classOf(face)).toContain(`merc-avatar--${state}`);
    });
  }
}

it("each artwork draws its own hair, and only Yu has the star-lit eyes and the hood", async () => {
  const classesOf = async (component) => {
    const face = await render(component, { state: "idle", still: true });
    const classes = new Set([classOf(face), ...descendants(face).map(classOf)].flatMap((value) => value.split(" ")));
    app.unmount();
    return classes;
  };
  const illustrated = await classesOf(MercIllustratedAvatar);
  const yu = await classesOf(MercBlueMangaIllustratedAvatar);
  for (const name of ["merc-avatar__hair--back", "merc-avatar__hair--fringe", "merc-avatar__hair-lock"]) expect(illustrated.has(name), name).toBe(true);
  for (const name of ["merc-avatar--blond-girl", "merc-avatar__hair--crown-spikes", "merc-avatar__hair--temples", "merc-avatar__eye-star", "merc-avatar__hood"]) {
    expect(yu.has(name), name).toBe(true);
    expect(illustrated.has(name), `the illustrated avatar has no ${name}`).toBe(false);
  }
});
