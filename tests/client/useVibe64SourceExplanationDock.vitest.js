import { createRenderer, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVibe64SourceExplanationDock } from "../../src/composables/useVibe64SourceExplanationDock.js";

// The source editor's explanation dock, used as the editor uses it: mounted in a component, with editor roots that
// answer querySelector with controls whose focus is recorded.
const RIGHT_RAIL = ".vibe64-source-editor__side-rail--right";
const RANGE = ".vibe64-source-explanation__range";
const EXPLAIN_BUTTON = ".vibe64-source-editor__explain-button";

function editorRoot(name, focused) {
  const controls = new Map();
  return {
    querySelector: (selector) => {
      if (!controls.has(selector)) controls.set(selector, { focus: () => focused.push(`${name} ${selector}`) });
      return controls.get(selector);
    }
  };
}

function clickIn(root) {
  return { currentTarget: { closest: (selector) => (selector === ".vibe64-source-editor" ? root : null) } };
}

let app = null;
function mountDock({ assistantAvailable = ref(true), closes = true } = {}) {
  const focused = [];
  const ownRoot = editorRoot("own", focused);
  const editor = {
    closeExplanation: vi.fn(async () => closes),
    explainSelection: vi.fn(async () => {}),
    retryExplanation: vi.fn(async () => {}),
    sendExplanationFollowup: vi.fn(async () => {})
  };
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({
    setup: () => useVibe64SourceExplanationDock({
      assistantAvailable: () => assistantAvailable.value,
      editor,
      selectionRange: () => ({ path: "src/app.js", startLine: 3, endLine: 5 }),
      sourceEditorElement: ref(ownRoot)
    }),
    render: () => null
  });
  app.mount({});
  return { dock: app._instance.setupState, editor, focused, otherRoot: editorRoot("other", focused) };
}

// Lets the dock's nextTick and its layout timer run.
async function settle() {
  await vi.runAllTimersAsync();
}

// Lets the dock's nextTick run, so its layout timer is pending.
async function untilLayoutTimer() {
  for (let turn = 0; turn < 5 && vi.getTimerCount() === 0; turn += 1) await Promise.resolve();
  expect(vi.getTimerCount()).toBe(1);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

describe("the explanation dock", () => {
  it("collapses and expands, focusing the right rail and then the range in the editor that was used", async () => {
    const { dock, focused, otherRoot } = mountDock();

    dock.collapseExplanation(clickIn(otherRoot));
    expect(dock.explanationCollapsed).toBe(true);
    expect(focused).toEqual([]);
    await settle();
    expect(focused).toEqual([`other ${RIGHT_RAIL}`]);

    dock.expandExplanation();
    expect(dock.explanationCollapsed).toBe(false);
    await settle();
    expect(focused).toEqual([`other ${RIGHT_RAIL}`, `own ${RANGE}`]);
  });

  it("focuses Explain after a close, and nothing when the explanation did not close", async () => {
    const closing = mountDock();
    await closing.dock.closeExplanationPanel(clickIn(closing.otherRoot));
    await settle();
    expect(closing.editor.closeExplanation).toHaveBeenCalledTimes(1);
    expect(closing.focused).toEqual([`other ${EXPLAIN_BUTTON}`]);
    app.unmount();

    const refused = mountDock({ closes: false });
    await refused.dock.closeExplanationPanel();
    await settle();
    expect(refused.focused).toEqual([]);
  });

  it("moves focus once, for the last of several quick changes", async () => {
    const { dock, focused } = mountDock();
    dock.collapseExplanation();
    await untilLayoutTimer();
    dock.expandExplanation();
    await settle();
    expect(focused).toEqual([`own ${RANGE}`]);
  });

  it("drops a pending focus when the editor unmounts, before or after the layout settled", async () => {
    const early = mountDock();
    early.dock.collapseExplanation();
    app.unmount();
    await settle();
    expect(early.focused).toEqual([]);

    const late = mountDock();
    late.dock.expandExplanation();
    await untilLayoutTimer();
    app.unmount();
    await settle();
    expect(late.focused).toEqual([]);
    app = null;
  });

  it("sends Explain, Retry and a follow-up only while the AI is available", () => {
    const assistantAvailable = ref(false);
    const { dock, editor } = mountDock({ assistantAvailable });

    expect([dock.explainCurrentSelection(), dock.retryExplanation(), dock.sendExplanationFollowup()])
      .toEqual([false, false, false]);
    expect(editor.explainSelection).not.toHaveBeenCalled();
    expect(editor.retryExplanation).not.toHaveBeenCalled();
    expect(editor.sendExplanationFollowup).not.toHaveBeenCalled();

    assistantAvailable.value = true;
    expect([dock.explainCurrentSelection(), dock.retryExplanation(), dock.sendExplanationFollowup()])
      .toEqual([true, true, true]);
    expect(editor.explainSelection).toHaveBeenCalledWith({ path: "src/app.js", startLine: 3, endLine: 5 });
    expect(editor.retryExplanation).toHaveBeenCalledTimes(1);
    expect(editor.sendExplanationFollowup).toHaveBeenCalledTimes(1);
  });
});
