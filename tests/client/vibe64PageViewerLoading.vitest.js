import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The page viewer while its viewing link is on its way, and over the long time a page stays open: a skeleton holds the
// frame's place until the link answers (an empty bordered box looked like a dead screen), and the open page asks for
// its link every few minutes, which keeps it from lapsing after 15 idle minutes, and opens the page again at once when
// the link has ended anyway (a computer that slept), so the page's own requests never meet an ended link. Mounted live
// with real Vue over a fake socket; the page requests are the test's own answers.

const harness = vi.hoisted(() => ({ views: [], minted: 0 }));
vi.mock("../../packages/vibe64-pages/src/client/pagesRequests.js", () => ({
  archivePage: async () => ({}),
  openPageView: (projectSlug, pageId) => new Promise((resolve, reject) => { harness.views.push({ projectSlug, pageId, resolve, reject }); }),
  pageTime: () => "today",
  refreshState: () => ({ alert: false, text: "" }),
  restorePage: async () => ({}),
  restorePageVersion: async () => ({})
}));
vi.mock("../../packages/vibe64-pages/src/client/pageStars.js", async () => {
  const { ref } = await import("vue");
  return {
    starredPageSummary: () => null,
    takePreparedPageView: () => null,
    usePageViewTheme: () => ref("light")
  };
});
vi.mock("../../packages/vibe64-pages/src/client/Vibe64PageRefreshLog.vue", () => ({ default: { render: () => null } }));
vi.mock("../../packages/vibe64-pages/src/client/Vibe64PageStarButton.vue", () => ({ default: { render: () => null } }));

import ViewerComponent from "../../packages/vibe64-pages/src/client/Vibe64PageViewer.vue";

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
const KEEP_MS = 5 * 60 * 1000;

let unmount = () => {};
beforeEach(() => {
  harness.views = [];
  harness.minted = 0;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(props) {
  const socket = { active: true, connected: true, emit() {}, on() {}, off() {} };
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
  const app = renderer.createApp(Viewer, props);
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.mount(root);
  unmount = () => { if (app._container) app.unmount(); };
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  const find = (target, tag) => target.tag === tag ? target : target.children.map((child) => find(child, tag)).find(Boolean) || null;
  return {
    text: () => textOf(root).replace(/\s+/gu, " "),
    element: (tag) => find(root, tag)
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pageAnswer = () => ({ page: { id: "summary", title: "Summary", version: 18, versions: [] }, viewPath: `/view/${++harness.minted}` });
const props = { pagesPath: "/pages", pageId: "summary", projectSlug: "acme" };

it("holds the frame's place with a named skeleton until the viewing link answers, and drops it when the link fails", async () => {
  const viewer = mount(props);
  expect(viewer.element("iframe")).toBeNull();
  expect(viewer.element("v-skeleton-loader").props["aria-label"]).toBe("Loading page");
  harness.views[0].resolve(pageAnswer());
  await settle();
  expect(viewer.element("v-skeleton-loader")).toBeNull();
  expect(viewer.element("iframe").props.src).toBe("/view/1");

  unmount();
  harness.views = [];
  const failing = mount(props);
  harness.views[0].reject(new Error("The server is not answering."));
  await settle();
  expect(failing.element("v-skeleton-loader")).toBeNull();
  expect(failing.text()).toContain("The server is not answering.");
});

it("asks for the open page's link every few minutes, and opens the page again when the link has ended", async () => {
  const requests = [];
  let status = 200;
  vi.stubGlobal("fetch", async (address) => {
    requests.push(address);
    return new Response(null, { status });
  });
  const viewer = mount(props);
  harness.views[0].resolve(pageAnswer());
  await settle();
  expect(requests).toEqual([]);

  await vi.advanceTimersByTimeAsync(KEEP_MS);
  expect(requests).toEqual(["/view/1"]);
  expect(harness.views).toHaveLength(1);
  expect(viewer.element("iframe").props.src).toBe("/view/1");

  status = 404;
  await vi.advanceTimersByTimeAsync(KEEP_MS);
  expect(requests).toEqual(["/view/1", "/view/1"]);
  expect(harness.views).toHaveLength(2);
  harness.views[1].resolve(pageAnswer());
  await settle();
  expect(viewer.element("iframe").props.src).toBe("/view/2");
});

it("leaves the frame alone while the connection is away, and stops asking once the page is closed", async () => {
  let attempts = 0;
  vi.stubGlobal("fetch", async () => {
    attempts += 1;
    throw new TypeError("fetch failed");
  });
  const viewer = mount(props);
  harness.views[0].resolve(pageAnswer());
  await settle();
  await vi.advanceTimersByTimeAsync(KEEP_MS);
  expect(attempts).toBe(1);
  expect(harness.views).toHaveLength(1);
  expect(viewer.element("iframe").props.src).toBe("/view/1");
  unmount();
  await vi.advanceTimersByTimeAsync(KEEP_MS * 3);
  expect(attempts).toBe(1);
});
