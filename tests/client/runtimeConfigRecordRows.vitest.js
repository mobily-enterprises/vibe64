import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// The Env value list as the person meets it, driven through the rendered rows rather than read from source: one dense
// row per value (name, value, Secret chip, icon actions), and Edit opening an inline editor on that row alone. The rows
// render without Vuetify, so each Vuetify element stays a plain node carrying its props, which a test reads and calls
// as the person's input would.
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({ vPending: {} }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => Vue.ref("books") }));

import RuntimeConfigRecordsTable from "../../src/components/studio/RuntimeConfigRecordsTable.vue";
import { SAVED_ENV_VALUE_SOURCE, VIBE64_SAVED_ENV_VALUES_KEY } from "../../src/lib/vibe64SavedEnvValues.js";

// Vitest compiles components for server rendering; the rows get the client render function their template compiles to.
{
  const filename = new URL("../../src/components/studio/RuntimeConfigRecordsTable.vue", import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: "RuntimeConfigRecordsTable.vue" });
  RuntimeConfigRecordsTable.render = new Function("Vue", compile(descriptor.template.content, {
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
const textOf = (element) => all(element).map((one) => one.text ?? "").join(" ").replace(/\s+/gu, " ").trim();
const rowOf = (root, key) => all(root).find((one) => one.tag === "li" && all(one).some((child) => child.text?.trim() === key));
const named = (root, label) => all(root).find((one) => one.tag === "v-btn" && one.props.ariaLabel === label);
const editorOf = (row) => all(row).find((one) => one.tag === "v-text-field");
const classed = (row, name) => all(row).find((one) => String(one.props.class || "").split(" ").includes(name));
const buttonSaying = (row, text) => all(row).find((one) => one.tag === "v-btn" && textOf(one) === text);

const API_URL = { editable: true, key: "API_URL", scope: "dev", source: "user", value: "https://old.example.test", valuePresent: true };
const API_TOKEN = { editable: true, key: "API_TOKEN", scope: "dev", secret: true, source: "user", value: "", valuePresent: true };
const STRIPE_KEY = {
  editable: false, key: "STRIPE_KEY", label: "From Saved values: Stripe", scope: "dev", secret: true,
  source: SAVED_ENV_VALUE_SOURCE, valuePresent: true
};

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  vi.unstubAllGlobals();
});

async function mountRows(initialProps = {}, { picker = false } = {}) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  const props = Vue.reactive({
    environmentLabel: "development", onRemoveRecord: vi.fn(async () => {}), onSaveRecord: vi.fn(async () => {}),
    records: [API_URL, API_TOKEN], showActions: true, ...initialProps
  });
  const events = [];
  app = treeRenderer().createApp({
    render: () => Vue.h(RuntimeConfigRecordsTable, {
      ...props,
      onHideSecret: (record) => events.push(["hide-secret", record.key]),
      onRevealSecret: (record) => events.push(["reveal-secret", record.key]),
      onSavedValueChanged: () => events.push(["saved-value-changed"])
    })
  });
  // The plain-node renderer leaves Vuetify's elements unresolved, which Vue warns of; any other warning (a missing
  // prop, a bad emit) fails the test.
  app.config.warnHandler = (message) => {
    if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
  };
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  if (picker) {
    const Picker = Vue.defineComponent({
      props: ["environment", "hasValue", "placement", "projectSlug", "secret", "variable"],
      emits: ["changed"],
      setup: (pickerProps, { emit }) => () => Vue.h("picker", { variable: pickerProps.variable, onClick: () => emit("changed") })
    });
    app.provide(VIBE64_SAVED_ENV_VALUES_KEY, { label: "Saved values", component: Picker });
  }
  app.mount(root);
  await Vue.nextTick();
  return { events, props, root };
}

it("draws one row per value in one list: name, value, a Secret chip, and icon actions with names and tooltips", async () => {
  const { root } = await mountRows({ secretRevealEnabled: true });
  const lists = all(root).filter((one) => one.tag === "ul");
  expect(lists).toHaveLength(1);
  expect(lists[0].children.filter((one) => one.tag === "li")).toHaveLength(2);
  expect(all(root).some((one) => one.tag === "v-table" || one.tag === "table")).toBe(false);

  const plain = rowOf(root, "API_URL");
  expect(textOf(plain)).toBe("API_URL https://old.example.test");
  expect(all(plain).some((one) => one.tag === "v-chip")).toBe(false);
  const secret = rowOf(root, "API_TOKEN");
  expect(textOf(secret)).toBe("API_TOKEN •••••••• Secret");
  expect(all(secret).find((one) => one.tag === "v-chip").props).toMatchObject({ size: "x-small", variant: "tonal" });

  for (const label of ["Reveal API_TOKEN", "Edit API_TOKEN", "Remove API_TOKEN"]) {
    const button = named(secret, label);
    expect(button.props).toMatchObject({ density: "comfortable", icon: "", size: "small", variant: "text" });
    expect(button.children.find((one) => one.tag === "v-tooltip").props).toMatchObject({
      activator: "parent", location: "top", text: label.replace(" API_TOKEN", "")
    });
  }
  // No editor is open until the person asks for one.
  expect(all(root).some((one) => one.tag === "v-text-field")).toBe(false);
});

it("reveals and hides a secret from its row, saying Revealing… while it runs", async () => {
  const { events, props, root } = await mountRows({ secretRevealEnabled: true });
  named(root, "Reveal API_TOKEN").props.onClick();
  expect(events).toEqual([["reveal-secret", "API_TOKEN"]]);

  props.secretRevealBusyKey = "API_TOKEN";
  await Vue.nextTick();
  expect(named(root, "Revealing API_TOKEN…").props.disabled).toBe(false);
  expect(named(root, "Revealing API_TOKEN…").children.find((one) => one.tag === "v-tooltip").props.text).toBe("Revealing…");

  props.secretRevealBusyKey = "";
  props.revealedSecrets = { API_TOKEN: "sk-live" };
  await Vue.nextTick();
  expect(textOf(rowOf(root, "API_TOKEN"))).toBe("API_TOKEN sk-live Secret");
  named(root, "Hide API_TOKEN").props.onClick();
  expect(events.at(-1)).toEqual(["hide-secret", "API_TOKEN"]);
});

it("offers no Reveal when reveal is off, and no Edit or Remove on read-only rows", async () => {
  const { root } = await mountRows({ showActions: false });
  expect(textOf(rowOf(root, "API_TOKEN"))).toBe("API_TOKEN •••••••• Secret");
  expect(all(root).some((one) => one.tag === "v-btn")).toBe(false);
});

it("opens the editor on that row alone: empty for a secret, the current value for a plain value", async () => {
  const { root } = await mountRows();
  named(root, "Edit API_TOKEN").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_URL"))).toBeUndefined();
  const secretField = editorOf(rowOf(root, "API_TOKEN"));
  expect(secretField.props).toMatchObject({
    autocomplete: "new-password", autofocus: "", label: "New value", modelValue: "", type: "password"
  });
  expect(named(root, "Edit API_TOKEN").props.ariaExpanded).toBe(true);
  expect(buttonSaying(rowOf(root, "API_TOKEN"), "Save").props.disabled).toBe(true);

  named(root, "Edit API_URL").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_TOKEN"))).toBeUndefined();
  expect(editorOf(rowOf(root, "API_URL")).props).toMatchObject({
    autocomplete: "off", modelValue: "https://old.example.test", type: "text"
  });
  // Unchanged, nothing to save yet.
  expect(buttonSaying(rowOf(root, "API_URL"), "Save").props.disabled).toBe(true);
});

it("closes the editor with Cancel or Escape, dropping what was typed", async () => {
  const { props, root } = await mountRows();
  named(root, "Edit API_URL").props.onClick();
  await Vue.nextTick();
  editorOf(rowOf(root, "API_URL")).props["onUpdate:modelValue"]("https://typed.example.test");
  await Vue.nextTick();
  buttonSaying(rowOf(root, "API_URL"), "Cancel").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_URL"))).toBeUndefined();

  named(root, "Edit API_URL").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_URL")).props.modelValue).toBe("https://old.example.test");
  const editor = all(rowOf(root, "API_URL")).find((one) => typeof one.props.onKeydown === "function");
  editor.props.onKeydown({ key: "Escape" });
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_URL"))).toBeUndefined();
  expect(props.onSaveRecord).not.toHaveBeenCalled();
});

it("saves with the same payload as before, says Saving… while it runs, then closes the editor", async () => {
  let finish;
  const onSaveRecord = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
  const { root } = await mountRows({ onSaveRecord });
  named(root, "Edit API_TOKEN").props.onClick();
  await Vue.nextTick();
  editorOf(rowOf(root, "API_TOKEN")).props["onUpdate:modelValue"]("sk-new");
  await Vue.nextTick();
  expect(buttonSaying(rowOf(root, "API_TOKEN"), "Save").props.disabled).toBe(false);

  const saving = buttonSaying(rowOf(root, "API_TOKEN"), "Save").props.onClick();
  await Vue.nextTick();
  expect(onSaveRecord).toHaveBeenCalledWith({ record: API_TOKEN, value: "sk-new" });
  const pending = buttonSaying(rowOf(root, "API_TOKEN"), "Saving…");
  expect(pending.props.disabled).toBe(false);
  expect(named(root, "Remove API_URL").props.disabled).toBe(true);
  finish();
  await saving;
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_TOKEN"))).toBeUndefined();
  expect(textOf(rowOf(root, "API_TOKEN"))).toContain("API_TOKEN ••••••••");
});

it("keeps the editor open with the failure under the field, and a failed Remove under its closed row", async () => {
  const onSaveRecord = vi.fn(async () => { throw new Error("API_URL must be a URL."); });
  const onRemoveRecord = vi.fn(async () => { throw new Error("API_TOKEN could not be removed."); });
  const { root } = await mountRows({ onRemoveRecord, onSaveRecord });
  named(root, "Edit API_URL").props.onClick();
  await Vue.nextTick();
  editorOf(rowOf(root, "API_URL")).props["onUpdate:modelValue"]("not a url");
  await Vue.nextTick();
  await buttonSaying(rowOf(root, "API_URL"), "Save").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "API_URL")).props).toMatchObject({ errorMessages: "API_URL must be a URL.", hideDetails: false, modelValue: "not a url" });

  await named(root, "Remove API_TOKEN").props.onClick();
  await Vue.nextTick();
  expect(onRemoveRecord).toHaveBeenCalledWith(API_TOKEN);
  const alert = all(rowOf(root, "API_TOKEN")).find((one) => one.props.role === "alert");
  expect(textOf(alert)).toBe("API_TOKEN could not be removed.");
});

it("marks a value linked to a saved value and keeps the host's picker as its action, with no Edit or Remove", async () => {
  const { events, root } = await mountRows({ records: [API_URL, STRIPE_KEY], secretRevealEnabled: true }, { picker: true });
  const linked = rowOf(root, "STRIPE_KEY");
  expect(textOf(linked)).toBe("STRIPE_KEY From Saved values: Stripe Secret");
  expect(named(linked, "Edit STRIPE_KEY")).toBeUndefined();
  expect(named(linked, "Remove STRIPE_KEY")).toBeUndefined();
  expect(named(linked, "Reveal STRIPE_KEY")).toBeUndefined();
  const pickers = all(root).filter((one) => one.tag === "picker");
  expect(pickers.map((one) => one.props.variable)).toEqual(["API_URL", "STRIPE_KEY"]);
  pickers[1].props.onClick();
  expect(events).toEqual([["saved-value-changed"]]);
});

it("keeps Reveal on read-only rows, as the system values have, with no picker, Edit or Remove", async () => {
  const { events, root } = await mountRows({ secretRevealEnabled: true, showActions: false }, { picker: true });
  expect(all(root).filter((one) => one.tag === "v-btn").map((one) => one.props.ariaLabel)).toEqual(["Reveal API_TOKEN"]);
  expect(all(root).some((one) => one.tag === "picker")).toBe(false);
  named(root, "Reveal API_TOKEN").props.onClick();
  expect(events).toEqual([["reveal-secret", "API_TOKEN"]]);
});

it("copies a value's name from its row, and shows the full name and value where the row cuts them short", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { props, root } = await mountRows({ secretRevealEnabled: true });
  const copy = all(rowOf(root, "API_URL")).find((one) => one.tag === "button");
  await copy.props.onClick();
  expect(writeText).toHaveBeenCalledWith("API_URL");
  // The name and value truncate with an ellipsis on a narrow row, so the copy tooltip says the full name and a value
  // the person may read carries it as its title; a hidden secret carries none.
  expect(copy.children.find((one) => one.tag === "v-tooltip").props.text).toBe("Copy API_URL");
  expect(classed(rowOf(root, "API_URL"), "runtime-config-records-table__value").props.title).toBe("https://old.example.test");
  expect(classed(rowOf(root, "API_TOKEN"), "runtime-config-records-table__value").props.title).toBeUndefined();
  props.revealedSecrets = { API_TOKEN: "sk-live" };
  await Vue.nextTick();
  expect(classed(rowOf(root, "API_TOKEN"), "runtime-config-records-table__value").props.title).toBe("sk-live");
});

it("says on the row whether copying a value's name worked, and a refused copy raises nothing", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { root } = await mountRows();
  const copyOf = (key) => all(rowOf(root, key)).find((one) => one.tag === "button");
  await copyOf("API_URL").props.onClick();
  await Vue.nextTick();
  expect(classed(rowOf(root, "API_URL"), "runtime-config-records-table__copy-note")).toMatchObject({ props: { role: "status" } });
  expect(textOf(classed(rowOf(root, "API_URL"), "runtime-config-records-table__copy-note"))).toBe("Copied API_URL.");

  writeText.mockRejectedValueOnce(Object.assign(new Error("Document is not focused."), { name: "NotAllowedError" }));
  await expect(copyOf("API_TOKEN").props.onClick()).resolves.toBeUndefined();
  await Vue.nextTick();
  expect(classed(rowOf(root, "API_URL"), "runtime-config-records-table__copy-note")).toBeUndefined();
  expect(textOf(classed(rowOf(root, "API_TOKEN"), "runtime-config-records-table__copy-note")))
    .toBe("The browser would not copy it. Select API_TOKEN here and copy it yourself.");
});

it("labels a linked value without a label as Linked, with its label as the title", async () => {
  const { root } = await mountRows({ records: [STRIPE_KEY, { ...STRIPE_KEY, key: "MAIL_KEY", label: "" }] });
  expect(classed(rowOf(root, "STRIPE_KEY"), "runtime-config-records-table__value").props.title).toBe("From Saved values: Stripe");
  expect(textOf(rowOf(root, "MAIL_KEY"))).toBe("MAIL_KEY Linked Secret");
});

it("opens a value with line breaks empty, as a one-line field would silently drop them from an edit", async () => {
  const CERT = { editable: true, key: "CERT", scope: "dev", source: "user", value: "-----BEGIN-----\nabc\r\n-----END-----", valuePresent: true };
  const { root } = await mountRows({ records: [CERT] });
  named(root, "Edit CERT").props.onClick();
  await Vue.nextTick();
  expect(editorOf(rowOf(root, "CERT")).props.modelValue).toBe("");
  expect(buttonSaying(rowOf(root, "CERT"), "Save").props.disabled).toBe(true);
});

it("moves focus into the editor on Edit, and back to that row's Edit button on Cancel, Escape and Save", async () => {
  const focused = [];
  vi.stubGlobal("CSS", { escape: (text) => text });
  vi.stubGlobal("document", { querySelector: (selector) => ({ focus: () => focused.push(selector) }) });
  const { root } = await mountRows();
  const editButton = (key) => `[data-edit-for="${named(root, `Edit ${key}`).props.dataEditFor}"]`;
  const open = async (key) => {
    named(root, `Edit ${key}`).props.onClick();
    await Vue.nextTick();
    expect(editorOf(rowOf(root, key)).props.autofocus).toBe("");
  };

  await open("API_URL");
  buttonSaying(rowOf(root, "API_URL"), "Cancel").props.onClick();
  await Vue.nextTick();
  expect(focused).toEqual([editButton("API_URL")]);

  await open("API_TOKEN");
  all(rowOf(root, "API_TOKEN")).find((one) => typeof one.props.onKeydown === "function").props.onKeydown({ key: "Escape" });
  await Vue.nextTick();
  expect(focused).toEqual([editButton("API_URL"), editButton("API_TOKEN")]);

  await open("API_URL");
  editorOf(rowOf(root, "API_URL")).props["onUpdate:modelValue"]("https://new.example.test");
  await Vue.nextTick();
  await buttonSaying(rowOf(root, "API_URL"), "Save").props.onClick();
  await Vue.nextTick();
  expect(focused).toEqual([editButton("API_URL"), editButton("API_TOKEN"), editButton("API_URL")]);
  expect(editButton("API_URL")).toBe('[data-edit-for="dev:API_URL"]');
});
