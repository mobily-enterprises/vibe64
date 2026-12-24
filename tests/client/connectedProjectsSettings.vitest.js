import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({ useCommand: () => ({ run: vi.fn() }) }));
import ConnectedProjectsSettings from "../../src/components/studio/ConnectedProjectsSettings.vue";

// Vitest compiles components for server rendering; the component gets the client render function its template compiles
// to, and renders without Vuetify, so each Vuetify element stays a plain node carrying its props.
{
  const filename = new URL("../../src/components/studio/ConnectedProjectsSettings.vue", import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: "ConnectedProjectsSettings.vue" });
  ConnectedProjectsSettings.render = new Function("Vue", compile(descriptor.template.content, {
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
const SCRIPT_LABEL = "Preparation script (project-relative)";

let app;
function mount(repositories, extra = {}) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = treeRenderer().createApp(ConnectedProjectsSettings, { projectSlug: "books", state: {
    available: true, canEdit: true, exists: true, revision: "r1", source: { sessionId: "s1" }, repositories, ...extra
  } });
  app.config.warnHandler = () => {};
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  const entries = () => all(root).filter((one) => one.tag === "fieldset");
  const field = (entry, tag, label) => all(entry).find((one) => one.tag === tag && one.props.label === label);
  return { entries, field, root, state: app._instance.setupState };
}
afterEach(() => app?.unmount());

const library = { name: "Library", repository: "https://github.com/example/library", relationship: "dependency" };

it("offers the Stack default followed by every ecosystem label from the shared vocabulary", () => {
  const { state } = mount([]);
  expect(state.packageTypes.map(item => item.label)).toEqual(["Stack default", "npm (Node.js)", "Composer (PHP)",
    "pip (Python)", "Bundler (Ruby)", "Go modules", "Cargo (Rust)", "Maven", "Gradle", "NuGet (.NET)", "custom"]);
  expect(state.packageTypes.map(item => item.value)).toEqual(["", "npm", "composer", "pip", "bundler", "gomod",
    "cargo", "maven", "gradle", "nuget", "custom"]);
});

it("disables and clears the script for every non-custom type while custom and Stack default keep it", () => {
  const { state } = mount([{ ...library, script: "tooling/prepare.mjs" }]);
  const [entry] = state.draft;
  expect(state.scriptAllowed(entry)).toBe(true);
  state.setPackageType(entry, "custom");
  expect(entry).toMatchObject({ type: "custom", script: "tooling/prepare.mjs" });
  for (const type of ["npm", "composer", "pip", "bundler", "gomod", "cargo", "maven", "gradle", "nuget"]) {
    state.setPackageType(entry, "custom");
    state.setScript(entry, "tooling/prepare.mjs");
    state.setPackageType(entry, type);
    expect(entry.type).toBe(type);
    expect(Object.hasOwn(entry, "script")).toBe(false);
    expect(state.scriptAllowed(entry)).toBe(false);
  }
  state.setPackageType(entry, "");
  expect(Object.hasOwn(entry, "type")).toBe(false);
  expect(state.scriptAllowed(entry)).toBe(true);
});

it("offers the script field only to a custom or Stack default connection, and closes it once npm is chosen", async () => {
  const { entries, field } = mount([
    { ...library, type: "npm" },
    { ...library, name: "Worker", repository: "https://github.com/example/worker", type: "custom", script: "tooling/prepare.mjs" },
    { ...library, name: "Tool", repository: "https://github.com/example/tool" }
  ]);
  const scripts = () => entries().map((entry) => field(entry, "v-text-field", SCRIPT_LABEL).props);
  expect(scripts().map(({ disabled, modelValue }) => [disabled, modelValue]))
    .toEqual([[true, ""], [false, "tooling/prepare.mjs"], [false, ""]]);

  field(entries()[1], "v-select", "Package type").props["onUpdate:modelValue"]("npm");
  await Vue.nextTick();
  expect(scripts().map(({ disabled, modelValue }) => [disabled, modelValue]))
    .toEqual([[true, ""], [true, ""], [false, ""]]);
});

it("says beside each connection nothing in the session installs that it is connected but unused, and nothing beside the others", () => {
  const other = { name: "Other", repository: "https://github.com/example/other", relationship: "dependency" };
  const reason = "Library is connected, but nothing here installs it: remove it or install it. No tree of this session installs any of its packages (library).";
  const { entries, state } = mount([library, other], { unused: [{ repository: library.repository, reason }] });
  expect(state.draft.map((entry) => state.unusedReason(entry))).toEqual([reason, ""]);
  const alerts = entries().map((entry) => all(entry).filter((one) => one.tag === "v-alert"));
  expect(alerts.map((found) => found.map(textOf))).toEqual([[reason], []]);
  expect(alerts[0][0].props).toMatchObject({ type: "info", variant: "tonal" });
});
