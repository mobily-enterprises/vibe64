import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// A chat card whose page could not be read says so and offers to read it again: a failure that may pass (a dropped
// connection) shows Retry, and Open stays usable from the link, while a page that no longer exists offers neither.
// Mounted with real Vue over a plain node tree; the page read is the test's own answer.

const harness = vi.hoisted(() => ({ reads: [] }));
vi.mock("../../packages/vibe64-pages/src/client/pagesRequests.js", () => ({
  pageTime: () => "today",
  readPage: (projectSlug, pageId) => new Promise((resolve, reject) => { harness.reads.push({ projectSlug, pageId, resolve, reject }); })
}));
vi.mock("../../packages/vibe64-pages/src/client/Vibe64PageStarButton.vue", () => ({ default: { render: () => null } }));
vi.mock("vue-router", () => ({ useRouter: () => ({ push: async () => null }) }));

import CardsComponent from "../../packages/vibe64-pages/src/client/Vibe64PageLinkCards.vue";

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

const Cards = byTag(CardsComponent);

let unmount = () => {};
afterEach(() => {
  unmount();
  harness.reads = [];
});

function mount(props) {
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
  const app = renderer.createApp(Cards, props);
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  unmount = () => app.unmount();
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  const all = (target, test) => [...(test(target) ? [target] : []), ...target.children.flatMap((child) => all(child, test))];
  return {
    text: () => textOf(root).replace(/\s+/gu, " "),
    button: (name) => all(root, (target) => target.props["data-test"] === name)[0] || null
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

it("a page that failed to read offers Retry, keeps Open usable, and reads again when asked", async () => {
  const cards = mount({ text: "See /app/project/retry-project/dashboard/pages/report-aaaaaaaa for it." });
  expect(harness.reads).toHaveLength(1);
  harness.reads[0].reject(Object.assign(new Error("The connection dropped."), { status: 503 }));
  await settle();
  expect(cards.text()).toContain("The connection dropped.");
  expect(cards.button("page-link-card-retry")).not.toBeNull();
  expect(cards.button("page-link-card-open").props.disabled).toBe(false);
  cards.button("page-link-card-retry").props.onClick();
  await settle();
  expect(harness.reads).toHaveLength(2);
  expect(cards.text()).toContain("Loading page");
  expect(cards.button("page-link-card-retry")).toBeNull();
  harness.reads[1].resolve({ page: { id: "report-aaaaaaaa", title: "Report", updatedAt: "2026-12-20T10:00:00Z" } });
  await settle();
  expect(cards.text()).toContain("Report");
  expect(cards.button("page-link-card-retry")).toBeNull();
  expect(cards.button("page-link-card-open").props.disabled).toBe(false);
});

it("a page that no longer exists offers no Retry and no Open", async () => {
  const cards = mount({ text: "See /app/project/gone-project/dashboard/pages/report-bbbbbbbb for it." });
  harness.reads[0].reject(Object.assign(new Error("Not found."), { status: 404 }));
  await settle();
  expect(cards.text()).toContain("This page no longer exists.");
  expect(cards.button("page-link-card-retry")).toBeNull();
  expect(cards.button("page-link-card-open").props.disabled).toBe(true);
});
