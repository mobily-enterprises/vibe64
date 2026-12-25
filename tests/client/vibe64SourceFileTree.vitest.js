import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToString } from "@vue/server-renderer";
import { createSSRApp, defineComponent, h } from "vue";
import { describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("i") }));
vi.mock("vuetify/components/VMenu", () => ({ VMenu: passthroughComponent("div") }));
vi.mock("vuetify/components/VList", () => ({
  VList: passthroughComponent("div"),
  VListItem: passthroughComponent("div")
}));

import Vibe64SourceFileTree from "../../src/components/studio/vibe64-session/Vibe64SourceFileTree.vue";
import { compileClientRender } from "./helpers/compiledComponent.js";

const treePath = fileURLToPath(new URL(
  "../../src/components/studio/vibe64-session/Vibe64SourceFileTree.vue",
  import.meta.url
));
compileClientRender(Vibe64SourceFileTree, treePath, "source-file-tree-test");

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, [slots.activator?.({ props: {} }), slots.default?.()]);
    }
  });
}

function renderTree(props = {}) {
  const app = createSSRApp(Vibe64SourceFileTree, {
    node: {
      children: [
        { name: "src", path: "src", type: "directory" },
        { name: "app.js", path: "app.js", type: "file" }
      ],
      path: ""
    },
    ...props
  });
  return renderToString(app);
}

describe("source file tree actions", () => {
  it("offers file actions outside a lesson", async () => {
    const html = await renderTree();

    expect(html).toContain('title="Star file"');
    expect(html).toContain('title="Download file"');
    expect(html).toContain('title="New file here"');
    expect(html).toContain('title="Copy path"');
  });

  it("has no lesson-only restriction: a lesson's Files tab offers the same file actions", async () => {
    const html = await renderTree({ lessonScoped: true });

    expect(html).toContain('title="Star file"');
    expect(html).toContain('title="Download file"');
    expect(html).toContain('title="New file here"');
    expect(html).toContain('title="Copy path"');
  });

  it("offers Move or copy for every item and Upload here for folders only where Files asks for it", async () => {
    const plain = await renderTree();
    expect(plain).not.toContain('title="Move or copy…"');
    expect(plain).not.toContain('title="Upload here"');
    const html = await renderTree({ filesActions: true });
    expect(html.match(/title="Move or copy…"/gu)).toHaveLength(2);
    expect(html.match(/title="Upload here"/gu)).toHaveLength(1);
  });

  it("offers the directory's own page size for the next batch", async () => {
    const children = [{ name: "a.js", path: "a.js", type: "file" }, { name: "b.js", path: "b.js", type: "file" }];
    const page = (limit, total) => renderTree({ node: { children, hasMore: true, limit, path: "", total } });

    expect(await page(30, 100)).toContain("Load 30 more");
    expect(await page(30, 12)).toContain("Load 10 more");
  });

  // A folder's open or closed state was only the chevron's rotation, which a screen reader never hears.
  it("tells assistive technology whether a folder is open, and says nothing for a file or a folder with nothing in it", async () => {
    const node = { children: [
      { name: "src", path: "src", type: "directory" },
      { name: "empty", path: "empty", type: "directory", loaded: true, children: [] },
      { name: "app.js", path: "app.js", type: "file" }
    ], path: "" };
    const buttons = (html) => Object.fromEntries([...html.matchAll(/<button[^>]*title="([^"]*)"[^>]*>/gu)]
      .map(([tag, title]) => [title, tag.match(/aria-expanded="([^"]*)"/u)?.[1] ?? null]));
    expect(buttons(await renderTree({ node }))).toMatchObject({ src: "false", empty: null, "app.js": null });
    expect(buttons(await renderTree({ node, expandedPaths: ["src"] }))).toMatchObject({ src: "true", empty: null, "app.js": null });
  });

  it("makes rows and the actions button 3rem tall on touch screens", () => {
    const style = readFileSync(treePath, "utf8").match(/<style[^>]*>([\s\S]*)<\/style>/u)[1];
    const coarse = style.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/u)?.[1] || "";
    expect(coarse).toMatch(/\.vibe64-source-tree__button \{\s*min-height: 3rem;/u);
    expect(coarse).toMatch(/\.vibe64-source-tree__menu-button \{[^}]*min-block-size: 3rem;[^}]*min-inline-size: 3rem;/u);
  });
});
