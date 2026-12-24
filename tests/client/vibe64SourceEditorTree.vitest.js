// The source tree as the editor holds it: pages append or replace, a folder that was loaded keeps its children when a
// page lists it unloaded, a reveal merges into what is loaded and sorts folders first, and a refresh lists the loaded
// folders shallowest first.
import { describe, expect, it } from "vitest";
import {
  findTreeDirectory,
  loadedFileAncestorDirectoryPaths,
  loadedTreeDirectoryPaths,
  mergeDirectoryPage,
  mergeRevealTree,
  normalizeTreeNode
} from "../../src/lib/vibe64SourceEditorTree.js";

const file = (path) => ({ type: "file", name: path.split("/").pop(), path, size: 3, language: "javascript" });
const folder = (path, children = [], more = {}) => ({
  type: "directory",
  name: path.split("/").pop() || "",
  path,
  children,
  loaded: true,
  ...more
});
const names = (node) => node.children.map((child) => child.path);

describe("normalizeTreeNode", () => {
  it("keeps a file's own fields and defaults the rest", () => {
    expect(normalizeTreeNode({ type: "file", path: "./src\\a.js", name: "a.js" }))
      .toEqual({ type: "file", path: "src/a.js", name: "a.js", size: 0, language: "" });
  });

  it("normalizes a directory's paging fields and its children, dropping unknown nodes", () => {
    const node = normalizeTreeNode({
      type: "directory",
      path: "src",
      name: "src",
      offset: -4,
      nextOffset: 20,
      total: 45,
      hasMore: true,
      children: [file("src/a.js"), { type: "socket", path: "src/x" }, null]
    });
    expect(node).toMatchObject({ hasMore: true, limit: 20, loaded: false, nextOffset: 20, offset: 0, total: 45, truncated: false });
    expect(names(node)).toEqual(["src/a.js"]);
  });

  it("refuses a value that is not a file or a directory", () => {
    for (const value of [null, [], "src", { type: "link", path: "x" }]) {
      expect(normalizeTreeNode(value)).toBeNull();
    }
  });
});

describe("mergeDirectoryPage", () => {
  const root = folder("", [file("a.js"), file("b.js")], { hasMore: true, nextOffset: 2, total: 3 });

  it("appends a page to the loaded children and takes its paging position", () => {
    const merged = mergeDirectoryPage(root, "", { ...folder("", [file("c.js")], { offset: 2, nextOffset: 3 }), hasMore: false }, true);
    expect(names(merged)).toEqual(["a.js", "b.js", "c.js"]);
    expect(merged).toMatchObject({ hasMore: false, nextOffset: 3 });
  });

  it("does not duplicate a row a later page lists again", () => {
    const merged = mergeDirectoryPage(root, "", folder("", [file("b.js"), file("c.js")]), true);
    expect(names(merged)).toEqual(["a.js", "b.js", "c.js"]);
  });

  it("replaces the children when not appending", () => {
    const merged = mergeDirectoryPage(root, "", folder("", [file("z.js")]), false);
    expect(names(merged)).toEqual(["z.js"]);
  });

  it("keeps a loaded folder's children when a page lists the folder unloaded", () => {
    const tree = folder("", [folder("src", [file("src/a.js")], { total: 1 }), file("a.js")]);
    const page = folder("", [folder("src", [], { loaded: false }), file("a.js")]);
    const merged = mergeDirectoryPage(tree, "", page, false);
    const src = merged.children.find((child) => child.path === "src");
    expect(src.loaded).toBe(true);
    expect(names(src)).toEqual(["src/a.js"]);
  });

  it("takes a page's own children for a folder that was not loaded before", () => {
    const tree = folder("", [folder("src", [], { loaded: false })]);
    const page = folder("", [folder("src", [file("src/x.js")], { loaded: true })]);
    expect(names(mergeDirectoryPage(tree, "", page, false).children[0])).toEqual(["src/x.js"]);
  });

  it("merges a nested folder's page in place and leaves its siblings alone", () => {
    const tree = folder("", [folder("src", [file("src/a.js")]), folder("docs", [file("docs/r.md")])]);
    const merged = mergeDirectoryPage(tree, "src", folder("src", [file("src/b.js")]), true);
    const [src, docs] = merged.children;
    expect(names(src)).toEqual(["src/a.js", "src/b.js"]);
    expect(names(docs)).toEqual(["docs/r.md"]);
  });

  it("returns the tree as it was when there is no page", () => {
    expect(mergeDirectoryPage(root, "", null, true)).toBe(root);
  });
});

describe("mergeRevealTree", () => {
  it("adds a revealed branch to what is loaded, folders first, and keeps the rows already loaded", () => {
    const loaded = folder("", [file("z.js"), folder("src", [file("src/a.js")])]);
    const reveal = folder("", [folder("docs", [file("docs/r.md")]), folder("src", [folder("src/deep", [file("src/deep/d.js")])])]);
    const merged = mergeRevealTree(loaded, reveal);
    expect(names(merged)).toEqual(["docs", "src", "z.js"]);
    const src = merged.children.find((child) => child.path === "src");
    expect(names(src)).toEqual(["src/deep", "src/a.js"]);
  });

  it("keeps the loaded file when the reveal lists the same path as a file", () => {
    const loaded = folder("", [file("a.js")]);
    const merged = mergeRevealTree(loaded, folder("", [{ ...file("a.js"), size: 99 }]));
    expect(merged.children[0].size).toBe(3);
  });

  it("uses the reveal when nothing is loaded, and keeps the loaded tree when the reveal is nothing", () => {
    const reveal = folder("", [file("a.js")]);
    expect(names(mergeRevealTree(null, reveal))).toEqual(["a.js"]);
    const loaded = folder("", [file("a.js")]);
    expect(mergeRevealTree(loaded, null)).toBe(loaded);
  });
});

describe("tree lookups", () => {
  const tree = folder("", [folder("src", [folder("src/lib", [file("src/lib/a.js")]), file("src/b.js")]), file("c.js")]);

  it("finds a loaded folder by path, the root by an empty path, and nothing for a missing or file path", () => {
    expect(findTreeDirectory(tree, "src/lib").path).toBe("src/lib");
    expect(findTreeDirectory(tree, "./src").path).toBe("src");
    expect(findTreeDirectory(tree, "").path).toBe("");
    expect(findTreeDirectory(tree, "nope")).toBeNull();
    expect(findTreeDirectory(tree, "c.js")).toBeNull();
    expect(findTreeDirectory(null, "src")).toBeNull();
  });

  it("lists a loaded file's ancestor folders, none for a root file, and null when it is not loaded", () => {
    expect(loadedFileAncestorDirectoryPaths(tree, "src/lib/a.js")).toEqual(["src", "src/lib"]);
    expect(loadedFileAncestorDirectoryPaths(tree, "c.js")).toEqual([]);
    expect(loadedFileAncestorDirectoryPaths(tree, "missing.js")).toBeNull();
    expect(loadedFileAncestorDirectoryPaths(tree, "")).toBeNull();
  });

  it("lists the loaded folders shallowest first, then by name, once each, without the root or unloaded folders", () => {
    const refresh = folder("", [
      folder("zeta", [folder("zeta/inner")]),
      folder("alpha", [], { loaded: false }),
      folder("beta", [folder("beta/x"), folder("beta/a")])
    ]);
    expect(loadedTreeDirectoryPaths(refresh)).toEqual(["beta", "zeta", "beta/a", "beta/x", "zeta/inner"]);
    expect(loadedTreeDirectoryPaths(null)).toEqual([]);
  });
});
