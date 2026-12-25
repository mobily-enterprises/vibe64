import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "@vue/compiler-sfc";
import { defineComponent, h, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Diff from "../../src/components/studio/repository/Vibe64RepositoryDiff.vue";
import FileBrowser from "../../src/components/studio/repository/Vibe64RepositoryFileBrowser.vue";
import VersionDialog from "../../src/components/studio/repository/Vibe64RepositoryVersionDialog.vue";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const diffPath = path.resolve("src/components/studio/repository/Vibe64RepositoryDiff.vue");
const browserPath = path.resolve("src/components/studio/repository/Vibe64RepositoryFileBrowser.vue");
const versionPath = path.resolve("src/components/studio/repository/Vibe64RepositoryVersionDialog.vue");
compileClientRender(Diff, diffPath, "repository-quality-diff");
compileClientRender(FileBrowser, browserPath, "repository-quality-browser");
compileClientRender(VersionDialog, versionPath, "repository-quality-version");

const apps = [];
beforeEach(() => {
  vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => {} } });
});
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

// A Vuetify widget as the plain element it draws, named by `data-widget` so a test finds it.
function widget(tag, name) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, { ...attrs, "data-widget": name }, slots.default?.())
  });
}

function mount(Component, props) {
  const app = createTreeRenderer().createApp(Component, props);
  for (const [name, tag] of [["VAlert", "div"], ["VBtn", "button"], ["VCard", "div"], ["VCardText", "div"], ["VCardTitle", "div"],
    ["VChip", "span"], ["VDialog", "div"], ["VDivider", "hr"], ["VIcon", "span"], ["VProgressLinear", "div"]]) {
    app.component(name, widget(tag, name));
  }
  app.provide(ssrContextKey, { modules: new Set() });
  const root = { children: [], props: {}, tag: "root" };
  app.mount(root);
  apps.push(app);
  return { find: (matches) => allNodes(root).filter((node) => node.tag && matches(node)), root };
}

function styleOf(file) {
  return parse(readFileSync(file, "utf8"), { filename: file }).descriptor.styles.map((block) => block.content).join("\n");
}

describe("an empty difference", () => {
  it("tells a person who chose a file that it has nothing to show as text, and one who chose none to choose", () => {
    const chosen = textOf(mount(Diff, { payload: { diff: "" } }).root);
    expect(chosen).toContain("There are no line-by-line changes to show for this file.");
    expect(chosen).not.toContain("Choose a changed file");
    expect(textOf(mount(Diff, { payload: null }).root)).toContain("Choose a changed file to see exactly what changed.");
    expect(textOf(mount(Diff, { loading: true, payload: { diff: "" } }).root)).not.toContain("no line-by-line changes");
  });
});

describe("the changed-file browser", () => {
  const files = [{ path: "src/app.js", status: "M", added: 1, deleted: 0 }];

  it("names its detail pane by the file it shows and is no second main landmark", () => {
    const view = mount(FileBrowser, { files, selectedPath: "src/app.js" });
    expect(view.find((node) => node.tag === "main")).toEqual([]);
    const [pane] = view.find((node) => node.tag === "section" && node.props.class?.includes?.("vibe64-repository-file-browser__detail"));
    const [title] = view.find((node) => node.tag === "h2");
    expect(textOf(title)).toBe("src/app.js");
    expect(title.props.id).toBeTruthy();
    expect(pane.props["aria-labelledby"]).toBe(title.props.id);
  });

  it("shows keyboard focus as a ring and the open file as more than the hover tint", () => {
    const style = styleOf(browserPath).replace(/\/\*[\s\S]*?\*\//gu, "");
    // Every rule whose selector list names the selector, its declarations joined.
    const declarationsFor = (selector) => [...style.matchAll(/([^{}]+)\{([^}]*)\}/gu)]
      .filter(([, selectors]) => selectors.split(",").some((entry) => entry.trim() === selector))
      .map(([, , body]) => body).join("\n");
    const focus = declarationsFor(".vibe64-repository-file-browser__file:focus-visible");
    expect(focus).toContain("outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary))");
    expect(focus).not.toMatch(/outline:\s*none/u);
    expect(declarationsFor(".vibe64-repository-file-browser__file--active")).toContain(
      "border-inline-start-color: rgb(var(--v-theme-primary))"
    );
  });
});

describe("the saved version dialog", () => {
  it("is named by the version it shows", () => {
    const view = mount(VersionDialog, {
      open: true,
      selectedVersion: { message: "Add the cart", author: "Ada", committedAt: "2026-12-01T10:00:00Z", shortCommit: "abc1234" },
      versionDiff: { error: "", loading: false, payload: null },
      versionFiles: { error: "", loading: false, payload: null }
    });
    const [dialog] = view.find((node) => node.props["data-widget"] === "VDialog");
    const [title] = view.find((node) => node.tag === "h2");
    expect(textOf(title)).toBe("Add the cart");
    expect(title.props.id).toBeTruthy();
    expect(dialog.props["aria-labelledby"]).toBe(title.props.id);
  });
});
