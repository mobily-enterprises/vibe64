import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// The source editor's file list as Files hosts it: uploads go to the open file's folder or the source root, or to the
// folder whose Upload here was chosen (which opens it), by the toolbar's picker or by dropping files on the list; where
// Files does not host it, it offers no upload and ignores a drag. The views render without Vuetify, so each element
// stays a plain node carrying its props, which a test reads and calls as the person's input would.
const uploadFeedback = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => uploadFeedback }));
const clipboard = vi.hoisted(() => ({ write: null }));
vi.mock("@/lib/clipboard.js", () => ({ writeClipboardText: (...args) => clipboard.write(...args) }));
// The children a test doesn't need to look into: a plain node with the props it was given.
const stub = vi.hoisted(() => async (tag) => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ name: tag, inheritAttrs: false, setup: (_props, { attrs }) => () => h(tag, attrs) }) };
});
vi.mock("@/components/studio/vibe64-session/Vibe64SourceEditorSideRail.vue", () => stub("side-rail"));
vi.mock("@/components/studio/vibe64-session/Vibe64SourceFileTree.vue", () => stub("file-tree"));
vi.mock("@/components/studio/vibe64-session/Vibe64StarredFilesList.vue", () => stub("starred-files"));

import Sidebar from "../../src/components/studio/vibe64-session/Vibe64SourceEditorSidebar.vue";

// Vitest compiles components for server rendering; the sidebar gets the client render function its template compiles to.
{
  const filename = new URL("../../src/components/studio/vibe64-session/Vibe64SourceEditorSidebar.vue", import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: "source-editor-sidebar-test" });
  Sidebar.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

/** A renderer whose nodes are plain objects: an element keeps its tag, props and children. */
function treeRenderer() {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  return Vue.createRenderer({
    createComment: (text) => node({ comment: text }),
    createElement: (tag) => node({ tag }),
    createText: (text) => node({ text }),
    insert(child, parent, anchor) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
      child.parent = parent;
    },
    nextSibling: (child) => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    parentNode: (child) => child.parent,
    patchProp(element, key, _previous, next) { element.props[Vue.camelize(key)] = next; },
    remove(child) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = null;
    },
    setElementText(element, text) { element.children = [node({ text, parent: element })]; },
    setText(textNode, text) { textNode.text = text; }
  });
}

const all = (root) => [root, ...root.children.flatMap(all)];
const textOf = (element) => all(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();
const button = (root, label) => all(root).find((one) => one.tag === "v-btn" && one.props.ariaLabel === label);
const sidebar = (root) => all(root).find((one) => one.tag === "aside");

/** The source editor's state as the composable hands it on: a loaded tree, no search. */
function editorState() {
  const ref = Vue.ref;
  return {
    creatingFile: ref(false), loadError: ref(""), loadingTree: ref(false), loadMoreDirectory: vi.fn(), openFile: vi.fn(),
    openSearchResult: vi.fn(), searchError: ref(""), searchIndex: ref(null), searchIndexLabel: ref(""),
    searchIndexPending: ref(false), searchLoading: ref(false), searchQuery: ref(""), searchResults: ref([]),
    searchTruncated: ref(false), tree: ref({ children: [], path: "" }), treeLoadErrors: ref({}), treeLoadingPaths: ref([])
  };
}

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  uploadFeedback.error.mockReset();
  uploadFeedback.success.mockReset();
});

/** The file list as the source editor mounts it, with what it emits recorded. */
async function mountSidebar(props = {}) {
  const upload = vi.fn();
  const openChange = vi.fn();
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = treeRenderer().createApp(Sidebar, {
    editor: editorState(), onUpload: upload, onDirectoryOpenChange: openChange, ...props
  });
  app.config.warnHandler = () => {};
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.component("VBtn", Vue.defineComponent({ name: "v-btn", inheritAttrs: false, setup: (_props, { attrs }) => () => Vue.h("v-btn", attrs) }));
  app.mount(root);
  await Vue.nextTick();
  return { root, upload, openChange };
}

/** A drag of files from the person's computer, recording whether the list took it. */
function fileDrag(files = []) {
  return { dataTransfer: { types: ["Files"], files, items: [], dropEffect: "none" }, preventDefault: vi.fn() };
}

it("uploads through the toolbar into the open file's folder, or the source root with no file open", async () => {
  const nested = await mountSidebar({ displayedPath: "src/a/b.js", filesActions: true });
  const picker = button(nested.root, "Upload files to Repo › src › a");
  expect(picker.props.title).toBe("Upload files to Repo › src › a");
  picker.props.onClick();
  expect(nested.upload).toHaveBeenCalledWith({ folder: "src/a" });
  app.unmount();

  const rootLevel = await mountSidebar({ displayedPath: "", filesActions: true });
  button(rootLevel.root, "Upload files to Repo").props.onClick();
  expect(rootLevel.upload).toHaveBeenCalledWith({ folder: "" });
});

it("uploads into the folder whose Upload here was chosen, opening it so the files show once they arrive", async () => {
  const { root, upload, openChange } = await mountSidebar({ displayedPath: "src/a/b.js", filesActions: true });
  const tree = all(root).find((one) => one.tag === "file-tree");
  expect(tree.props.filesActions).toBe(true);
  tree.props.onUpload("docs");
  expect(openChange).toHaveBeenCalledWith({ open: true, path: "docs" });
  expect(upload).toHaveBeenCalledWith({ folder: "docs" });
});

it("takes files dropped on the list into the open file's folder, saying where while they are dragged over it", async () => {
  const { root, upload } = await mountSidebar({ displayedPath: "src/a/b.js", filesActions: true });
  const file = { name: "notes.txt" };
  const enter = fileDrag([file]);
  sidebar(root).props.onDragenter(enter);
  await Vue.nextTick();
  expect(enter.preventDefault).toHaveBeenCalled();
  expect(textOf(root)).toContain("Drop to upload to Repo › src › a");
  const over = fileDrag([file]);
  sidebar(root).props.onDragover(over);
  expect([over.preventDefault.mock.calls.length, over.dataTransfer.dropEffect]).toEqual([1, "copy"]);
  const drop = fileDrag([file]);
  sidebar(root).props.onDrop(drop);
  await Vue.nextTick();
  expect(drop.preventDefault).toHaveBeenCalled();
  expect(upload).toHaveBeenCalledWith({ folder: "src/a", files: [file] });
  expect(textOf(root)).not.toContain("Drop to upload");
});

it("refuses a dropped folder through the upload feedback, uploading nothing", async () => {
  const { root, upload } = await mountSidebar({ displayedPath: "src/a/b.js", filesActions: true });
  const drop = fileDrag([]);
  drop.dataTransfer.items = [{ webkitGetAsEntry: () => ({ isDirectory: true }) }];
  sidebar(root).props.onDrop(drop);
  expect(upload).not.toHaveBeenCalled();
  expect(uploadFeedback.error).toHaveBeenCalledTimes(1);
  expect(uploadFeedback.error.mock.calls[0][0].message).toBe("Drop files rather than folders, or upload a zip of the folder.");
});

it("offers no upload where Files does not host it, and lets a drag of files pass", async () => {
  const { root, upload } = await mountSidebar({ displayedPath: "src/a/b.js", filesActions: false });
  expect(all(root).some((one) => one.tag === "v-btn" && /^Upload files/u.test(one.props.ariaLabel || ""))).toBe(false);
  const enter = fileDrag([{ name: "notes.txt" }]);
  sidebar(root).props.onDragenter(enter);
  await Vue.nextTick();
  expect(enter.preventDefault).not.toHaveBeenCalled();
  expect(textOf(root)).not.toContain("Drop to upload");
  const drop = fileDrag([{ name: "notes.txt" }]);
  sidebar(root).props.onDrop(drop);
  expect(drop.preventDefault).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it("copies a file's path from the list and says so, or says the browser would not copy it", async () => {
  const { root } = await mountSidebar({ displayedPath: "src/a/b.js" });
  const tree = all(root).find((one) => one.tag === "file-tree");
  clipboard.write = vi.fn(async () => true);
  await tree.props.onCopyPath("src/a/b.js");
  expect(clipboard.write).toHaveBeenCalledWith("src/a/b.js");
  expect(uploadFeedback.success).toHaveBeenCalledWith("Copied src/a/b.js.");
  expect(uploadFeedback.error).not.toHaveBeenCalled();

  clipboard.write = vi.fn(async () => { throw new Error("Document is not focused."); });
  await tree.props.onCopyPath("src/a/b.js");
  expect(uploadFeedback.error).toHaveBeenCalledWith(null,
    "This browser would not copy the path src/a/b.js. Allow this page to use the clipboard, then try again.");
  expect(uploadFeedback.success).toHaveBeenCalledTimes(1);
});
