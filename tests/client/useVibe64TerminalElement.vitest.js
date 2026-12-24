import * as vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// A terminal's Copy (the surface's button, and a host's copySelection or copyTranscript): it tells its host the text
// it copied, and when the browser refuses to copy it tells the person, where before the refusal went unreported (a
// rejection nobody caught) and the button simply did nothing.
const feedback = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => feedback }));
const clipboard = vi.hoisted(() => ({ write: null }));
vi.mock("@/lib/clipboard.js", () => ({ writeClipboardText: (...args) => clipboard.write(...args) }));
// A floating window's placement is not what is under test.
vi.mock("@/composables/useVibe64TerminalWindow.js", async () => {
  const { ref } = await import("vue");
  return { useVibe64TerminalWindow: () => ({ panel: ref(null), style: ref({}) }) };
});

const { useVibe64TerminalElement } = await import("../../src/composables/useVibe64TerminalElement.js");

const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  feedback.error.mockReset();
  feedback.success.mockReset();
});

/** The element's behaviour around a hidden terminal whose output and selection are given, with what it emits. */
function mountElement({ output = "", selected = "" } = {}) {
  const emitted = [];
  const terminal = {
    terminalOutput: vue.ref(output), terminalPlainOutput: vue.ref(output), terminalSelectedText: vue.ref(selected),
    terminalVisible: vue.ref(false), setTerminalHost() {}, disposeTerminalDisplay() {}, closeTerminalSocket() {}
  };
  const props = vue.reactive({ collapsible: true, presentation: "inline", output: undefined, terminal, visible: false });
  let element;
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() {
      element = useVibe64TerminalElement({ props, emit: (...args) => emitted.push(args) });
      return () => null;
    } });
  app.mount({});
  apps.push(app);
  return { element, emitted };
}

it("copies the selection, else the output, and tells its host the text it copied", async () => {
  clipboard.write = vi.fn(async () => true);
  const { element, emitted } = mountElement({ output: "npm run dev\nready", selected: "ready" });
  expect(await element.copyTerminalText()).toBe(true);
  expect(await element.copyTranscript()).toBe(true);
  expect(clipboard.write.mock.calls).toEqual([["ready"], ["npm run dev\nready"]]);
  expect(emitted).toEqual([["copy", "ready"], ["copy", "npm run dev\nready"]]);
  expect(feedback.error).not.toHaveBeenCalled();
});

it("tells the person when the browser refuses to copy, and tells its host nothing was copied", async () => {
  clipboard.write = vi.fn(async () => { throw new Error("Document is not focused."); });
  const { element, emitted } = mountElement({ output: "npm run dev\nready", selected: "ready" });
  for (const copy of [element.copyTerminalText, element.copySelection, element.copyTranscript]) {
    await expect(copy()).resolves.toBe(false);
  }
  expect(emitted).toEqual([]);
  expect(feedback.error).toHaveBeenCalledTimes(3);
  expect(feedback.error).toHaveBeenLastCalledWith(null,
    "This browser would not copy the terminal text. Select it in the terminal and copy it yourself.");
});
