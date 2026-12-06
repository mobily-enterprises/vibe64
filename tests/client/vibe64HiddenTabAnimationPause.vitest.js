import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pauseAnimationsWhileHidden } from "../../src/lib/vibe64HiddenTabAnimationPause.js";

// A document as far as the owner reads it: whether it is hidden, its root
// element's attributes, and its visibilitychange and blur events.
function fakeDocument({ hidden = false } = {}) {
  const attributes = new Map();
  const target = new EventTarget();
  return Object.assign(target, {
    hidden,
    documentElement: {
      hasAttribute: (name) => attributes.has(name),
      removeAttribute: (name) => attributes.delete(name),
      setAttribute: (name, value) => attributes.set(name, String(value))
    },
    setHidden(value) {
      this.hidden = value;
      this.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

describe("hidden tab animation pause", () => {
  it("marks the root while the tab is hidden and clears it when visible again", () => {
    const doc = fakeDocument();
    const stop = pauseAnimationsWhileHidden(doc);
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(false);

    doc.setHidden(true);
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(true);

    doc.setHidden(false);
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(false);
    stop();
  });

  it("starts paused in a tab that is already hidden", () => {
    const doc = fakeDocument({ hidden: true });
    const stop = pauseAnimationsWhileHidden(doc);
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(true);
    stop();
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(false);
  });

  it("keeps animations running when a visible window only loses focus", () => {
    const doc = fakeDocument();
    const stop = pauseAnimationsWhileHidden(doc);
    doc.dispatchEvent(new Event("blur"));
    globalThis.dispatchEvent?.(new Event("blur"));
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(false);
    stop();
  });

  it("stops following visibility once stopped", () => {
    const doc = fakeDocument();
    pauseAnimationsWhileHidden(doc)();
    doc.setHidden(true);
    expect(doc.documentElement.hasAttribute("data-v64-hidden")).toBe(false);
  });

  it("does nothing without a document", () => {
    expect(() => pauseAnimationsWhileHidden(null)()).not.toThrow();
  });

  it("is started by the app, whose global rule pauses every animation while marked", () => {
    const app = readFileSync(new URL("../../src/App.vue", import.meta.url), "utf8");
    expect(app).toMatch(/useVibe64HiddenTabAnimationPause\(\);/u);
    const globalStyle = app.match(/<style>([\s\S]*?)<\/style>/u)?.[1] || "";
    expect(globalStyle.replace(/\s+/gu, " ")).toContain(
      "html[data-v64-hidden] *, html[data-v64-hidden] *::before, html[data-v64-hidden] *::after { " +
      "animation-play-state: paused !important; }"
    );
  });
});
