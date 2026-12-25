import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The Preview toolbar's collapsed bar on a narrow screen: its button's name carries the server's state (not only the dot's
// colour), keyboard focus on it is drawn, and on a touch screen the toolbar's icon buttons are finger-sized. The
// template and its styles are read from the component's own file: a stylesheet has no rendered result in a unit test.
const toolbar = readFileSync(fileURLToPath(new URL("../../src/components/studio/Vibe64OutputToolbar.vue", import.meta.url)), "utf8");
const collapsedButton = /<button\s+:aria-label="`Show preview controls: \$\{terminalIndicatorLabel\}`"[\s\S]*?<\/button>/u.exec(toolbar)?.[0] ?? "";
// The body of the style rule whose selector is exactly `selector` (a comma list on separate lines is written with "\n").
const rule = (selector) => {
  const style = toolbar.slice(toolbar.indexOf("<style"));
  for (const [, selectors, body] of style.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (selectors.trim() === selector) return body;
  }
  return "";
};

describe("the collapsed Preview toolbar", () => {
  it("names its button with the server's state and hides the colour-only dot from assistive technology", () => {
    expect(collapsedButton).not.toBe("");
    expect(collapsedButton).toMatch(/<span\s+aria-hidden="true"\s+class="vibe64-launch-controls__status-dot"/u);
    expect(collapsedButton).not.toContain(':aria-label="terminalIndicatorLabel"');
  });

  it("draws a 2px primary outline on keyboard focus, never removing it", () => {
    const focus = rule(".vibe64-launch-controls__mobile-expand:focus-visible");
    expect(focus).toMatch(/outline:\s*2px solid rgb\(var\(--v-theme-primary\)\)/u);
    expect(focus).not.toContain("outline: none");
    expect(rule(".vibe64-launch-controls__mobile-expand:hover,\n.vibe64-launch-controls__mobile-expand:focus-visible")).not.toContain("outline");
  });
});

describe("the Preview toolbar on a touch screen", () => {
  const coarse = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}\n/u.exec(toolbar)?.[1] ?? "";

  it("gives each icon button a target of at least 44px, and the collapsed bar's button too", () => {
    expect(coarse).toMatch(/\.vibe64-launch-controls__toolbar :deep\(\.v-btn--icon\.v-btn--size-small\) \{[^}]*height: 2\.75rem;[^}]*min-width: 2\.75rem;[^}]*width: 2\.75rem;/u);
    expect(coarse).toMatch(/\.vibe64-launch-controls__mobile-expand \{[^}]*height: 2\.75rem;/u);
  });
});
