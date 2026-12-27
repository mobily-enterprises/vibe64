import { readFileSync } from "node:fs";
import { createRenderer, createSSRApp, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requests: [], responses: null, uploads: [], feedback: [], downloads: [], route: null, replaced: [] }));
// Project files reads its address: the page's route, and the router it replaces it with.
vi.mock("vue-router", () => ({
  useRoute: () => mocks.route,
  useRouter: () => ({ replace: (location) => mocks.replaced.push(location) })
}));
vi.mock("vuetify", () => ({ useDisplay: () => ({ smAndDown: ref(false) }) }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({
    request: async (url, options = {}) => {
      mocks.requests.push({ url, method: options.method || "GET", body: options.body });
      return mocks.responses(url, options);
    }
  })
}));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({
  useUiFeedback: () => ({
    success: (message) => mocks.feedback.push(["success", message]),
    error: (error, fallback) => mocks.feedback.push(["error", error?.message || fallback])
  })
}));
// The editor brings CodeMirror: here it is a marker that shows the `active` it was given.
vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionSourceEditor.vue", async () => {
  const { h: render } = await import("vue");
  return { __esModule: true, default: { inheritAttrs: false, props: { active: Boolean },
    setup: (props) => () => render("div", { "data-editor-active": String(props.active) }) } };
});
vi.mock("../../src/lib/vibe64AttachmentDownload.js", () => ({
  downloadAttachment: (url, name) => new Promise((resolve) => mocks.downloads.push({ url, name, resolve }))
}));
vi.mock("../../src/lib/vibe64FileUpload.js", () => ({
  uploadFileRequest: (request) => {
    mocks.uploads.push(request);
    return new Promise(() => {});
  }
}));

import Vibe64FileArea from "../../src/components/studio/files/Vibe64FileArea.vue";
import Vibe64FileConflictDialog from "../../src/components/studio/files/Vibe64FileConflictDialog.vue";
import Vibe64FileTransferDialog from "../../src/components/studio/files/Vibe64FileTransferDialog.vue";
import Vibe64FileUploadQueue from "../../src/components/studio/files/Vibe64FileUploadQueue.vue";
import Vibe64ProjectFiles from "../../src/components/studio/files/Vibe64ProjectFiles.vue";
import Vibe64SessionFiles from "../../src/components/studio/vibe64-session/Vibe64SessionFiles.vue";
import { VIBE64_ACTIVE_SESSION_NAV_KEY } from "../../src/lib/vibe64ActiveSessionNav.js";

const apps = [];
function mount(component, props, provides = []) {
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ ...component, render: () => null }, props);
  app.provide(ssrContextKey, { modules: new Set() });
  for (const [key, value] of provides) app.provide(key, value);
  app.mount({});
  apps.push(app);
  return app._instance;
}

async function settle() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await nextTick();
}

const tree = (children) => ({ ok: true, location: "/state/drop-zone", tree: { children, hasMore: false, nextOffset: 0 } });
const BASE = "/api/vibe64/project-files/project-drop-zone";

beforeEach(() => {
  mocks.requests = [];
  mocks.uploads = [];
  mocks.feedback = [];
  mocks.downloads = [];
  mocks.route = reactive({ path: "/app/project/books/dashboard/project-files", query: {} });
  mocks.replaced = [];
  vi.useFakeTimers();
});
afterEach(() => {
  while (apps.length) apps.pop().unmount();
  vi.useRealTimers();
});

describe("Files area", () => {
  it("creates a text file in the open folder and opens it for editing", async () => {
    mocks.responses = (url, options) => url.includes("/tree?") ? tree([])
      : { ok: true, file: { path: options.body.path, text: options.body.text, hash: "h1" } };
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.loadDirectory("docs");
    state.openNewFile();
    state.newFileName = "notes.md";
    state.newFileText = "# Notes\n";
    await state.createFile();
    await settle();
    expect(mocks.requests.find((request) => request.method === "POST")).toEqual({
      url: `${BASE}/file`, method: "POST", body: { path: "docs/notes.md", text: "# Notes\n" }
    });
    expect(state.newFileOpen).toBe(false);
    expect(state.file).toMatchObject({ path: "docs/notes.md", text: "# Notes\n" });
    expect(state.canWrite).toBe(true);
  });

  it("opens the file a link names in its folder, once", async () => {
    mocks.responses = (url) => url.includes("/tree?") ? tree([{ type: "file", name: "q3.csv", path: "reports/q3.csv", size: 3 }])
      : { ok: true, file: { path: "reports/q3.csv", text: "q3\n", hash: "h1" } };
    const { setupState: state } = mount(Vibe64FileArea, { area: "drop-zone", base: BASE, openRequest: { path: "reports/q3.csv", type: "file", sequence: 1 } });
    await settle();
    await settle();
    expect(state.directory).toBe("reports");
    expect(state.file).toMatchObject({ path: "reports/q3.csv", text: "q3\n" });
    expect(mocks.requests.map((request) => request.url)).toContain(`${BASE}/file?path=reports%2Fq3.csv`);
  });

  it("opens a folder a link names, and a link to a file that is gone shows its folder and says so", async () => {
    mocks.responses = () => tree([]);
    const { setupState: folder } = mount(Vibe64FileArea, { area: "drop-zone", base: BASE, openRequest: { path: "reports/2026", type: "directory", sequence: 1 } });
    await settle();
    expect(folder.directory).toBe("reports/2026");
    expect(folder.file).toBeNull();
    const { setupState: gone } = mount(Vibe64FileArea, { area: "drop-zone", base: BASE, openRequest: { path: "reports/old.csv", type: "missing", sequence: 1 } });
    await settle();
    expect(gone.directory).toBe("reports");
    expect(mocks.feedback).toContainEqual(["error", "“old.csv” is not in Session Dropzone any more."]);
  });

  it("keeps an unsaved edit open when a link names another file", async () => {
    mocks.responses = (url) => url.includes("/tree?") ? tree([]) : { ok: true, file: { path: "a.txt", text: "a", hash: "h1" } };
    const app = mount(Vibe64FileArea, { area: "drop-zone", base: BASE, openRequest: null });
    const state = app.setupState;
    await settle();
    await state.openEntry({ type: "file", path: "a.txt", name: "a.txt" });
    state.draft = "changed";
    app.props.openRequest = { path: "b.txt", type: "file", sequence: 2 };
    await settle();
    expect(state.file.path).toBe("a.txt");
    expect(state.draft).toBe("changed");
    expect(mocks.feedback).toContainEqual(["error", "Save or discard your changes to “a.txt” first, then open the link again."]);
  });

  it("copies the open folder's AI path, not only the area's", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      mocks.responses = () => tree([]);
      const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
      await settle();
      await state.loadDirectory("reports/2026");
      await state.copyLocation();
      expect(writeText).toHaveBeenCalledWith("/state/drop-zone/reports/2026");
      await state.loadDirectory("");
      await state.copyLocation();
      expect(writeText).toHaveBeenLastCalledWith("/state/drop-zone");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says in words that the browser would not copy the AI path, instead of the clipboard's own message", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => { throw new Error("Document is not focused."); }) } });
    try {
      mocks.responses = () => tree([]);
      const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
      await settle();
      await state.copyLocation();
      expect(mocks.feedback).toEqual([["error",
        "This browser would not copy the AI path. Allow this page to use the clipboard, then try again, or select the path and copy it yourself."]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a new file name with a folder in it", async () => {
    mocks.responses = () => tree([]);
    const { setupState: state } = mount(Vibe64FileArea, { area: "backups", base: "/api/vibe64/project-files/backups" });
    await settle();
    state.openNewFile();
    state.newFileName = "../escape.txt";
    await state.createFile();
    expect(state.nameError).toBe("Enter a file name without slashes.");
    expect(mocks.requests.some((request) => request.method === "POST")).toBe(false);
  });

  // Its write controls are not shown, and a file dropped on it sends nothing; the server refuses every write to it too
  // (tests/server/vibe64SessionFiles.unit.test.js).
  it("keeps Session read only: no drop target, a dropped file sends nothing, and items can only be copied out", async () => {
    mocks.responses = (url) => url.endsWith("/conflicts") ? { ok: true, existing: [] } : tree([{ type: "file", name: "log.txt", path: "log.txt", size: 3 }]);
    const { setupState: state } = mount(Vibe64FileArea, {
      area: "session", base: "/api/vibe64/sessions/s1/files/session", destinations: [{ key: "repo", area: "repo", label: "Repo", base: "/x" }]
    });
    await settle();
    expect(state.readOnly).toBe(true);
    expect(state.canWrite).toBe(false);
    const dataTransfer = { types: ["Files"], files: [{ name: "a.txt", size: 1 }], items: [], dropEffect: "" };
    state.dragEnter({ dataTransfer });
    expect(state.dragDepth, "no drop target shows").toBe(0);
    state.dragOver({ dataTransfer });
    expect(dataTransfer.dropEffect).toBe("none");
    await state.dropFiles({ dataTransfer });
    await settle();
    expect(mocks.requests.filter((request) => request.method !== "GET"), "nothing is sent").toEqual([]);
    expect(mocks.uploads).toEqual([]);
    // Source guard: the area is mounted with its render replaced, so these two bindings are only readable as text.
    const template = readFileSync(new URL("../../src/components/studio/files/Vibe64FileArea.vue", import.meta.url), "utf8");
    expect(template).toContain(":read-only=\"readOnly\"");
    expect(template).toContain("readOnly ? 'Copy to…' : 'Move or copy…'");
  });

  it("asks once about names already in the folder and uploads straight into it", async () => {
    mocks.responses = (url) => url.endsWith("/conflicts") ? { ok: true, existing: ["a.txt"] } : tree([]);
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.loadDirectory("inbox");
    const files = [{ name: "a.txt", size: 1 }, { name: "b.txt", size: 2 }];
    await state.startUploads(files);
    expect(mocks.requests.at(-1)).toEqual({ url: `${BASE}/conflicts`, method: "POST", body: { path: "inbox", names: ["a.txt", "b.txt"] } });
    expect(state.uploads.conflicts.value.names).toEqual(["a.txt"]);
    expect(mocks.uploads).toHaveLength(0);

    state.uploads.resolveConflict("skip");
    await settle();
    expect(state.uploads.conflicts.value.names).toEqual([]);
    expect(state.uploads.items.value.map((item) => item.fileName)).toEqual(["b.txt"]);
    expect(mocks.uploads[0].path).toBe(`${BASE}/upload?path=inbox%2Fb.txt`);
  });

  it("uploads every file with the one choice, or nothing when the question is cancelled", async () => {
    mocks.responses = (url) => url.endsWith("/conflicts") ? { ok: true, existing: ["a.txt"] } : tree([]);
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.startUploads([{ name: "a.txt", size: 1 }]);
    state.uploads.resolveConflict("");
    await settle();
    expect(mocks.uploads).toHaveLength(0);
    await state.startUploads([{ name: "a.txt", size: 1 }]);
    state.uploads.resolveConflict("keep-both");
    await settle();
    expect(mocks.uploads[0].path).toBe(`${BASE}/upload?path=a.txt&conflict=keep-both`);
  });

  it("previews an image in place from its inline address and walks the folder's images with the keyboard", async () => {
    mocks.responses = () => tree([
      { type: "file", name: "a.png", path: "a.png", size: 10 },
      { type: "file", name: "notes.txt", path: "notes.txt", size: 4 },
      { type: "file", name: "b.svg", path: "b.svg", size: 20 }
    ]);
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    const before = mocks.requests.length;
    await state.openEntry(state.entries[0]);
    expect(state.file).toMatchObject({ image: true, path: "a.png", size: 10, src: `${BASE}/download?path=a.png&inline=1` });
    expect(mocks.requests).toHaveLength(before);
    expect(state.imageSiblings.map((entry) => entry.name)).toEqual(["a.png", "b.svg"]);

    const key = (name) => ({ key: name, target: { closest: () => null }, preventDefault: vi.fn(), defaultPrevented: false });
    state.previewKey(key("ArrowRight"));
    await settle();
    expect(state.file.path).toBe("b.svg");
    state.previewKey(key("ArrowRight"));
    await settle();
    expect(state.file.path).toBe("a.png");

    // At actual size the arrows scroll the image; a refresh keeps it open.
    const actualSize = { closest: (selector) => selector.includes("--actual") ? {} : null };
    state.previewKey({ ...key("ArrowRight"), target: actualSize });
    await settle();
    expect(state.file.path).toBe("a.png");
    await state.refresh();
    await settle();
    expect(state.file.path).toBe("a.png");
    expect(mocks.requests.at(-1).url).toBe(`${BASE}/tree?path=&offset=0`);

    state.previewKey(key("Escape"));
    expect(state.file).toBe(null);
  });

  it("walks every image of a folder listed a page at a time, reading the next pages before it wraps", async () => {
    const image = (name) => ({ type: "file", name, path: name, size: 1 });
    // The server lists two entries a page: page one holds a.png and b.png, page two c.png.
    mocks.responses = (url) => url.includes("offset=2")
      ? { ok: true, location: "", tree: { children: [image("c.png")], hasMore: false, nextOffset: 3 } }
      : { ok: true, location: "", tree: { children: [image("a.png"), image("b.png")], hasMore: true, nextOffset: 2 } };
    const key = (name) => ({ key: name, target: { closest: () => null }, preventDefault: vi.fn(), defaultPrevented: false });
    const step = async (name) => {
      state.previewKey(key(name));
      await settle();
      await settle();
    };
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.openEntry(state.entries[0]);
    await step("ArrowRight");
    expect(state.file.path).toBe("b.png");
    await step("ArrowRight");
    expect(state.file.path, "the next image is on the folder's second page").toBe("c.png");
    await step("ArrowRight");
    expect(state.file.path, "every page is loaded, so it wraps to the first").toBe("a.png");
    await step("ArrowLeft");
    expect(state.file.path, "every page is loaded, so back from the first reaches the folder's last").toBe("c.png");

    // Back from the first image, before the later pages are read, stays there: reaching the folder's last image would
    // read every page of the folder.
    await state.loadDirectory("");
    await state.openEntry(state.entries[0]);
    expect(state.hasMore).toBe(true);
    await step("ArrowLeft");
    expect(state.file.path).toBe("a.png");
  });

  it("back from a large folder's first image reads none of its later pages", async () => {
    // A folder of 1,000 images, listed 20 a page: 50 pages.
    const page = (offset) => {
      const children = Array.from({ length: 20 }, (_, index) => {
        const name = `${String(offset + index).padStart(4, "0")}.png`;
        return { type: "file", name, path: name, size: 1 };
      });
      return { ok: true, location: "", tree: { children, hasMore: offset + 20 < 1000, nextOffset: offset + 20, total: 1000 } };
    };
    mocks.responses = (url) => page(Number(new URL(url, "http://files").searchParams.get("offset") || 0));
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.openEntry(state.entries[0]);
    const before = mocks.requests.length;
    state.previewKey({ key: "ArrowLeft", target: { closest: () => null }, preventDefault: vi.fn(), defaultPrevented: false });
    for (let index = 0; index < 60; index += 1) await settle();
    expect(mocks.requests.slice(before).filter((request) => request.url.includes("/tree?")).length).toBeLessThanOrEqual(2);
    expect(state.previousImageUnlisted, "Previous is off while the folder's last image is unlisted").toBe(true);
  });

  it("reloads after moving an item out and tells the host where it went", async () => {
    mocks.responses = () => tree([]);
    const instance = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE, onTransferred: vi.fn() });
    const { setupState: state } = instance;
    await settle();
    const loads = mocks.requests.length;
    state.transferred({ mode: "move", item: { name: "report.pdf", path: "report.pdf" }, path: "2026/report.pdf", destination: { area: "backups", label: "Project Backups" } });
    await settle();
    expect(mocks.feedback.at(-1)).toEqual(["success", "Moved “report.pdf” to Project Backups › 2026."]);
    expect(mocks.requests.length).toBe(loads + 1);
    expect(instance.vnode.props.onTransferred).toHaveBeenCalledOnce();

    // Skip changed nothing, so it says nothing and reloads nothing.
    state.transferred({ mode: "move", item: { name: "a.txt", path: "a.txt" }, path: "a.txt", skipped: true, destination: { area: "backups", label: "Project Backups" } });
    await settle();
    expect(mocks.feedback).toHaveLength(1);
    expect(mocks.requests.length).toBe(loads + 1);
    expect(instance.vnode.props.onTransferred).toHaveBeenCalledOnce();
  });

  it("saves the open file against the version it read, and rereads a refresh held back by the edit once saved", async () => {
    let stored = { path: "docs/a.txt", text: "a", hash: "h1" };
    mocks.responses = (url, options) => {
      if (url.includes("/tree?")) return tree([{ type: "file", name: "a.txt", path: "docs/a.txt", size: 1 }]);
      if (options.method === "PUT") stored = { path: options.body.path, text: options.body.text, hash: "h2" };
      return { ok: true, file: { ...stored } };
    };
    const instance = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    const state = instance.setupState;
    await settle();
    await state.openEntry({ type: "file", path: "docs/a.txt", name: "a.txt" });
    state.draft = "changed";
    await settle();
    const before = mocks.requests.length;
    instance.props.refreshKey = 1;
    await settle();
    expect(mocks.requests).toHaveLength(before);
    expect(state.draft).toBe("changed");

    await state.save();
    await settle();
    expect(mocks.requests[before]).toEqual({ url: `${BASE}/file`, method: "PUT", body: { path: "docs/a.txt", baseHash: "h1", text: "changed" } });
    expect(state.file).toMatchObject({ path: "docs/a.txt", text: "changed", hash: "h2" });
    expect(state.dirty).toBe(false);
    expect(mocks.requests.slice(before + 1).map((request) => request.url)).toEqual([`${BASE}/file?path=docs%2Fa.txt`]);
  });

  // Each change goes to the area's server, one at a time, and the folder is listed again after it.
  async function folderWithFile() {
    mocks.responses = (url) => url.includes("/tree?") ? tree([{ type: "file", name: "a.txt", path: "docs/a.txt", size: 1 }])
      : url.includes("/file?") ? { ok: true, file: { path: "docs/a.txt", text: "a", hash: "h1" } } : { ok: true };
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    await settle();
    await state.loadDirectory("docs");
    return state;
  }
  const writes = () => mocks.requests.filter((request) => request.method !== "GET");

  it("renames an item within its own folder and lists the folder again", async () => {
    const state = await folderWithFile();
    state.openDialog("rename", state.entries[0]);
    state.dialogName = " b.txt ";
    await state.confirmDialog();
    expect(writes()).toEqual([{ url: `${BASE}/rename`, method: "POST", body: { path: "docs/a.txt", destination: "docs/b.txt" } }]);
    expect(state.dialogOpen).toBe(false);
    expect(mocks.requests.at(-1).url).toBe(`${BASE}/tree?path=docs&offset=0`);
  });

  it("deletes the open file and shows its folder", async () => {
    const state = await folderWithFile();
    await state.openEntry(state.entries[0]);
    state.openDialog("delete", state.entries[0]);
    await state.confirmDialog();
    expect(writes()).toEqual([{ url: `${BASE}/file`, method: "DELETE", body: { path: "docs/a.txt" } }]);
    expect(state.file).toBeNull();
    expect(mocks.requests.at(-1).url).toBe(`${BASE}/tree?path=docs&offset=0`);
  });

  it("makes a new folder in the open one", async () => {
    const state = await folderWithFile();
    state.openDialog("mkdir");
    state.dialogName = "reports";
    await state.confirmDialog();
    expect(writes()).toEqual([{ url: `${BASE}/directory`, method: "POST", body: { path: "docs/reports" } }]);
    expect(mocks.requests.at(-1).url).toBe(`${BASE}/tree?path=docs&offset=0`);
  });

  it("lists the folder again when the host asks, waiting while the area is hidden", async () => {
    let children = [{ type: "file", name: "a.txt", path: "a.txt", size: 1 }];
    mocks.responses = () => tree(children);
    const instance = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE });
    const state = instance.setupState;
    await settle();
    children = [...children, { type: "file", name: "b.txt", path: "b.txt", size: 1 }];
    instance.props.refreshKey = 1;
    await settle();
    expect(state.entries.map((entry) => entry.name)).toEqual(["a.txt", "b.txt"]);

    instance.props.active = false;
    await settle();
    const before = mocks.requests.length;
    children = [...children, { type: "file", name: "c.txt", path: "c.txt", size: 1 }];
    instance.props.refreshKey = 2;
    await settle();
    expect(mocks.requests).toHaveLength(before);
    instance.props.active = true;
    await settle();
    expect(mocks.requests).toHaveLength(before + 1);
    expect(state.entries.map((entry) => entry.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  it("shows what the agent changed in the folder once a file open during its turn is closed", async () => {
    let children = [{ type: "file", name: "a.txt", path: "a.txt", size: 1 }];
    mocks.responses = (url) => url.includes("/tree?") ? tree(children) : { ok: true, file: { path: "a.txt", text: "a", hash: "h1" } };
    const instance = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE, agentActive: true });
    const state = instance.setupState;
    await settle();
    await state.openEntry(state.entries[0]);
    children = [...children, { type: "file", name: "b.txt", path: "b.txt", size: 1 }];
    instance.props.agentActive = false;
    await settle();
    // The open file is read again at once; its folder's listing waits until the file closes.
    expect(mocks.requests.at(-1).url).toBe(`${BASE}/file?path=a.txt`);
    expect(state.file.path).toBe("a.txt");

    await state.closeFile();
    await settle();
    expect(state.file).toBeNull();
    expect(state.entries.map((entry) => entry.name)).toEqual(["a.txt", "b.txt"]);
  });

  it("downloads beside other work, showing progress only on that item", async () => {
    mocks.responses = () => tree([{ type: "file", name: "big.zip", path: "big.zip", size: 9 }]);
    const { setupState: state } = mount(Vibe64FileArea, { area: "project-drop-zone", base: BASE, projectSlug: "books" });
    await settle();
    void state.download("big.zip");
    void state.download("big.zip");
    expect(mocks.downloads).toHaveLength(1);
    expect(mocks.downloads[0]).toMatchObject({ name: "big.zip", url: "/api/app/books/vibe64/project-files/project-drop-zone/download?path=big.zip" });
    expect(state.downloading).toEqual(["big.zip"]);
    expect(state.busy).toBe(false);
    mocks.downloads[0].resolve();
    await settle();
    expect(state.downloading).toEqual([]);
  });
});

describe("Move or copy", () => {
  const destinations = [
    { key: "project-drop-zone", area: "project-drop-zone", label: "Project Dropzone", base: BASE },
    { key: "backups", area: "backups", label: "Project Backups", base: "/api/vibe64/project-files/backups" },
    { key: "s1:repo", area: "repo", label: "Repo · Fix login", base: "/api/vibe64/sessions/s1/files/repo", sessionId: "s1" }
  ];
  const item = { name: "docs", path: "docs", type: "directory" };

  it("starts as a copy to another area and asks for only its folders", async () => {
    mocks.responses = () => tree([{ type: "directory", name: "2026", path: "2026" }]);
    const { setupState: state } = mount(Vibe64FileTransferDialog, { destinations, item, sourceArea: "project-drop-zone", sourceBase: BASE, sourceLabel: "Project Dropzone" });
    await settle();
    expect(state.mode).toBe("copy");
    expect(state.destinationKey).toBe("backups");
    expect(mocks.requests.at(-1).url).toBe("/api/vibe64/project-files/backups/tree?path=&offset=0&type=directory");
    expect(state.folders.map((entry) => entry.name)).toEqual(["2026"]);
  });

  it("names the copy Keep both would make, as the server numbers it", () => {
    const subtitle = (names) => mount(Vibe64FileConflictDialog, { names }).setupState.choices[1].subtitle;
    expect(subtitle(["brief.md"])).toBe("Add a number to the new name, like “brief (1).md”");
    expect(subtitle(["archive.tar.gz"])).toBe("Add a number to the new name, like “archive.tar (1).gz”");
    expect(subtitle([".env"])).toBe("Add a number to the new name, like “.env (1)”");
    expect(subtitle(["Makefile", "a.txt"])).toBe("Add a number to the new name, like “Makefile (1)”");
  });

  it("offers only Copy for a read-only item", async () => {
    mocks.responses = () => tree([]);
    const { setupState: state } = mount(Vibe64FileTransferDialog, {
      destinations, item: { name: "log.txt", path: "log.txt", type: "file" }, readOnly: true, sourceArea: "session", sourceBase: "/s", sourceLabel: "Session"
    });
    await settle();
    expect(state.title).toBe("Copy to");
    expect(state.actionLabel).toBe("Copy here");
  });

  it("explains a destination it cannot use", async () => {
    mocks.responses = () => tree([{ type: "directory", name: "docs", path: "docs" }]);
    const { setupState: state } = mount(Vibe64FileTransferDialog, { destinations, item, sourceArea: "project-drop-zone", sourceBase: BASE, sourceLabel: "Project Dropzone" });
    await settle();
    state.destinationKey = "project-drop-zone";
    await settle();
    state.mode = "move";
    expect(state.blockedReason).toBe("It is already in this folder.");
    expect(state.insideItself("docs")).toBe(true);
    await state.browse("docs/inner");
    expect(state.blockedReason).toBe("A folder cannot go inside itself.");
  });

  it("checks the destination first, asks once about a taken name, then sends the choice to the server", async () => {
    mocks.responses = (url) => url.endsWith("/conflicts") ? { ok: true, existing: ["docs"] }
      : url.endsWith("/transfer") ? { ok: true, path: "docs (1)", mode: "copy" } : tree([]);
    const instance = mount(Vibe64FileTransferDialog, { destinations, item, sourceArea: "project-drop-zone", sourceBase: BASE, sourceLabel: "Project Dropzone", onDone: vi.fn() });
    const { setupState: state } = instance;
    await settle();
    state.destinationKey = "s1:repo";
    await settle();
    await state.confirm();
    expect(mocks.requests.at(-1)).toEqual({ url: "/api/vibe64/sessions/s1/files/repo/conflicts", method: "POST", body: { path: "", names: ["docs"] } });
    expect(state.conflictNames).toEqual(["docs"]);
    state.resolveConflict("keep-both");
    await settle();
    expect(mocks.requests.at(-1)).toEqual({
      url: `${BASE}/transfer`, method: "POST",
      body: { path: "docs", mode: "copy", targetArea: "repo", targetPath: "", conflict: "keep-both", targetSessionId: "s1" }
    });
    expect(instance.vnode.props.onDone).toHaveBeenCalledWith(expect.objectContaining({ path: "docs (1)", mode: "copy", skipped: false }));
  });

  it("sends a plain transfer when nothing is in the way", async () => {
    mocks.responses = (url) => url.endsWith("/conflicts") ? { ok: true, existing: [] }
      : url.endsWith("/transfer") ? { ok: true, path: "docs", mode: "move" } : tree([]);
    const { setupState: state } = mount(Vibe64FileTransferDialog, { destinations, item, sourceArea: "project-drop-zone", sourceBase: BASE, sourceLabel: "Project Dropzone" });
    await settle();
    state.mode = "move";
    await state.confirm();
    expect(mocks.requests.at(-1).body).toEqual({ path: "docs", mode: "move", targetArea: "backups", targetPath: "", conflict: "fail" });
  });
});

describe("Files hosts", () => {
  it("session Files shows Repo, Session Dropzone and Session, and sends items to the project's areas too", async () => {
    mocks.responses = () => ({ ok: true, areas: ["repo", "drop-zone", "session"] });
    const { setupState: state } = mount(Vibe64SessionFiles, { sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions" });
    await settle();
    expect(state.tabAreas).toEqual(["drop-zone", "session"]);
    expect(state.destinations.map((destination) => [destination.area, destination.base])).toEqual([
      ["repo", "/api/vibe64/sessions/s1/files/repo"],
      ["drop-zone", "/api/vibe64/sessions/s1/files/drop-zone"],
      ["project-drop-zone", "/api/vibe64/sessions/s1/files/project-drop-zone"],
      ["backups", "/api/vibe64/sessions/s1/files/backups"]
    ]);
    const template = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64SessionFiles.vue", import.meta.url), "utf8");
    expect(template).not.toContain("Project Backups");
  });

  it("tells the Repo editor it is active only while Files itself is, and has none for an archived session", async () => {
    mocks.responses = () => ({ ok: true, areas: ["repo", "drop-zone"] });
    // vuetify is mocked for the file's other tests; the dialogs the host draws need the real defaults it installs.
    const { createVuetify } = await vi.importActual("vuetify");
    const editorFlags = async (props) => {
      const app = createSSRApp({ render: () => h(Vibe64SessionFiles, { sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions", ...props }) });
      app.use(createVuetify());
      const html = await renderToString(app);
      return [...html.matchAll(/data-editor-active="([^"]+)"/gu)].map(([, flag]) => flag);
    };
    expect(await editorFlags({ active: true })).toEqual(["true"]);
    expect(await editorFlags({ active: false })).toEqual(["false"]);
    expect(await editorFlags({ active: true, archived: true })).toEqual([]);
    expect(await editorFlags({ active: true, repoAvailable: false })).toEqual([]);
  });

  it("uploads into the chosen Repo folder with the same conflict question and queue as the other areas", async () => {
    mocks.responses = (url) => url.endsWith("/repo/conflicts") ? { ok: true, existing: ["a.txt"] } : { ok: true, areas: ["repo", "drop-zone"] };
    const { setupState: state } = mount(Vibe64SessionFiles, { sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions" });
    await settle();
    await state.uploadToRepo({ folder: "src/lib", files: [{ name: "a.txt", size: 1 }, { name: "b.txt", size: 2 }] });
    expect(mocks.requests.at(-1)).toEqual({
      url: "/api/vibe64/sessions/s1/files/repo/conflicts", method: "POST", body: { path: "src/lib", names: ["a.txt", "b.txt"] }
    });
    expect(state.repoUploads.conflicts.value.names).toEqual(["a.txt"]);
    expect(state.repoFolderLabel(state.repoUploads.conflicts.value.folder)).toBe("Repo › src › lib");
    expect(mocks.uploads).toHaveLength(0);
    state.repoUploads.resolveConflict("replace");
    await settle();
    expect(state.repoUploads.items.value.map((item) => item.fileName)).toEqual(["a.txt", "b.txt"]);
    expect(mocks.uploads.map((upload) => upload.path)).toEqual(["/api/vibe64/sessions/s1/files/repo/upload?path=src%2Flib%2Fa.txt&conflict=replace"]);
    // Source guard: the host is mounted with its render replaced, so how it wires the editor is only readable as text.
    const template = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64SessionFiles.vue", import.meta.url), "utf8");
    expect(template).toContain("files-actions");
    expect(template).toContain('@upload="uploadToRepo"');
  });

  it("an archived session can only send its files to the project", async () => {
    mocks.responses = () => ({ ok: true, areas: ["repo", "drop-zone", "session"] });
    const { setupState: state } = mount(Vibe64SessionFiles, { archived: true, sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions" });
    await settle();
    expect(state.area).toBe("session");
    expect(state.destinations.map((destination) => destination.area)).toEqual(["project-drop-zone", "backups"]);
  });

  it("session Files shows the area a link names, and keeps it once the areas load", async () => {
    mocks.responses = () => ({ ok: true, areas: ["repo", "drop-zone", "session"] });
    const { setupState: state } = mount(Vibe64SessionFiles, {
      sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions", openRequest: { area: "session", path: "private.txt", type: "file", sequence: 1 }
    });
    expect(state.area).toBe("session");
    await settle();
    expect(state.area).toBe("session");
    expect(state.repoOpenRequest).toBeNull();
    const { setupState: archived } = mount(Vibe64SessionFiles, {
      archived: true, sessionId: "s2", sessionsApiPath: "/api/vibe64/sessions", openRequest: { area: "drop-zone", path: "", type: "directory", sequence: 1 }
    });
    await settle();
    expect(archived.area).toBe("drop-zone");
  });

  it("project Files opens the item its address names, then keeps only the page in the address", async () => {
    mocks.responses = () => tree([]);
    mocks.route.query = { session: "s1", area: "backups", path: "2026/db.sql", type: "file", line: "3" };
    const { setupState: state } = mount(Vibe64ProjectFiles, { projectSlug: "books" });
    expect(state.area).toBe("backups");
    expect(state.openRequest).toMatchObject({ area: "backups", path: "2026/db.sql", type: "file" });
    expect(mocks.replaced).toEqual([{ path: "/app/project/books/dashboard/project-files", query: { session: "s1" } }]);
    // A session area is not this page's: the address is left for the session's Files.
    mocks.route.query = { area: "drop-zone", path: "x" };
    await settle();
    expect(state.area).toBe("backups");
    expect(mocks.replaced).toHaveLength(1);
  });

  it("project Files has the Project Dropzone and Project Backups, and reaches the open session's Repo and Dropzone", async () => {
    const nav = ref({ visible: true, sessionId: "s1", label: "Fix login" });
    const { setupState: state } = mount(Vibe64ProjectFiles, { projectSlug: "books" }, [[VIBE64_ACTIVE_SESSION_NAV_KEY, nav]]);
    expect(state.AREAS).toEqual(["project-drop-zone", "backups"]);
    expect(state.destinations.map((destination) => [destination.label, destination.base, destination.sessionId || ""])).toEqual([
      ["Project Dropzone", "/api/app/books/vibe64/project-files/project-drop-zone", ""],
      ["Project Backups", "/api/app/books/vibe64/project-files/backups", ""],
      ["Repo · Fix login", "/api/app/books/vibe64/sessions/s1/files/repo", "s1"],
      ["Session Dropzone · Fix login", "/api/app/books/vibe64/sessions/s1/files/drop-zone", "s1"]
    ]);
    nav.value = { visible: false };
    await nextTick();
    expect(state.destinations.map((destination) => destination.area)).toEqual(["project-drop-zone", "backups"]);
  });
});

describe("the upload list", () => {
  const item = (clientId, phase, fields = {}) => ({ clientId, fileName: `${clientId}.bin`, phase, totalBytes: 1024, bytesSent: 0,
    progress: 0, error: "", ...fields });

  it("sums up a batch in flight from the files still counted, and speaks only its start", () => {
    const items = [
      item("a", "ready"),
      item("b", "uploading", { bytesSent: 512, progress: 50 }),
      item("c", "failed", { error: "The disk is full." }),
      item("d", "cancelled"),
      item("e", "queued")
    ];
    const queue = mount(Vibe64FileUploadQueue, { active: true, items }).setupState;
    // Failed and cancelled files leave the total: 1.5 KiB of 3 KiB is 50%.
    expect(queue.summary).toMatchObject({ title: "Uploading 2 files", percent: 50,
      detail: "1.5 KiB of 3.0 KiB · 50% · 1 uploaded · 1 failed · 1 cancelled" });
    expect(queue.announcement).toBe("Uploading 2 files");
    expect(items.map((upload) => queue.statusText(upload))).toEqual([
      "Uploaded · 1.0 KiB", "512 B of 1.0 KiB · 50%", "The disk is full.", "Cancelled", "Waiting · 1.0 KiB"
    ]);
  });

  it("says how a finished batch ended, and speaks its outcome once it ends", () => {
    const ended = (items) => mount(Vibe64FileUploadQueue, { active: false, items }).setupState;
    const failed = ended([item("a", "ready"), item("b", "failed")]);
    expect(failed.summary).toMatchObject({ title: "1 upload failed", detail: "1 uploaded · 1 failed" });
    expect(failed.announcement).toBe("1 upload failed. 1 uploaded · 1 failed");
    expect(failed.statusText(item("b", "failed"))).toBe("Upload failed");
    expect(ended([item("a", "cancelled"), item("b", "cancelled")]).summary).toMatchObject({ title: "Uploads cancelled", detail: "2 cancelled" });
    expect(ended([item("a", "ready"), item("b", "ready"), item("c", "cancelled")]).summary)
      .toMatchObject({ title: "2 files uploaded", detail: "2 uploaded · 1 cancelled" });
  });

  it("explains a slow upload with the host's note, and an upload of unknown size without a percentage", () => {
    const queue = mount(Vibe64FileUploadQueue, { active: true, items: [item("a", "uploading")],
      note: (upload) => (upload.clientId === "a" ? "Still sending: the connection is slow." : "") }).setupState;
    expect(queue.statusText(item("a", "uploading"))).toBe("Still sending: the connection is slow.");
    expect(queue.statusText(item("b", "uploading", { progress: null }))).toBe("Uploading");
    expect(queue.statusText(item("c", "delivering"))).toBe("Finishing");
  });
});

describe("move or copy result", () => {
  it("says where the item went and any new name it was given", async () => {
    const { vibe64FileTransferMessage } = await import("../../src/lib/vibe64FileAreas.js");
    const item = { name: "brief.md" };
    const destination = { label: "Project Backups" };
    expect(vibe64FileTransferMessage({ item, destination, mode: "copy", path: "brief (1).md" })).toBe("Copied “brief.md” to Project Backups as “brief (1).md”.");
    expect(vibe64FileTransferMessage({ item, destination, mode: "move", path: "2026/brief.md" })).toBe("Moved “brief.md” to Project Backups › 2026.");
    expect(vibe64FileTransferMessage({ item, destination, mode: "copy", skipped: true })).toBe("");
  });
});
