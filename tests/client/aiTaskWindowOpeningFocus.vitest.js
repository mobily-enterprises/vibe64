import { effectScope, shallowRef } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { useAiTaskFocus } from "../../packages/vibe64-ai-tasks/src/client/useAiTaskFocus.js";

// The window gives its title the focus once it has opened (Vibe64AiTaskWindow.vue's after-enter), so a phone keyboard
// stays down. A person who clicked into the window while it was still opening keeps the focus they chose (11 Dec 2026:
// focus moved to the title after a click into the composer, and the keys typed next reached nothing).
function element(name, parent = null) {
  return {
    name, parent,
    closest(selector) {
      for (let node = this; node; node = node.parent) if (node.name === "window" && selector === "[data-vibe64-ai-task]") return node;
      return null;
    },
    contains(other) {
      for (let node = other; node; node = node.parent) if (node === this) return true;
      return false;
    },
    focus: vi.fn(function focus() { globalThis.document.activeElement = this; })
  };
}

const scopes = [];
afterEach(() => { for (const scope of scopes.splice(0)) scope.stop(); vi.unstubAllGlobals(); });

function opened(active) {
  const page = element("body");
  const windowElement = element("window", page);
  const title = element("title", windowElement);
  const composer = element("composer", windowElement);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("document", { activeElement: { page, composer }[active] });
  const scope = effectScope();
  scopes.push(scope);
  const focus = scope.run(() => useAiTaskFocus({ title: shallowRef(title), views: ["chat"], selectedView: () => "chat",
    setView() {}, returnFocusTarget: () => null }));
  focus.focusOpenedTitle();
  return { title, composer };
}

it("gives the title the focus when the window opens with the focus outside it", () => {
  const { title } = opened("page");
  expect(globalThis.document.activeElement).toBe(title);
});

it("leaves the focus where the person put it inside the window while it opened", () => {
  const { title, composer } = opened("composer");
  expect(title.focus).not.toHaveBeenCalled();
  expect(globalThis.document.activeElement).toBe(composer);
});
