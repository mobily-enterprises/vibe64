import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// An open page and the Pages list follow the page's changes: the project changed event that announces one of its
// pages reads it again, and so does a connection that comes back, since the page may have missed an announcement
// while it was away. A reading that finds the page's version unchanged keeps its frame, so nothing typed into the
// page is lost and the frame does not flicker. Mounted live with real Vue and the real realtime composable, over a
// fake socket the test drives; the page requests are the test's own answers. The event's publishing is
// vibe64Pages.unit.test.js's.

const harness = vi.hoisted(() => ({ views: [], lists: [], minted: 0 }));
vi.mock("../../packages/vibe64-pages/src/client/pagesRequests.js", () => ({
  archivePage: async () => ({}),
  changeRefresh: () => async () => ({}),
  deletePage: async () => ({}),
  // Each read waits for the test to answer it.
  listPages: (projectSlug) => new Promise((resolve, reject) => { harness.lists.push({ projectSlug, resolve, reject }); }),
  openPageView: (projectSlug, pageId) => new Promise((resolve, reject) => { harness.views.push({ projectSlug, pageId, resolve, reject }); }),
  pageTime: () => "today",
  readPage: async () => ({}),
  refreshState: () => ({ alert: false, text: "" }),
  restorePage: async () => ({}),
  restorePageVersion: async () => ({})
}));
vi.mock("../../packages/vibe64-pages/src/client/pageStars.js", async () => {
  const { ref } = await import("vue");
  return {
    starredPageSummary: () => null,
    takePreparedPageView: () => null,
    usePageStars: () => ({ isStarred: () => false, refresh: async () => {} }),
    usePageViewTheme: () => ref("light")
  };
});
vi.mock("../../packages/vibe64-pages/src/client/Vibe64PageRefreshLog.vue", () => ({ default: { render: () => null } }));
vi.mock("../../packages/vibe64-pages/src/client/Vibe64PageStarButton.vue", () => ({ default: { render: () => null } }));
vi.mock("vue-router", () => ({ useRouter: () => ({ push: async () => null }) }));

import ViewerComponent from "../../packages/vibe64-pages/src/client/Vibe64PageViewer.vue";
import ListComponent from "../../packages/vibe64-pages/src/client/Vibe64PagesList.vue";

// Pages' own changed event, which the project's other screens do not listen to.
const PAGES_CHANGED = "vibe64.pages.changed";

/** The component with its template compiled for the client, so Vuetify's components stay their tags. */
function byTag(component) {
  const { descriptor } = parse(fs.readFileSync(component.__file, "utf8"), { filename: component.__file });
  const { code } = compile(descriptor.template.content, {
    bindingMetadata: compileScript(descriptor, { id: component.__file }).bindings,
    mode: "function",
    prefixIdentifiers: true
  });
  return { ...component, render: new Function("Vue", code)(Vue) };
}

const Viewer = byTag(ViewerComponent);
const List = byTag(ListComponent);

let unmount = () => {};
beforeEach(() => {
  harness.views = [];
  harness.lists = [];
  harness.minted = 0;
});
afterEach(() => unmount());

/** The component mounted in a plain node tree over a fake socket, with what it shows and the socket's controls. */
function mount(component, props) {
  const listeners = new Map();
  const socket = {
    active: true,
    connected: true,
    emit() {},
    on(event, listener) { listeners.set(event, [...listeners.get(event) || [], listener]); },
    off(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((entry) => entry !== listener)); }
  };
  const node = (text = "", tag = "") => Object.defineProperty({ children: [], props: {}, tag, text }, "parent", { value: null, writable: true });
  const renderer = Vue.createRenderer({
    createComment: () => node(),
    createElement: (tag) => node("", tag),
    createText: (text) => node(text),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
    },
    nextSibling: (target) => target.parent?.children[target.parent.children.indexOf(target) + 1] || null,
    parentNode: (target) => target.parent,
    patchProp(target, key, previous, next) { target.props[key] = next; },
    remove(target) { target.parent?.children.splice(target.parent.children.indexOf(target), 1); },
    setElementText(target, text) { target.children = [node(text)]; },
    setText(target, text) { target.text = text; }
  });
  const root = node();
  const app = renderer.createApp(component, props);
  app.config.warnHandler = () => {};
  // Vitest compiles components for the server, whose setup records each one in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.mount(root);
  unmount = () => app.unmount();
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  const find = (target, tag) => target.tag === tag ? target : target.children.map((child) => find(child, tag)).find(Boolean) || null;
  return {
    text: () => textOf(root).replace(/\s+/gu, " "),
    // The page's frame element, a new one each time the frame loads again.
    frame: () => find(root, "iframe"),
    find: (tag) => find(root, tag),
    fire(event, payload) { for (const listener of listeners.get(event) || []) listener(payload); },
    reconnect() {
      socket.connected = false;
      this.fire("disconnect");
      socket.connected = true;
      this.fire("connect");
    }
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
// Each opening mints a new viewing link, as the server does.
const pageAnswer = (version) => ({ page: { id: "summary", title: "Summary", version, versions: [] }, viewPath: `/view/${++harness.minted}` });

/** The viewer of page summary in project acme, showing version 18. */
async function viewerAt18() {
  const viewer = mount(Viewer, { pagesPath: "/pages", pageId: "summary", projectSlug: "acme" });
  expect(harness.views).toHaveLength(1);
  harness.views[0].resolve(pageAnswer(18));
  await settle();
  expect(viewer.text()).toContain("Version 18");
  return viewer;
}

it("an announced change to the page shown reads it again and shows its new version", async () => {
  const viewer = await viewerAt18();
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "summary", version: 24, action: "update" } });
  expect(harness.views).toHaveLength(2);
  expect(harness.views[1]).toMatchObject({ projectSlug: "acme", pageId: "summary" });
  harness.views[1].resolve(pageAnswer(24));
  await settle();
  expect(viewer.text()).toContain("Version 24");
});

it("a connection that comes back reads the page again", async () => {
  const viewer = await viewerAt18();
  viewer.reconnect();
  expect(harness.views).toHaveLength(2);
  harness.views[1].resolve(pageAnswer(24));
  await settle();
  expect(viewer.text()).toContain("Version 24");
  expect(viewer.frame().props.src).toBe("/view/2");
});

it("a reading that finds the page's version unchanged keeps the frame it shows", async () => {
  const viewer = await viewerAt18();
  const frame = viewer.frame();
  expect(frame.props.src).toBe("/view/1");
  viewer.reconnect();
  harness.views[1].resolve(pageAnswer(18));
  await settle();
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "summary", version: 18, action: "archived" } });
  harness.views[2].resolve({ ...pageAnswer(18), page: { ...pageAnswer(18).page, archived: true } });
  await settle();
  expect(viewer.text()).toContain("Archived");
  expect(viewer.frame()).toBe(frame);
  expect(frame.props.src).toBe("/view/1");
});

it("a reading that fails keeps the frame it shows, with the error", async () => {
  const viewer = await viewerAt18();
  const frame = viewer.frame();
  viewer.reconnect();
  harness.views[1].reject(new Error("The network is still waking up."));
  await settle();
  expect(viewer.text()).toContain("The network is still waking up.");
  expect(viewer.frame()).toBe(frame);
});

it("a change to another page, another project or nothing of Pages reads nothing", async () => {
  const viewer = await viewerAt18();
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "results", version: 3, action: "update" } });
  viewer.fire(PAGES_CHANGED, { projectSlug: "other", pages: { pageId: "summary", version: 3, action: "update" } });
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", reason: "opened" });
  expect(harness.views).toHaveLength(1);
});

it("an older answer that arrives after a newer one does not replace it", async () => {
  const viewer = await viewerAt18();
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "summary", version: 23, action: "update" } });
  viewer.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "summary", version: 24, action: "update" } });
  expect(harness.views).toHaveLength(3);
  harness.views[2].resolve(pageAnswer(24));
  await settle();
  harness.views[1].resolve(pageAnswer(23));
  await settle();
  expect(viewer.text()).toContain("Version 24");
  expect(viewer.text()).not.toContain("Version 23");
});

it("the Pages list reads again on a page change in its project and on a connection that comes back", async () => {
  const list = mount(List, { projectSlug: "acme" });
  await settle();
  expect(harness.lists).toHaveLength(1);
  harness.lists[0].resolve({ pages: [{ id: "summary", title: "Summary" }] });
  await settle();
  list.fire(PAGES_CHANGED, { projectSlug: "other", pages: { pageId: "summary", version: 2, action: "publish" } });
  expect(harness.lists).toHaveLength(1);
  list.fire(PAGES_CHANGED, { projectSlug: "acme", pages: { pageId: "results", version: 1, action: "publish" } });
  expect(harness.lists).toHaveLength(2);
  harness.lists[1].resolve({ pages: [{ id: "summary", title: "Summary" }, { id: "results", title: "Results" }] });
  await settle();
  expect(list.text()).toContain("Results");
  list.reconnect();
  expect(harness.lists).toHaveLength(3);
});

it("a list read answered after the list closed schedules no more reads", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    mount(List, { projectSlug: "acme" });
    await settle();
    expect(harness.lists).toHaveLength(1);
    unmount();
    harness.lists[0].resolve({ pages: [{ id: "summary", title: "Summary", refresh: { running: true } }] });
    await settle();
    vi.advanceTimersByTime(60_000);
    expect(harness.lists).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("the Pages list shows a skeleton and no counts until its first read answers, then the counts", async () => {
  const list = mount(List, { projectSlug: "acme" });
  await settle();
  expect(harness.lists).toHaveLength(1);
  expect(list.find("v-skeleton-loader")).not.toBeNull();
  expect(list.text()).toContain("Current");
  expect(list.text()).not.toMatch(/Current \(\d+\)|Archived \(\d+\)/u);
  expect(list.text()).not.toContain("No pages yet");
  harness.lists[0].resolve({ pages: [{ id: "summary", title: "Summary" }, { id: "old", title: "Old", archived: true }] });
  await settle();
  expect(list.find("v-skeleton-loader")).toBeNull();
  expect(list.text()).toContain("Current (1)");
  expect(list.text()).toContain("Archived (1)");
});

it("the Pages list keeps its error visible, with no skeleton and no counts, when its first read fails", async () => {
  const list = mount(List, { projectSlug: "acme" });
  await settle();
  harness.lists[0].reject(new Error("The pages could not be read."));
  await settle();
  expect(list.find("v-skeleton-loader")).toBeNull();
  expect(list.find("v-alert")).not.toBeNull();
  expect(list.text()).not.toMatch(/Current \(\d+\)/u);
});
