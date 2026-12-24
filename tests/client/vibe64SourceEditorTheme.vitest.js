import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The Files editor's line-number gutter is sticky: when a long line scrolls
// sideways (a learner editing one line on a phone), the code passes under it.
// A translucent gutter showed that code through the numbers. These are source checks of styles, which no test renders
// (a jsdom run computes no theme colours): each reads the one place its colour is written.
describe("Files editor theme", () => {
  it("paints the sticky gutter on an opaque surface", () => {
    const editor = readFileSync(new URL(
      "../../src/composables/useVibe64SourceCodeMirror.js",
      import.meta.url
    ), "utf8");
    const gutter = editor.match(/"\.cm-gutters": \{([^}]*)\}/u)?.[1] || "";
    expect(gutter).toMatch(/backgroundColor: "rgb\(var\(--v-theme-surface\)\)"/u);
    expect(gutter).toMatch(/backgroundImage: "linear-gradient\(rgba\(var\(--v-theme-surface-variant\), 0\.38\)/u);
    expect(gutter).not.toMatch(/backgroundColor: "rgba\(/u);
  });

  it.each(["Vibe64SourceInterface.vue", "Vibe64SourceExplanationPanel.vue"])(
    "colours %s from the theme so dark mode stays legible",
    (name) => {
      const component = readFileSync(new URL(
        `../../src/components/studio/vibe64-session/${name}`,
        import.meta.url
      ), "utf8");
      const styles = component.slice(component.indexOf("<style"));
      expect(styles).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    }
  );
});
