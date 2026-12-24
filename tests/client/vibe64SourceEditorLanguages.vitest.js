import { jsxLanguage, tsxLanguage, typescriptLanguage } from "@codemirror/lang-javascript";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import {
  languageExtension,
  sourceEditorLineWrappingExtension
} from "../../src/lib/vibe64SourceEditorLanguages.js";
import {
  sourceExplanationMessages,
  sourceRangeDisplayLabel,
  sourceRangeLineSuffix,
  sourceRangePathDisplayLabel
} from "../../src/lib/vibe64SourceExplanationDisplay.js";
import { sourceEditorPathIsMarkdown } from "../../src/lib/vibe64SourceFilePaths.js";

function syntaxNodeNames(filePath, doc) {
  const state = EditorState.create({ doc, extensions: [languageExtension(filePath)] });
  const names = new Set();
  ensureSyntaxTree(state, doc.length, 4_000)?.iterate({ enter: (node) => { names.add(node.name); } });
  return names;
}

describe("how Files opens a file from its path", () => {
  it("chooses each file's language from its extension, whatever its case", () => {
    expect(languageExtension("src/App.JSX").language).toBe(jsxLanguage);
    expect(languageExtension("server/index.mjs").language).toBe(jsxLanguage);
    expect(languageExtension("src/types.ts").language).toBe(typescriptLanguage);
    expect(languageExtension("src/View.tsx").language).toBe(tsxLanguage);
    // A legacy stream mode (shell) is a Language itself, the others a LanguageSupport holding one.
    const languageName = (filePath) => {
      const extension = languageExtension(filePath);
      return (extension.language || extension).name;
    };
    expect(Object.fromEntries([
      "index.html", "logo.svg", "package.json", "main.cpp", "include/app.h", "bin/setup.sh", "README.md", "notes.todo",
      "TODO", "docs/todo"
    ].map((filePath) => [filePath, languageName(filePath)]))).toEqual({
      "README.md": "markdown",
      TODO: "markdown",
      "bin/setup.sh": "shell",
      "docs/todo": "markdown",
      "include/app.h": "cpp",
      "index.html": "html",
      "logo.svg": "html",
      "main.cpp": "cpp",
      "notes.todo": "markdown",
      "package.json": "json"
    });
    expect(languageExtension("Makefile")).toEqual([]);
    expect(languageExtension("")).toEqual([]);
  });

  it("parses a Vue file's TypeScript script as TypeScript", () => {
    expect(languageExtension("src/App.vue").language?.name).toBe("html");
    expect(syntaxNodeNames("src/App.vue", "<script lang=\"ts\">\nlet count: number = 1;\n</script>\n").has("TypeAnnotation"))
      .toBe(true);
  });

  it("wraps long lines only in Markdown documents, TODO files included", () => {
    for (const filePath of ["README.md", "docs/guide.markdown", "notes.todo", "TODO", "docs/TODO"]) {
      expect(sourceEditorPathIsMarkdown(filePath)).toBe(true);
      expect(sourceEditorLineWrappingExtension(filePath)).toBe(EditorView.lineWrapping);
    }
    for (const filePath of ["src/app.js", "todo.js", "src/todos", "README"]) {
      expect(sourceEditorPathIsMarkdown(filePath)).toBe(false);
      expect(sourceEditorLineWrappingExtension(filePath)).toEqual([]);
    }
  });
});

describe("how a source explanation names what it explains", () => {
  it("labels a range by its path and lines", () => {
    expect(sourceRangeLineSuffix({ endLine: 3, startLine: 3 })).toBe(":3");
    expect(sourceRangeLineSuffix({ endLine: 20, startLine: 12 })).toBe(":12-20");
    expect(sourceRangeLineSuffix({ startLine: 5 })).toBe(":5");
    expect(sourceRangeLineSuffix({ endLine: 4, startLine: 0 })).toBe("");
    expect(sourceRangeDisplayLabel({ endLine: 20, path: "./src\\app.js", startLine: 12 })).toBe("src/app.js:12-20");
    expect(sourceRangeDisplayLabel({})).toBe("Source");
    expect(sourceRangePathDisplayLabel({})).toBe("Source");
    expect(sourceRangePathDisplayLabel({ path: "src/app.js" })).toBe("src/app.js");
    const longPath = "packages/storefront/src/components/checkout/CartSummary.vue";
    expect(sourceRangePathDisplayLabel({ path: longPath })).toBe(`...${longPath.slice(-36)}`);
  });

  it("reads an older explanation as its answer followed by its follow-ups", () => {
    const followup = { id: "f1", role: "user", text: "Why?" };
    expect(sourceExplanationMessages({ body: "It adds.", followups: [followup] })).toEqual([
      { id: "body", role: "assistant", text: "It adds." },
      followup
    ]);
    const messages = [{ id: "m1", role: "assistant", text: "Now." }];
    expect(sourceExplanationMessages({ body: "Old.", messages })).toBe(messages);
    expect(sourceExplanationMessages(null)).toEqual([]);
  });
});
