import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { effectScope } from "vue";
import { compileStyle, parse } from "@vue/compiler-sfc";
import {
  VIBE64_CHAT_COLUMN_DEFAULT_WIDTH_PX,
  VIBE64_CHAT_COLUMN_STORAGE_KEY,
  constrainVibe64ChatColumnWidth,
  useVibe64ChatColumnResize,
  vibe64ChatColumnBounds,
  vibe64ChatColumnWidthForKey
} from "../../src/composables/useVibe64ChatColumnResize.js";
import { AUTOPILOT_VIEW_FILES, readAutopilotViewSource } from "./helpers/autopilotViewSource.js";

// The composable runs here without a component: its mount and unmount work is not part of these tests.
vi.mock("vue", async (importOriginal) => ({ ...await importOriginal(), onBeforeUnmount() {}, onMounted() {} }));

// A file of public's, by the path the tests name it with, whatever directory vitest starts in.
const publicFile = (relative) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

// A component's first style block, compiled as Vue serves it.
function compiledStyle(filename) {
  const style = parse(readFileSync(publicFile(filename), "utf8"), { filename }).descriptor.styles[0];
  const result = compileStyle({ filename, id: "data-v-chat-column-test", scoped: style.scoped, source: style.content });
  expect(result.errors).toEqual([]);
  return result.code;
}

// The declarations of the rule whose whole selector is `selector`, inside the `@media` block `media` when one is
// named, so a declaration of another rule never counts for it.
function ruleDeclarations(css, selector, media = "") {
  let block = css;
  if (media) {
    const open = css.indexOf("{", css.indexOf(`@media ${media} {`));
    let depth = 0;
    let close = open;
    for (; close < css.length; close += 1) {
      if (css[close] === "{") depth += 1;
      if (css[close] === "}" && (depth -= 1) === 0) break;
    }
    block = css.slice(open + 1, close);
  }
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return block.match(new RegExp(`(?:^|[{};/])\\s*${escaped}\\s*\\{([^}]*)\\}`, "u"))?.[1] ?? "";
}

function layoutElement() {
  return { getBoundingClientRect: () => ({ left: 0 }), style: { removeProperty: vi.fn(), setProperty: vi.fn() } };
}

describe("useVibe64ChatColumnResize", () => {
  it("keeps both sides useful across practical desktop widths", () => {
    expect(vibe64ChatColumnBounds(1_600)).toEqual({
      max: 720,
      min: 320
    });
    expect(vibe64ChatColumnBounds(1_000)).toEqual({
      max: 508,
      min: 320
    });
    expect(vibe64ChatColumnBounds(700)).toEqual({
      max: 320,
      min: 320
    });
  });

  it("restores only a numeric width and clamps it to the supported range", () => {
    expect(constrainVibe64ChatColumnWidth(null)).toBe(
      VIBE64_CHAT_COLUMN_DEFAULT_WIDTH_PX
    );
    expect(constrainVibe64ChatColumnWidth("500")).toBe(
      VIBE64_CHAT_COLUMN_DEFAULT_WIDTH_PX
    );
    expect(constrainVibe64ChatColumnWidth(100)).toBe(320);
    expect(constrainVibe64ChatColumnWidth(900)).toBe(720);
    expect(VIBE64_CHAT_COLUMN_STORAGE_KEY).toBe(
      "vibe64:studio-chat-column-width"
    );
  });

  it("supports precise keyboard resizing without crossing the current bounds", () => {
    const bounds = {
      max: 620,
      min: 320
    };

    expect(vibe64ChatColumnWidthForKey("ArrowLeft", 600, bounds)).toBe(584);
    expect(vibe64ChatColumnWidthForKey("ArrowRight", 610, bounds)).toBe(620);
    expect(vibe64ChatColumnWidthForKey("Home", 600, bounds)).toBe(320);
    expect(vibe64ChatColumnWidthForKey("End", 600, bounds)).toBe(620);
    expect(vibe64ChatColumnWidthForKey("Enter", 600, bounds)).toBeNull();
  });

  it("keeps the active separator style scoped away from the page body", () => {
    const filename = "src/components/studio/Vibe64SessionFrame.vue";
    const descriptor = parse(readFileSync(publicFile(filename), "utf8"), { filename }).descriptor;
    const style = descriptor.styles[0];
    const result = compileStyle({
      filename,
      id: "data-v-chat-resize-test",
      scoped: style.scoped,
      source: style.content
    });

    expect(result.errors).toEqual([]);
    expect(result.code).toContain(
      ".studio-ai-sessions__chat-column-separator--resizing[data-v-chat-resize-test]::before"
    );
    expect(result.code).not.toMatch(
      /body\.studio-home-chat-column-resizing\s*\{[^}]*background:/u
    );
    expect(result.code).not.toMatch(
      /body\.studio-home-chat-column-resizing\s*\{[^}]*width:/u
    );
    expect(result.code).not.toContain("body.studio-home-chat-column-resizing");
    expect(result.code).toMatch(
      /studio-ai-sessions--resizing[^}]*cursor:\s*col-resize/u
    );
  });

  it("draws a drag once per frame, keeps its width only when it ends, and never styles the page body", () => {
    const frames = [];
    const listeners = {};
    const stored = new Map();
    vi.stubGlobal("window", {
      addEventListener: (type, listener) => { listeners[type] = listener; },
      cancelAnimationFrame: vi.fn(),
      localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
      removeEventListener: (type) => { delete listeners[type]; },
      requestAnimationFrame: (callback) => frames.push(callback)
    });
    const heading = layoutElement();
    const body = layoutElement();
    vi.stubGlobal("document", {
      body,
      querySelector: (selector) => (selector === ".studio-home-shell-heading" ? heading : null)
    });
    const scope = effectScope();
    try {
      const resize = scope.run(() => useVibe64ChatColumnResize());
      const pane = { ...layoutElement(), clientWidth: 1_600 };
      const handle = { hasPointerCapture: () => true, releasePointerCapture: vi.fn(), setPointerCapture: vi.fn() };
      resize.separator.value = { parentElement: pane, setAttribute: vi.fn() };
      const widthsDrawn = (element) => element.style.setProperty.mock.calls
        .filter(([name]) => name === "--studio-home-chat-column-width")
        .map(([, value]) => value);

      resize.startResize({ button: 0, clientX: 500, currentTarget: handle, pointerId: 7, preventDefault: vi.fn() });
      for (const clientX of [520, 560, 600]) listeners.pointermove({ clientX, pointerId: 7 });
      expect(frames).toHaveLength(1);
      expect(widthsDrawn(pane)).toEqual([]);

      frames.shift()();
      expect(widthsDrawn(pane)).toEqual(["612px"]);
      expect(widthsDrawn(heading)).toContain("612px");
      expect(resize.width.value).toBe(VIBE64_CHAT_COLUMN_DEFAULT_WIDTH_PX);
      expect(stored.size).toBe(0);

      listeners.pointerup({ pointerId: 7 });
      expect(resize.width.value).toBe(612);
      expect(JSON.parse(stored.get(VIBE64_CHAT_COLUMN_STORAGE_KEY))).toBe(612);
      expect(listeners).toEqual({});
      expect(body.style.setProperty).not.toHaveBeenCalled();
    } finally {
      scope.stop();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the active chat pane on the same resizable column as its separator", () => {
    const css = compiledStyle("src/components/studio/vibe64-session/Vibe64AutopilotView.vue");

    expect(ruleDeclarations(css, ".studio-autopilot[data-v-chat-column-test]", "(min-width: 981px)")).toMatch(
      /grid-template-columns:\s*var\(--studio-home-chat-column-width/u
    );
  });

  it("does not wrap the active Studio panes in a shell-level horizontal gutter", () => {
    const declarations = ruleDeclarations(
      compiledStyle("src/components/StudioAppShellLayout.vue"),
      "body.studio-home-shell-active .shell-layout__content"
    );

    expect(declarations).toMatch(/padding-left:\s*0;/u);
    expect(declarations).toMatch(/padding-right:\s*0;/u);
  });

  it("contains chat chrome and its icon-only Save action", () => {
    const source = readAutopilotViewSource();
    // Each part of the view styles its own markup.
    const results = AUTOPILOT_VIEW_FILES.flatMap((filename) => {
      const style = parse(readFileSync(publicFile(filename), "utf8"), { filename }).descriptor.styles[0];
      return style ? [compileStyle({
        filename,
        id: "data-v-chat-containment-test",
        scoped: style.scoped,
        source: style.content
      })] : [];
    });
    const result = { errors: results.flatMap((entry) => entry.errors), code: results.map((entry) => entry.code).join("\n") };

    expect(result.errors).toEqual([]);
    expect(result.code).toContain("container-name: studio-chat-pane");
    expect(result.code).toMatch(/studio-autopilot__session-header[^}]*box-sizing:\s*border-box/u);
    expect(result.code).toMatch(/studio-autopilot__composer[^}]*box-sizing:\s*border-box/u);
    expect(result.code).toMatch(/studio-autopilot__project-panel[^}]*contain:\s*strict/u);
    expect(source).toContain('class="studio-autopilot__save-work"');
    expect(source).toMatch(/class="studio-autopilot__save-work"[\s\S]*?\n\s+icon\n/u);
    expect(source).toContain('class="studio-autopilot__save-symbol" aria-hidden="true"');
    expect(source).not.toContain("studio-autopilot__save-work-label");
    expect(source).not.toContain("Answer the assistant's questions");
  });

  // The transcript's own containment, parsing bounds and scroll work belong to
  // JSKIT's conversation package and its tests; the view, and this app's
  // composables it builds on, only must not deep-watch.
  it("bounds the view's live scroll work without deep watchers", () => {
    const viewFile = "src/composables/useVibe64AutopilotView.js";
    const files = [viewFile, ...[...readFileSync(publicFile(viewFile), "utf8").matchAll(/from "@\/composables\/([^"]+\.js)"/gu)]
      .map(([, name]) => `src/composables/${name}`)];

    expect(files.length).toBeGreaterThan(1);
    expect(files.filter((file) => /[{,]\s*deep\s*[:,}]/u.test(readFileSync(publicFile(file), "utf8")))).toEqual([]);
  });
});
