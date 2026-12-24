// The source tree's paging: Show more appends the next page, a refresh reads again every page already loaded (and only
// those), and a folder link past the first page of its parent loads and reveals it.
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVibe64SourceEditorTree } from "../../src/composables/useVibe64SourceEditorTree.js";

const originalClient = getHttpWebClient();
afterEach(() => configureHttpWebClient(originalClient));

const file = (path) => ({ type: "file", name: path.split("/").pop(), path, size: 1, language: "" });
const directory = (path, children, more = {}) => ({
  type: "directory",
  name: path.split("/").pop(),
  path,
  children,
  loaded: true,
  hasMore: false,
  nextOffset: 0,
  ...more
});

// The server's tree read: `pages` names each answer by "<path>@<offset>", and the requests are kept as read.
function serve(pages) {
  const requests = [];
  configureHttpWebClient({
    async request(url) {
      const query = new URL(url, "http://host").searchParams;
      const key = `${query.get("path") || ""}@${query.get("offset") || 0}`;
      requests.push(key);
      if (!(key in pages)) throw new Error(`No page ${key}`);
      return { ok: true, tree: pages[key] };
    }
  });
  return requests;
}

function createTree() {
  return useVibe64SourceEditorTree({
    canLoad: ref(true),
    currentActive: ref(true),
    currentSessionId: ref("session-1"),
    currentSessionsApiPath: ref("/api/sessions"),
    disposed: ref(false),
    loadFailure: ref(null),
    onRefreshInterrupted: vi.fn(),
    selectedPath: ref("")
  });
}

const paths = (node) => node.children.map((child) => child.path);

describe("the source tree's pages", () => {
  const pages = () => ({
    "@0": directory("", [file("a.js"), file("b.js")], { hasMore: true, nextOffset: 2, total: 4 }),
    "@2": directory("", [file("c.js"), file("d.js")], { offset: 2, total: 4 })
  });

  it("appends the next page when Show more is used, and stops offering more at the end", async () => {
    const requests = serve(pages());
    const source = createTree();
    await source.loadTree();
    expect(paths(source.tree.value)).toEqual(["a.js", "b.js"]);
    expect(source.tree.value.hasMore).toBe(true);

    source.loadMoreDirectory("");
    await vi.waitFor(() => expect(paths(source.tree.value)).toEqual(["a.js", "b.js", "c.js", "d.js"]));
    expect(requests).toEqual(["@0", "@2"]);
    expect(source.tree.value.hasMore).toBe(false);

    // Nothing more is offered, so nothing is read (a read is sent as the call is made).
    source.loadMoreDirectory("");
    expect(requests).toEqual(["@0", "@2"]);
  });

  it("reads again every page it had loaded when it refreshes, so no loaded file is lost", async () => {
    const requests = serve(pages());
    const source = createTree();
    await source.loadTree();
    source.loadMoreDirectory("");
    await vi.waitFor(() => expect(source.tree.value.children).toHaveLength(4));
    requests.length = 0;

    await source.loadTree();
    expect(requests).toEqual(["@0", "@2"]);
    expect(paths(source.tree.value)).toEqual(["a.js", "b.js", "c.js", "d.js"]);
  });

  it("reads only the first page again when it had loaded only that page", async () => {
    const requests = serve(pages());
    const source = createTree();
    await source.loadTree();
    requests.length = 0;
    await source.loadTree();
    expect(requests).toEqual(["@0"]);
    expect(paths(source.tree.value)).toEqual(["a.js", "b.js"]);
  });

  it("keeps the folders it had loaded when it refreshes, reading each with its own pages", async () => {
    const requests = serve({
      "@0": directory("", [directory("src", [], { loaded: false })]),
      "src@0": directory("src", [file("src/a.js")], { hasMore: true, nextOffset: 1, total: 2 }),
      "src@1": directory("src", [file("src/b.js")], { offset: 1, total: 2 })
    });
    const source = createTree();
    await source.loadTree();
    source.loadDirectory("src");
    await vi.waitFor(() => expect(source.tree.value.children[0].loaded).toBe(true));
    source.loadMoreDirectory("src");
    await vi.waitFor(() => expect(source.tree.value.children[0].children).toHaveLength(2));
    requests.length = 0;

    await source.loadTree();
    expect(requests).toEqual(["@0", "src@0", "src@1"]);
    expect(paths(source.tree.value.children[0])).toEqual(["src/a.js", "src/b.js"]);
  });
});

describe("revealDirectory", () => {
  it("loads and opens a folder that is past the first page of its parent, with the folders above it", async () => {
    const requests = serve({
      "@0": directory("", [directory("a", [], { loaded: false })], { hasMore: true, nextOffset: 1, total: 30 }),
      "docs@0": directory("docs", [directory("docs/guide", [], { loaded: false })]),
      "docs/guide@0": directory("docs/guide", [file("docs/guide/intro.md")])
    });
    const source = createTree();
    await source.loadTree();
    expect(source.tree.value.children.map((child) => child.path)).toEqual(["a"]);

    await source.revealDirectory("docs/guide");

    expect(requests).toEqual(["@0", "docs@0", "docs/guide@0"]);
    expect(source.revealedDirectoryPaths.value).toEqual(["docs", "docs/guide"]);
    expect(source.tree.value.children.map((child) => child.path)).toEqual(["a", "docs"]);
    const guide = source.tree.value.children[1].children[0];
    expect(guide.path).toBe("docs/guide");
    expect(paths(guide)).toEqual(["docs/guide/intro.md"]);
  });

  it("does nothing for the root, and loads the root first when no tree is loaded", async () => {
    const requests = serve({
      "@0": directory("", []),
      "docs@0": directory("docs", [file("docs/a.md")])
    });
    const source = createTree();
    await source.revealDirectory("");
    expect(requests).toEqual([]);
    await source.revealDirectory("docs");
    expect(requests).toEqual(["@0", "docs@0"]);
    expect(source.revealedDirectoryPaths.value).toEqual(["docs"]);
  });
});
