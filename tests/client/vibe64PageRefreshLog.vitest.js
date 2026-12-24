import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The refresh log is one dialog the Pages list shares between its rows: it shows only the runs of the page its title
// names. Mounted live with real Vue; each read of a page's runs waits for the test to answer it, so an answer for a page
// shown earlier can arrive after the next page's.

const harness = vi.hoisted(() => ({ reads: [] }));
vi.mock("../../packages/vibe64-pages/src/client/pagesRequests.js", () => ({
  pageTime: () => "today",
  readRefreshRuns: (projectSlug, pageId) => new Promise((resolve, reject) => { harness.reads.push({ projectSlug, pageId, resolve, reject }); })
}));
vi.mock("vuetify", async () => {
  const { ref } = await import("vue");
  return { useDisplay: () => ({ xs: ref(false) }) };
});
vi.mock("vue-router", () => ({ useRoute: () => ({ path: "/pages", query: {} }), useRouter: () => ({ push: async () => null }) }));

import LogComponent from "../../packages/vibe64-pages/src/client/Vibe64PageRefreshLog.vue";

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

const Log = byTag(LogComponent);
const pageOf = (id) => ({ id, title: `Page ${id}`, refresh: null });
const runOf = (id, message) => ({ id, outcome: "refreshed", message, startedAt: "2026-12-23T09:00:00.000Z" });

let unmount = () => {};
beforeEach(() => {
  harness.reads = [];
});
afterEach(() => unmount());

/** The log in a plain node tree, showing `shown.page`, and the text it shows. */
function mount(page) {
  const shown = Vue.reactive({ page });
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
  const app = renderer.createApp({ render: () => Vue.h(Log, { page: shown.page, projectSlug: "acme" }) });
  app.config.warnHandler = () => {};
  // Vitest compiles components for the server, whose setup records each one in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  unmount = () => app.unmount();
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  return { shown, text: () => textOf(root).replace(/\s+/gu, " ") };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

it("a page's runs that answer after the next page's never replace them", async () => {
  const log = mount(pageOf("a"));
  log.shown.page = null;
  await settle();
  log.shown.page = pageOf("b");
  await settle();
  expect(harness.reads.map(({ pageId }) => pageId)).toEqual(["a", "b"]);
  harness.reads[1].resolve({ runs: [runOf("b1", "Refreshed B: version 3.")] });
  await settle();
  harness.reads[0].resolve({ runs: [runOf("a1", "Refreshed A: version 9.")] });
  await settle();
  expect(log.text()).toContain("Refreshed B: version 3.");
  expect(log.text()).not.toContain("Refreshed A");
});

it("an earlier page's failed read shows nothing over the next page's", async () => {
  const log = mount(pageOf("a"));
  harness.reads[0].reject(new Error("The refresh log of A could not load."));
  await settle();
  expect(log.text()).toContain("The refresh log of A could not load.");
  log.shown.page = pageOf("b");
  await settle();
  expect(log.text()).not.toContain("could not load");
  harness.reads[1].resolve({ runs: [] });
  await settle();
  expect(log.text()).toContain("No refresh has run yet.");
});
