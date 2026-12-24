// How the selected source file is shown. An AI explanation is requested for a file or a symbol only when the file is as
// saved, the assistant is available, nothing is already being explained and no current explanation exists (unless the
// person forces one); Markdown shows with its images read from the session's files and its links opened by kind; and
// an image previews from the session's download.
import { effectScope, nextTick, reactive, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@local/vibe64-system-graph/client", () => ({
  useVibe64SystemGraph: () => { throw new Error("The architecture facts were given, so no graph is read."); }
}));

import { useVibe64SourceFilePresentation } from "../../src/composables/useVibe64SourceFilePresentation.js";

const SESSIONS = "/api/app/demo/sessions";
const DOWNLOAD = `${SESSIONS}/s1/source-editor/download`;
const scopes = [];

const architecture = () => ({
  files: [{ id: "f1", path: "src/a.js", hash: "sha256:abc" }],
  symbols: [
    { id: "sym1", fileId: "f1", visibility: "public", name: "run", parameters: [], start: { line: 2, column: 1 }, end: { line: 3, column: 5 } },
    { id: "sym2", fileId: "f1", visibility: "public", name: "value", start: { line: 1, column: 1 }, end: { line: 1, column: 4 } }
  ]
});

function setup(propOverrides = {}) {
  const editor = {
    activeExplanation: ref(null),
    dirty: ref(false),
    downloadOnlyFile: ref(null),
    explainSelection: vi.fn(),
    explanationBusy: ref(false),
    explanationClosing: ref(false),
    interpretations: ref([]),
    loadingFile: ref(false),
    openFile: vi.fn(),
    savedHash: ref("abc"),
    selectedPath: ref("src/a.js"),
    text: ref("line1\nbody\nxyz")
  };
  const props = reactive({
    active: true,
    architectureFacts: architecture(),
    assistantAvailable: true,
    codeFocusMode: false,
    openRequest: null,
    projectSlug: "demo",
    sessionId: "s1",
    sessionsApiPath: SESSIONS,
    singleFile: false,
    ...propOverrides
  });
  const onInterfaceLocation = vi.fn();
  const scope = effectScope();
  scopes.push(scope);
  const presentation = scope.run(() => useVibe64SourceFilePresentation({ editor, onInterfaceLocation, props }));
  return { editor, onInterfaceLocation, presentation, props };
}

const currentRecord = (overrides = {}) => ({
  path: "src/a.js", scope: "file", symbolId: "", presentation: "description", status: "current", fileHash: "abc", ...overrides
});

beforeEach(() => vi.stubGlobal("open", vi.fn()));
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  vi.unstubAllGlobals();
});

describe("presentFileOverview", () => {
  it("asks for the explanation of the whole file, with the hash it was saved at", () => {
    const { editor, presentation } = setup();
    presentation.presentFileOverview();
    expect(editor.explainSelection).toHaveBeenCalledExactlyOnceWith({
      scope: "file", presentation: "description", force: false, expectedHash: "abc",
      startLine: 1, startColumn: 1, endLine: 3, endColumn: 4
    });
  });

  it.each([
    ["the file has unsaved edits", (editor) => { editor.dirty.value = true; }],
    ["an explanation is already being written", (editor) => { editor.explanationBusy.value = true; }],
    ["an explanation is closing", (editor) => { editor.explanationClosing.value = true; }],
    ["no file is selected", (editor) => { editor.selectedPath.value = ""; }],
    ["a current explanation exists", (editor) => { editor.interpretations.value = [currentRecord()]; }]
  ])("asks for nothing when %s", (_name, arrange) => {
    const { editor, presentation } = setup();
    arrange(editor);
    presentation.presentFileOverview();
    expect(editor.explainSelection).not.toHaveBeenCalled();
  });

  it("asks for nothing when the assistant is unavailable", () => {
    const { editor, presentation } = setup({ assistantAvailable: false });
    presentation.presentFileOverview();
    expect(editor.explainSelection).not.toHaveBeenCalled();
  });

  it("ignores an explanation of another file, scope, presentation or saved text", () => {
    const { editor, presentation } = setup();
    editor.interpretations.value = [
      currentRecord({ path: "src/b.js" }), currentRecord({ scope: "selection" }), currentRecord({ presentation: "steps" }),
      currentRecord({ fileHash: "old" }), currentRecord({ status: "stale" }), currentRecord({ symbolId: "sym1" })
    ];
    presentation.presentFileOverview();
    expect(editor.explainSelection).toHaveBeenCalledOnce();
  });

  it("asks again when forced over a current explanation, but never for a file with unsaved edits", () => {
    const { editor, presentation } = setup();
    editor.interpretations.value = [currentRecord()];
    presentation.presentFileOverview(true);
    expect(editor.explainSelection).toHaveBeenCalledWith(expect.objectContaining({ force: true, scope: "file" }));
    editor.explainSelection.mockClear();
    editor.dirty.value = true;
    presentation.presentFileOverview(true);
    expect(editor.explainSelection).not.toHaveBeenCalled();
  });
});

describe("presentInterfaceSymbol", () => {
  const stepsRecord = (overrides = {}) => currentRecord({ scope: "selection", symbolId: "sym1", presentation: "steps", ...overrides });

  it("asks for the steps of the chosen symbol, over its own range", () => {
    const { editor, presentation } = setup();
    presentation.selectInterfaceSymbol("sym1");
    presentation.presentInterfaceSymbol("steps");
    expect(editor.explainSelection).toHaveBeenCalledExactlyOnceWith({
      scope: "selection", symbolId: "sym1", presentation: "steps", force: false, expectedHash: "abc",
      startLine: 2, startColumn: 1, endLine: 3, endColumn: 5
    });
  });

  it("only switches the view for the description, and for a symbol that takes no parameters", () => {
    const { editor, presentation } = setup();
    presentation.selectInterfaceSymbol("sym1");
    presentation.presentInterfaceSymbol("description");
    expect(presentation.symbolPresentation.value).toBe("description");
    presentation.selectInterfaceSymbol("sym2");
    presentation.presentInterfaceSymbol("steps");
    expect(presentation.symbolPresentation.value).toBe("steps");
    expect(editor.explainSelection).not.toHaveBeenCalled();
  });

  it.each([
    ["the file has unsaved edits", (editor) => { editor.dirty.value = true; }],
    ["the saved text differs from the one the architecture was read from", (editor) => { editor.savedHash.value = "changed"; }],
    ["an explanation is being written", (editor) => { editor.explanationBusy.value = true; }],
    ["an explanation is closing", (editor) => { editor.explanationClosing.value = true; }],
    ["a current explanation exists", (editor) => { editor.interpretations.value = [stepsRecord()]; }]
  ])("asks for nothing when %s", (_name, arrange) => {
    const { editor, presentation } = setup();
    arrange(editor);
    presentation.selectInterfaceSymbol("sym1");
    presentation.presentInterfaceSymbol("steps");
    expect(editor.explainSelection).not.toHaveBeenCalled();
  });

  it("asks for nothing when the assistant is unavailable, and asks again when forced over a current explanation", () => {
    const off = setup({ assistantAvailable: false });
    off.presentation.selectInterfaceSymbol("sym1");
    off.presentation.presentInterfaceSymbol("steps");
    expect(off.editor.explainSelection).not.toHaveBeenCalled();

    const { editor, presentation } = setup();
    editor.interpretations.value = [stepsRecord()];
    presentation.selectInterfaceSymbol("sym1");
    presentation.presentInterfaceSymbol("steps", true);
    expect(editor.explainSelection).toHaveBeenCalledWith(expect.objectContaining({ force: true, symbolId: "sym1" }));
  });
});

describe("Markdown", () => {
  async function openMarkdown(overrides = {}, text = "![logo](img/logo.png)\n\n![far](https://cdn.test/y.png)\n\n[guide](guide.md)") {
    const view = setup(overrides);
    view.editor.selectedPath.value = "docs/README.md";
    view.editor.text.value = text;
    await nextTick();
    return view;
  }

  it("opens a Markdown file rendered, with relative images read from the session's files", async () => {
    const { presentation } = await openMarkdown();
    expect(presentation.filePresentation.value).toBe("rendered");
    expect(presentation.markdownRenderable.value).toBe(true);
    const html = presentation.renderedMarkdownHtml.value;
    expect(html).toContain(`src="${DOWNLOAD}?path=docs%2Fimg%2Flogo.png"`);
    expect(html).toContain('src="https://cdn.test/y.png"');
    expect(html).toContain('href="guide.md"');
  });

  it("opens it as code when the code was asked for, and renders nothing then", async () => {
    const { presentation } = await openMarkdown({ codeFocusMode: true });
    expect(presentation.filePresentation.value).toBe("code");
    expect(presentation.renderedMarkdownHtml.value).toBe("");
  });

  it("keeps an embedded single-file view on the interface, with nothing rendered", async () => {
    const { presentation } = await openMarkdown({ singleFile: true });
    expect(presentation.markdownRenderable.value).toBe(false);
    expect(presentation.filePresentation.value).toBe("interface");
    expect(presentation.renderedMarkdownHtml.value).toBe("");
  });

  it("opens a file that is not Markdown on its interface", async () => {
    const { editor, presentation } = setup();
    editor.selectedPath.value = "src/b.js";
    await nextTick();
    expect(presentation.filePresentation.value).toBe("interface");
    expect(presentation.renderedMarkdownHtml.value).toBe("");
  });

  describe("a link", () => {
    const click = (href) => {
      const anchor = href === null ? null : { getAttribute: () => href };
      return { preventDefault: vi.fn(), target: { closest: () => anchor } };
    };

    it.each(["https://example.com/x", "http://example.com", "mailto:a@example.com", "HTTPS://EXAMPLE.COM"])("to %s opens outside the editor, without its opener", async (href) => {
      const { editor, presentation } = await openMarkdown();
      const event = click(` ${href} `);
      presentation.openMarkdownLink(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(globalThis.open).toHaveBeenCalledExactlyOnceWith(href, "_blank", "noopener,noreferrer");
      expect(editor.openFile).not.toHaveBeenCalled();
    });

    it("to another file in the session opens that file, relative to the document", async () => {
      const { editor, presentation } = await openMarkdown();
      const event = click("../src/b.js#top");
      presentation.openMarkdownLink(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(editor.openFile).toHaveBeenCalledExactlyOnceWith("src/b.js");
      expect(globalThis.open).not.toHaveBeenCalled();
    });

    it("that climbs out of the session's files opens nothing", async () => {
      const { editor, presentation } = await openMarkdown();
      const event = click("../../../etc/passwd");
      presentation.openMarkdownLink(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(editor.openFile).not.toHaveBeenCalled();
      expect(globalThis.open).not.toHaveBeenCalled();
    });

    it("is left alone when the click was not on a link", async () => {
      const { editor, presentation } = await openMarkdown();
      const event = click(null);
      presentation.openMarkdownLink(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(editor.openFile).not.toHaveBeenCalled();
    });
  });
});

describe("imagePreviewUrl", () => {
  it("is the inline download of an image the editor could not open as text", () => {
    const { editor, presentation } = setup();
    editor.downloadOnlyFile.value = { path: "img/logo.png" };
    expect(presentation.imagePreviewUrl.value).toBe(`${DOWNLOAD}?path=img%2Flogo.png&inline=1`);
  });

  it("is empty for a file that is not an image, and while the file is loading", () => {
    const { editor, presentation } = setup();
    editor.downloadOnlyFile.value = { path: "dist/app.zip" };
    expect(presentation.imagePreviewUrl.value).toBe("");
    editor.downloadOnlyFile.value = { path: "img/logo.png" };
    editor.loadingFile.value = true;
    expect(presentation.imagePreviewUrl.value).toBe("");
  });

  it("is the saved SVG when its image view is chosen, and empty in the code view", async () => {
    const { editor, presentation } = setup();
    editor.selectedPath.value = "img/mark.svg";
    await nextTick();
    expect(presentation.svgRenderable.value).toBe(true);
    expect(presentation.filePresentation.value).toBe("rendered");
    expect(presentation.imagePreviewUrl.value).toBe(`${DOWNLOAD}?path=img%2Fmark.svg&inline=1`);
    presentation.filePresentation.value = "code";
    expect(presentation.imagePreviewUrl.value).toBe("");
  });
});
