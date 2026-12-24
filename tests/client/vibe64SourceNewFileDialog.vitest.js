import { createRenderer, ref, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import NewFileDialog from "../../src/components/studio/vibe64-session/Vibe64SourceNewFileDialog.vue";

// New file: the path the person types is checked here before it is sent. An empty, absolute, "." or ".." path is
// refused with the dialog's own words and never reaches the editor; a valid one is created inside the folder the dialog
// was opened for, and the dialog hears the editor's refusal and stays open.

let app = null;
afterEach(() => {
  app?.unmount();
  app = null;
});

function mount({ createFile = vi.fn(async () => true) } = {}) {
  const editor = { creatingFile: ref(false), createFile, createFileError: ref("") };
  const created = vi.fn();
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...NewFileDialog, render: () => null }, { editor, onCreated: created });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { created, editor, state: app._instance.setupState };
}

const REFUSAL = "Enter a nested file path without absolute or parent-directory segments.";

it("names the folder it was opened for, or the source root", () => {
  const { state } = mount();
  state.open("src/components");
  expect(state.newFileDialogOpen).toBe(true);
  expect(state.newFileDirectoryLabel).toBe("Create in src/components");
  state.open("");
  expect(state.newFileDirectoryLabel).toBe("Create in source root");
  expect(state.newFileName).toBe("");
});

it.each([
  ["a parent segment", "../x"],
  ["a parent segment in the middle", "a/../x"],
  ["a current-directory segment", "a/./x"],
  ["an absolute path", "/x"],
  ["only a parent segment", ".."]
])("refuses %s with its message and sends nothing to the editor", async (_name, typed) => {
  const { created, editor, state } = mount();
  state.open("src");
  state.newFileName = typed;
  expect(state.newFilePath).toBe("");
  expect(state.newFileCreateDisabled).toBe(true);
  await state.submitNewFile();
  expect(state.newFileError).toBe(REFUSAL);
  expect(editor.createFile).not.toHaveBeenCalled();
  expect(created).not.toHaveBeenCalled();
  expect(state.newFileDialogOpen).toBe(true);
});

it("refuses an empty name without a message, and sends nothing", async () => {
  const { editor, state } = mount();
  state.open("src");
  state.newFileName = "   ";
  expect(state.newFileCreateDisabled).toBe(true);
  await state.submitNewFile();
  expect(state.newFileError).toBe("");
  expect(editor.createFile).not.toHaveBeenCalled();
});

it("creates a nested path inside the folder it was opened for, tells the host, and closes", async () => {
  const { created, editor, state } = mount();
  state.open("./src");
  state.newFileName = "a/b.js/";
  expect(state.newFilePath).toBe("src/a/b.js");
  await state.submitNewFile();
  expect(editor.createFile).toHaveBeenCalledOnce();
  expect(editor.createFile).toHaveBeenCalledWith("src/a/b.js");
  expect(created).toHaveBeenCalledWith("src/a/b.js");
  expect(state.newFileDialogOpen).toBe(false);
  expect(state.newFileError).toBe("");
});

it("creates a path in the source root as typed", async () => {
  const { editor, state } = mount();
  state.open("");
  state.newFileName = "a//b.js";
  await state.submitNewFile();
  expect(editor.createFile).toHaveBeenCalledWith("a/b.js");
});

it("shows the editor's refusal and stays open when the file is not created", async () => {
  const { created, editor, state } = mount({ createFile: vi.fn(async () => false) });
  editor.createFileError.value = "That file already exists.";
  state.open("src");
  state.newFileName = "a.js";
  await state.submitNewFile();
  expect(state.newFileError).toBe("That file already exists.");
  expect(state.newFileDialogOpen).toBe(true);
  expect(created).not.toHaveBeenCalled();
  editor.createFileError.value = "";
  await state.submitNewFile();
  expect(state.newFileError).toBe("Source file could not be created.");
});

it("does not send a second create or close while one is running", async () => {
  const { editor, state } = mount();
  state.open("src");
  state.newFileName = "a.js";
  editor.creatingFile.value = true;
  expect(state.newFileCreateDisabled).toBe(true);
  await state.submitNewFile();
  state.closeNewFileDialog();
  expect(editor.createFile).not.toHaveBeenCalled();
  expect(state.newFileDialogOpen).toBe(true);
});
