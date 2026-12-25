import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToString } from "@vue/server-renderer";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthrough("button") }));
vi.mock("vuetify/components/VChip", () => ({ VChip: passthrough("span") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthrough("i") }));
vi.mock("vuetify/components/VList", () => ({ VList: passthrough("div"), VListItem: passthrough("div") }));
vi.mock("vuetify/components/VMenu", () => ({ VMenu: passthrough("div") }));
vi.mock("vuetify/components/VSheet", () => ({ VSheet: passthrough("section") }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({
  LongTextPreviewBlocks: defineComponent({
    props: { blocks: { required: true, type: Array } },
    setup(props) {
      return () => h("div", props.blocks.map((block) => block.text).join("\n"));
    }
  })
}));

function passthrough(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, [slots.activator?.({ props: {} }), slots.default?.()].filter(Boolean));
    }
  });
}

import Vibe64SessionFacts from "../../src/components/studio/vibe64-session/Vibe64SessionFacts.vue";
import Vibe64SourceEditorHeader from "../../src/components/studio/vibe64-session/Vibe64SourceEditorHeader.vue";
import Vibe64SourceExplanationDocument from "../../src/components/studio/vibe64-session/Vibe64SourceExplanationDocument.vue";

// Small states of the session's detail and source editor chrome, Quality pass 25 Dec 2026: an icon-only link has a name,
// a refused save is said where a phone shows it, a disabled Retry says why, and a keyboard's focus and a finger's touch
// have their sizes.
const componentPath = (name) => fileURLToPath(new URL(`../../src/components/studio/vibe64-session/${name}`, import.meta.url));

function render(component, props) {
  return renderToString(createSSRApp(component, props));
}

describe("session details", () => {
  it("names every icon-only open-link button by its fact, as the copy button is named", async () => {
    const html = await render(Vibe64SessionFacts, {
      facts: [
        { key: "pr", label: "Pull request", value: "#12", href: "https://example.test/pr/12", icon: "$x" },
        { key: "branch", label: "Branch", value: "main", copyValue: "main", icon: "$x" }
      ]
    });
    const open = html.match(/<button[^>]*aria-label="Open Pull request in a new tab"[^>]*>/u)?.[0] || "";
    expect(open).toContain('title="Open Pull request in a new tab"');
    expect(open).toContain('href="https://example.test/pr/12"');
    expect(html).toContain('aria-label="Copy Branch"');
    expect(html).not.toContain("Open Branch");
  });
});

describe("source editor header on a phone", () => {
  const editor = (saveError = "") => ({
    dirty: ref(true), explanationBusy: ref(false), explanationClosing: ref(false), loadingFile: ref(false), loadingPath: ref(""),
    loadingTree: ref(false), saveError: ref(saveError), saveNow() {}, saving: ref(false), selectedPath: ref("src/a.js"),
    statusLabel: ref(saveError || "Unsaved")
  });
  const header = (props) => render(Vibe64SourceEditorHeader, { displayedPath: "src/a.js", selectedFileName: "a.js", ...props });

  it("says a refused save in its header, not only inside the actions menu", async () => {
    const html = await header({ editor: editor("Source file could not be saved."), mobile: true });
    expect(html).toMatch(/<p[^>]*role="alert"[^>]*data-vibe64-source-save-error[^>]*>\s*Source file could not be saved\.\s*<\/p>/u);
  });

  it("shows no alert while the file saves, and none on a desktop, where the status line says it", async () => {
    expect(await header({ editor: editor(""), mobile: true })).not.toContain("data-vibe64-source-save-error");
    const desktop = await header({ editor: editor("Source file could not be saved."), mobile: false });
    expect(desktop).not.toContain("data-vibe64-source-save-error");
    expect(desktop).toContain("vibe64-source-editor__status--error");
  });
});

describe("explanation document", () => {
  const failed = { id: "e1", status: "failed", messages: [{ id: "m1", role: "assistant", status: "failed", text: "The AI stopped." }] };
  // The Retry button's opening tag, wherever the markup puts its attributes.
  const retry = (html) => {
    const button = html.split("<button").find((part) => part.split("</button>")[0].includes("Retry")) || "";
    return button.slice(0, button.indexOf(">") + 1);
  };

  it("says why Retry is disabled when the AI is unavailable, and announces the failure as an alert", async () => {
    const html = await render(Vibe64SourceExplanationDocument, {
      assistantAvailable: false, assistantUnavailableMessage: "Reconnect the assistant account.", explanation: failed
    });
    expect(retry(html)).not.toBe("");
    expect(retry(html)).toContain("disabled");
    expect(html).toMatch(/<p[^>]*data-source-explanation-unavailable[^>]*>\s*Reconnect the assistant account\.\s*<\/p>/u);
    expect(html).toMatch(/<div[^>]*role="alert"[^>]*>\s*<span[^>]*>The AI stopped\.<\/span>/u);
  });

  it("has a plain reason of its own when the host gives none, and none while Retry is available", async () => {
    const html = await render(Vibe64SourceExplanationDocument, { assistantAvailable: false, explanation: failed });
    expect(html).toContain("The AI connection is unavailable. Reconnect it, then choose Retry.");
    const available = await render(Vibe64SourceExplanationDocument, { assistantAvailable: true, explanation: failed });
    expect(available).not.toContain("data-source-explanation-unavailable");
    expect(retry(available)).not.toBe("");
    expect(retry(available)).not.toContain("disabled");
  });

  it("keeps a stopped generation a status, not an alert", async () => {
    const html = await render(Vibe64SourceExplanationDocument, { explanation: { id: "e2", status: "stopped" } });
    expect(html).toContain("Generation stopped.");
    expect(html).toMatch(/<div[^>]*role="status"/u);
    expect(html).not.toContain('role="alert"');
  });
});

describe("styles for keyboard and touch", () => {
  const style = (name) => readFileSync(componentPath(name), "utf8").match(/<style[^>]*>([\s\S]*)<\/style>/u)[1];

  it("draws a visible focus ring on the collapsed panel's rail button", () => {
    const css = style("Vibe64SourceEditorSideRail.vue");
    const focus = css.match(/\.vibe64-source-editor__side-rail:focus-visible \{([^}]*)\}/gu)?.join("\n") || "";
    expect(focus).toMatch(/outline: 2px solid rgb\(var\(--v-theme-primary\)\)/u);
    expect(focus).not.toMatch(/outline: 0/u);
  });

  it("makes the chat tab's rename, close and new buttons 3rem on touch screens", () => {
    const coarse = style("Vibe64TemporaryAiTabs.vue").match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/u)?.[1] || "";
    for (const name of ["tab-select", "tab-rename", "tab-close", "new-task"]) expect(coarse).toContain(`.vibe64-temporary-ai__${name}`);
    expect(coarse).toMatch(/min-height: 3rem !important;\s*min-width: 3rem !important;/u);
  });
});
