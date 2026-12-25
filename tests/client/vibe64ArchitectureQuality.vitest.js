// Architecture's cards, inspector and empty state in the states a person meets: one of something reads in the singular,
// a search counts and opens what it found, an empty file list says why and offers the way out, the empty map offers its
// one action and shows where a scan is, and the small controls keep a 44px target.
import { readFile } from "node:fs/promises";
import { createSSRApp, ref, shallowRef } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";
import { createVuetify } from "vuetify";
import { describe, expect, it, vi } from "vitest";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme as vibe64Theme } from "../../src/theme/index.js";

const fake = vi.hoisted(() => ({ graph: null }));
vi.mock("../../packages/vibe64-system-graph/src/client/usage/useVibe64UsageWeb.js", () => ({ useVibe64UsageWeb: () => ({}) }));
vi.mock("../../packages/vibe64-system-graph/src/client/composables/useVibe64SystemGraph.js", () => ({ useVibe64SystemGraph: () => fake.graph, SYSTEM_GRAPH_API_SUFFIX: "/vibe64/system-graph" }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: async () => ({}) }) }));
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api/app/demo${suffix}` }) }));
// The file tree is its own component with its own tests; here only whether the inspector has files to show matters.
vi.mock("../../packages/vibe64-system-graph/src/client/components/Vibe64SubsystemTreeBranch.vue", () => ({ default: { name: "Vibe64SubsystemTreeBranch", props: ["items", "folderState", "searching", "selectedId"], render: () => null } }));
// A card's handles belong to a Vue Flow node; these cards are drawn on their own.
vi.mock("@vue-flow/core", async (importOriginal) => ({ ...await importOriginal(), Handle: { render: () => null } }));

import Vibe64ArchitecturePageNode from "../../packages/vibe64-system-graph/src/client/components/Vibe64ArchitecturePageNode.vue";
import Vibe64SubsystemInspector from "../../packages/vibe64-system-graph/src/client/components/Vibe64SubsystemInspector.vue";
import Vibe64UiStoryboardView from "../../packages/vibe64-system-graph/src/client/components/Vibe64UiStoryboardView.vue";

const components = new URL("../../packages/vibe64-system-graph/src/client/components/", import.meta.url);
const vuetify = () => createVuetify({ ...createMaterialVuetifyOptions(vibe64Theme), ssr: true });
const plain = (html) => html.replace(/<!--[\s\S]*?-->/gu, "").replace(/ data-v-[0-9a-f]+/gu, "");

async function renderPage(data) {
  const app = createSSRApp(Vibe64ArchitecturePageNode, { data: { kind: "Page", surface: "Web", title: "Sessions", identities: [], file: "src/Sessions.vue", ...data } });
  return plain(await renderToString(app));
}

describe("a page card", () => {
  it("counts one unresolved call in the singular", async () => {
    expect(await renderPage({ unresolvedCalls: 1 })).toContain("1 unresolved call<");
    expect(await renderPage({ unresolvedCalls: 2 })).toContain("2 unresolved calls<");
  });
});

// An inspector as it first paints, with its two search boxes already holding what the person typed: the component's own
// setup runs, then its search refs are set before anything is drawn.
async function renderInspector(outline, { query = "", symbolQuery = "" } = {}) {
  const searched = {
    ...Vibe64SubsystemInspector,
    setup(props, context) {
      const bindings = Vibe64SubsystemInspector.setup(props, context);
      bindings.query.value = query;
      bindings.symbolQuery.value = symbolQuery;
      return bindings;
    }
  };
  const app = createSSRApp(searched, { outline, embedded: true });
  app.use(vuetify());
  return plain(await renderToString(app));
}

const declaration = (name) => ({ name, kind: "function", source: { path: `engine/${name}.js`, symbolId: `s:${name}`, line: 1 } });
const exportsOutline = (extra = {}) => ({
  owner: { id: "directory:engine", title: "Engine", root: "engine", description: "Runs it." }, files: [], programs: [], programStatus: "valid", dependencyCoverage: "complete",
  operations: [], publicEntries: [], publicSymbols: [], boundarySymbols: [], observedSymbols: [], tree: [], exportCount: 14,
  availableSymbols: [...Array.from({ length: 13 }, (_, index) => declaration(`helper${index}`)), declaration("needle")], ...extra
});

describe("the inspector's signature search", () => {
  it("counts what the search found and opens the group that holds it", async () => {
    const before = await renderInspector(exportsOutline());
    expect(before).toMatch(/<details(?![^>]*\sopen)[^>]*><summary[^>]*>Other available exports · 14</u);
    const found = await renderInspector(exportsOutline(), { symbolQuery: "needle" });
    expect(found).toMatch(/<details[^>]*\sopen[^>]*><summary[^>]*>Other available exports · 1</u);
    expect(found).toContain("needle");
    expect(found).not.toContain("helper0");
  });

  it("says once that nothing matches, instead of inside groups that never open", async () => {
    const none = await renderInspector(exportsOutline(), { symbolQuery: "zzz" });
    expect(none.match(/No declarations match this search\./gu)).toHaveLength(1);
    expect(none).not.toContain("Other available exports");
  });
});

describe("the inspector's file list", () => {
  it("says a subsystem has no files when nothing was searched for", async () => {
    const html = await renderInspector(exportsOutline({ availableSymbols: [] }));
    expect(html).toContain("No files are recorded for this subsystem.");
    expect(html).not.toContain("No files match this search.");
    expect(html).not.toContain("Clear search");
  });

  it("says a search matched nothing and offers to clear it", async () => {
    const file = { id: "file:a", path: "engine/a.js", sourceLines: 3 };
    const outline = exportsOutline({ availableSymbols: [], files: [file], tree: [{ kind: "file", id: file.id, name: "a.js", file, reasons: [], volume: 1 }] });
    const html = await renderInspector(outline, { query: "zzz" });
    expect(html).toContain("No files match this search.");
    expect(html).not.toContain("No files are recorded");
    expect(html).toMatch(/<button[^>]*>Clear search<\/button>/u);
    // With no search the file is listed and nothing is said to be missing.
    const listed = await renderInspector(outline);
    expect(listed).not.toContain("No files match this search.");
    expect(listed).not.toContain("No files are recorded");
  });
});

async function renderMap(graph) {
  fake.graph = { architecture: shallowRef(null), error: ref(""), loading: ref(false), refreshing: ref(false), refreshProgress: ref(null), refreshOutput: ref(""),
    refresh: vi.fn(), reload: vi.fn(), cancelRefresh: vi.fn(), ...graph };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:pathMatch(.*)*", component: { render: () => null } }] });
  await router.push("/app/demo/dashboard/system");
  await router.isReady();
  const app = createSSRApp(Vibe64UiStoryboardView, { sessionId: "s1" });
  app.use(vuetify());
  app.use(router);
  return plain(await renderToString(app));
}

describe("the empty Architecture map", () => {
  it("holds the place of the map while it loads", async () => {
    const html = await renderMap({ loading: ref(true) });
    expect(html).toContain('aria-label="Loading architecture"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toMatch(/<button[^>]*>\s*<span[^>]*><\/span>\s*<span[^>]*>Re-scan project/u);
  });

  it("offers the re-scan it asks for", async () => {
    const html = await renderMap({});
    expect(html).toContain("Architecture needs evidence");
    expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*Re-scan project(?:(?!<\/button>)[\s\S])*<\/button>/u);
    expect(html).not.toContain("Retry loading");
  });

  it("shows the scan that is running instead of asking for another", async () => {
    const html = await renderMap({ refreshing: ref(true), refreshProgress: ref({ message: "Reading files", elapsedSeconds: 4 }) });
    expect(html).toContain("Scanning the project…");
    expect(html).toContain("Reading files · 4s");
    expect(html).not.toContain("Architecture needs evidence");
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*Re-scan project/u);
  });

  it("offers a retry, not a re-scan, when loading failed", async () => {
    const html = await renderMap({ error: ref("The architecture could not be read.") });
    expect(html).toContain("The architecture could not be read.");
    expect(html).toContain("Retry loading");
  });
});

describe("small controls keep a 44px target", () => {
  const rule = async (file, selector) => {
    const text = await readFile(new URL(file, components), "utf8");
    const start = text.indexOf(`${selector} {`);
    expect(start, `${selector} in ${file}`).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf("}", start));
  };

  it("on a page card's Show usage, the breadcrumbs and the inspector's close", async () => {
    expect(await rule("Vibe64ArchitecturePageNode.vue", ".storyboard-page__usage")).toMatch(/min-height: 44px[^}]*min-width: 44px|min-width: 44px[^}]*min-height: 44px/u);
    expect(await rule("Vibe64UiStoryboardView.vue", ".subsystem-zoom__breadcrumbs button")).toMatch(/min-height: 44px[^}]*min-width: 44px|min-width: 44px[^}]*min-height: 44px/u);
    expect(await rule("Vibe64SubsystemInspector.vue", ".subsystem-inspector__close")).toMatch(/width: 44px[^}]*min-height: 44px/u);
  });

  it("on a subsystem circle's drag grip, in every size of circle", async () => {
    const text = await readFile(new URL("Vibe64ArchitectureSubsystemNode.vue", components), "utf8");
    // The grip's own rule, not one of the compact or overview rules that only change its type size.
    expect(text.match(/^\.engine-subsystem__grip \{[^}]*\}/mu)?.[0]).toMatch(/min-width: 44px[^}]*min-height: 44px/u);
    expect(text).not.toMatch(/\.engine-subsystem__grip \{[^}]*[{;]\s*(?:min-)?(?:width|height): (?!44px)/u);
  });
});
