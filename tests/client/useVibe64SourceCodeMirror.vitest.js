// The Files editor reuses one CodeMirror view for every file it opens. Loading
// a file (another one, or the open one reloaded after someone else saved it) is
// not the person's edit: Undo right after it must leave the loaded text alone,
// since any change there is autosaved to the open file's path.
import { createRenderer, nextTick, ref, shallowRef, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

// Client tests have no DOM, so the view is a stand-in that keeps a real
// EditorState (with the composable's own history and update listener) and
// applies transactions as CodeMirror's view does.
vi.mock("@codemirror/view", async (importOriginal) => {
  const actual = await importOriginal();
  const { Transaction } = await import("@codemirror/state");
  class StandInEditorView {
    constructor({ state }) {
      this.state = state;
      // Commands such as undo take `{ state, dispatch }` apart, as CodeMirror's own view allows.
      this.dispatch = this.dispatch.bind(this);
    }

    dispatch(...specs) {
      const transaction = specs[0] instanceof Transaction ? specs[0] : this.state.update(...specs);
      this.state = transaction.state;
      for (const listener of this.state.facet(actual.EditorView.updateListener)) {
        listener({ docChanged: transaction.docChanged, state: this.state, transactions: [transaction] });
      }
    }

    setState(state) {
      this.state = state;
    }

    scrollSnapshot() {
      return { map: () => null };
    }

    requestMeasure() {}

    focus() {}

    destroy() {}
  }
  for (const key of Object.getOwnPropertyNames(actual.EditorView)) {
    if (!Object.hasOwn(StandInEditorView, key)) {
      Object.defineProperty(StandInEditorView, key, Object.getOwnPropertyDescriptor(actual.EditorView, key));
    }
  }
  return { ...actual, EditorView: StandInEditorView };
});

const { useVibe64SourceCodeMirror } = await import("../../src/composables/useVibe64SourceCodeMirror.js");
const { EditorView } = await import("@codemirror/view");

let app = null;
afterEach(() => {
  app?.unmount();
  app = null;
});

function sourceEditor({ path, text }) {
  return {
    cursorRequest: ref(null),
    loadedVersion: ref(1),
    openReferencedSourcePath: vi.fn(),
    selectedPath: ref(path),
    text: ref(text),
    updateText: vi.fn()
  };
}

function mountCodeMirror(editor) {
  const viewRef = shallowRef(null);
  let commands = null;
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({
    setup() {
      commands = useVibe64SourceCodeMirror({
        active: () => true,
        editor,
        element: ref({}),
        filePresentation: ref("code"),
        sourcePathClickWithoutModifier: () => false,
        viewRef
      });
      return () => null;
    }
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { commands, viewRef };
}

async function load(editor, { path = editor.selectedPath.value, text }) {
  editor.selectedPath.value = path;
  editor.text.value = text;
  editor.loadedVersion.value += 1;
  await nextTick();
}

function type(viewRef, insert) {
  viewRef.value.dispatch({ changes: { from: 0, insert }, userEvent: "input.type" });
}

describe("useVibe64SourceCodeMirror", () => {
  it("names the editable text area after the open file, and renames it when another file opens", async () => {
    const label = (viewRef) => viewRef.value.state.facet(EditorView.contentAttributes)
      .map((attributes) => attributes["aria-label"]).find(Boolean);
    const editor = sourceEditor({ path: "src/a.js", text: "alpha\n" });
    const { viewRef } = mountCodeMirror(editor);
    expect(label(viewRef)).toBe("Editing src/a.js");
    await load(editor, { path: "src/b.js", text: "beta\n" });
    expect(label(viewRef)).toBe("Editing src/b.js");
  });

  it("keeps Undo right after opening another file from putting the previous file's text into it", async () => {
    const editor = sourceEditor({ path: "src/a.js", text: "alpha\n" });
    const { commands, viewRef } = mountCodeMirror(editor);
    type(viewRef, "// edited\n");
    await load(editor, { path: "src/b.js", text: "beta\n" });
    editor.updateText.mockClear();

    commands.runEditorCommand("undo");

    expect(viewRef.value.state.doc.toString()).toBe("beta\n");
    expect(editor.updateText).not.toHaveBeenCalled();
  });

  it("keeps Undo after the open file is reloaded from reverting the text someone else saved", async () => {
    const editor = sourceEditor({ path: "src/a.js", text: "alpha\n" });
    const { commands, viewRef } = mountCodeMirror(editor);
    await load(editor, { text: "alpha\nsaved by the agent\n" });

    commands.runEditorCommand("undo");

    expect(viewRef.value.state.doc.toString()).toBe("alpha\nsaved by the agent\n");
    expect(editor.updateText).not.toHaveBeenCalled();
  });

  it("keeps Undo from reaching an earlier session's edits when the same path opens again in another session", async () => {
    const editor = sourceEditor({ path: "src/a.js", text: "alpha\n" });
    const { commands, viewRef } = mountCodeMirror(editor);
    type(viewRef, "// edited\n");
    // The editor forgets its file when the session changes, then opens the same path there.
    editor.selectedPath.value = "";
    editor.text.value = "";
    await load(editor, { path: "src/a.js", text: "// edited\nalpha\n" });
    editor.updateText.mockClear();

    commands.runEditorCommand("undo");

    expect(viewRef.value.state.doc.toString()).toBe("// edited\nalpha\n");
    expect(editor.updateText).not.toHaveBeenCalled();
  });

  it("still undoes the person's own edits in the file it opened, back to its loaded text", async () => {
    const editor = sourceEditor({ path: "src/a.js", text: "alpha\n" });
    const { commands, viewRef } = mountCodeMirror(editor);
    await load(editor, { path: "src/b.js", text: "beta\n" });
    type(viewRef, "// edited\n");
    expect(editor.updateText).toHaveBeenCalledTimes(1);

    commands.runEditorCommand("undo");

    expect(viewRef.value.state.doc.toString()).toBe("beta\n");
    expect(editor.updateText).toHaveBeenCalledTimes(2);
  });
});
