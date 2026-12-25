import { defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, expect, it } from "vitest";
import NewFileDialog from "../../src/components/studio/vibe64-session/Vibe64SourceNewFileDialog.vue";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

// New file as the person sees it (Quality pass, 25 Dec 2026): the dialog cannot be dismissed while the file is being
// created, a path that cannot be created says so beside the field as it is typed, and a refusal goes once the name changes.
compileClientRender(NewFileDialog, new URL("../../src/components/studio/vibe64-session/Vibe64SourceNewFileDialog.vue", import.meta.url).pathname,
  "source-new-file-dialog-states-test");

const REFUSAL = "Enter a nested file path without absolute or parent-directory segments.";
let app = null;
afterEach(() => {
  app?.unmount();
  app = null;
});

const stub = (tag) => defineComponent({ name: tag, inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h(tag, attrs, slots.default?.()) });

async function mount({ createFile = async () => true } = {}) {
  const editor = { creatingFile: ref(false), createFile, createFileError: ref("") };
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = createTreeRenderer({ camelizeProps: true }).createApp(NewFileDialog, { editor });
  for (const name of ["VDialog", "VCard", "VCardTitle", "VCardText", "VCardActions", "VAlert", "VTextField", "VBtn", "VSpacer"]) {
    app.component(name, stub(name.replace(/^V/u, "v-").replace(/([a-z])([A-Z])/gu, "$1-$2").toLowerCase()));
  }
  app.provide(ssrContextKey, { modules: new Set() });
  const dialog = app.mount(root);
  dialog.open("src");
  await nextTick();
  const find = (tag) => allNodes(root).find((node) => node.tag === tag);
  const buttons = () => allNodes(root).filter((node) => node.tag === "v-btn");
  const type = async (name) => { find("v-text-field").props["onUpdate:modelValue"](name); await nextTick(); };
  return { buttons, editor, find, root, type };
}

it("cannot be dismissed while the file is being created, and can be otherwise", async () => {
  const { editor, find } = await mount();
  expect(find("v-dialog").props.persistent).toBe(false);
  editor.creatingFile.value = true;
  await nextTick();
  expect(find("v-dialog").props.persistent).toBe(true);
});

it("says beside the field why a path cannot be created, as soon as it is typed", async () => {
  const { buttons, find, root, type } = await mount();
  expect(find("v-text-field").props.errorMessages).toBe("");
  for (const typed of ["../x", "/etc/x", "a/../b", ".."]) {
    await type(typed);
    expect(find("v-text-field").props.errorMessages, typed).toBe(REFUSAL);
    expect(buttons().find((button) => textOf(button).trim() === "Create").props.disabled, typed).toBe(true);
  }
  await type("src/ok.js");
  expect(find("v-text-field").props.errorMessages).toBe("");
  await type("   ");
  expect(find("v-text-field").props.errorMessages).toBe("");
  // Enter on a refused path adds no second copy of the message above the field.
  await type("../x");
  find("v-text-field").props.onKeydown({ key: "Enter", preventDefault() {} });
  await nextTick();
  expect(allNodes(root).some((node) => node.tag === "v-alert")).toBe(false);
});

it("takes a refusal off the dialog once the name is changed", async () => {
  const { find, root, type, editor } = await mount({ createFile: async () => false });
  editor.createFileError.value = "That file already exists.";
  await type("a.js");
  find("v-text-field").props.onKeydown({ key: "Enter", preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  expect(textOf(root)).toContain("That file already exists.");
  await type("b.js");
  expect(textOf(root)).not.toContain("That file already exists.");
});
