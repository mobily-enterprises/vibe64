// Learn mode with no practice project (/app/learning): a lesson without one
// fills the area with its Lesson pane; no lesson shows Learn's welcome and
// Choose a lesson; before the mode is read the pane says No project selected.
import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createRenderer, h, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ learning: null }));
vi.mock("@/composables/useVibe64Learning.js", () => ({ useVibe64Learning: () => fixture.learning }));
// Each part the pane places is a plain element with what it was given, its slots in named elements.
vi.mock("@/components/studio/Vibe64SessionFrame.vue", () => ({ default: {
  props: ["chatCollapsed"],
  setup: (props, { slots }) => () => h("frame", { "data-chat-collapsed": String(props.chatCollapsed) }, slots.default?.())
} }));
vi.mock("@/components/studio/Vibe64EmptySessionLayout.vue", () => ({ default: {
  props: ["chatCollapsed", "dashboard", "hint", "previewTitle"],
  setup: (props, { slots }) => () => h("empty-session", { "data-hint": props.hint, "data-preview-title": props.previewTitle }, [
    h("chat", slots.chat?.()), h("preview", slots.preview?.()), h("dashboard", slots.dashboard?.())
  ])
} }));
vi.mock("@/components/studio/Vibe64DashboardShell.vue", () => ({ default: {
  setup: (_props, { slots }) => () => h("dashboard-shell", slots.default?.())
} }));
vi.mock("@/components/learning/Vibe64LearnWelcome.vue", () => ({ default: { render: () => h("learn-welcome") } }));
vi.mock("@/components/learning/Vibe64LearningLessonPane.vue", () => ({ default: { render: () => h("lesson-pane") } }));

const { default: Vibe64NoProjectPane } = await import("../../src/components/learning/Vibe64NoProjectPane.vue");

// The pane's own template, rendered as a client tree so a test reads what it shows and presses its buttons.
const source = parse(readFileSync(Vibe64NoProjectPane.__file, "utf8"), { filename: Vibe64NoProjectPane.__file }).descriptor;
const pane = { ...Vibe64NoProjectPane, render: new Function("Vue", compile(source.template.content, {
  bindingMetadata: compileScript(source, { id: "no-project-pane-test" }).bindings,
  mode: "function",
  prefixIdentifiers: true
}).code)(VueRuntime) };
const element = (tag) => ({ tag, props: {}, children: [], parent: null, text: "" });
const renderer = createRenderer({
  createElement: element,
  createText: (text) => ({ ...element("#text"), text }),
  createComment: () => element("#comment"),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.children = [{ ...element("#text"), text, parent: node }]; },
  patchProp(node, key, _previous, next) { node.props[key] = next; },
  insert(child, parent, anchor) {
    child.parent = parent;
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    if (at < 0) parent.children.push(child);
    else parent.children.splice(at, 0, child);
  },
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null
});
const all = (node) => [node, ...node.children.flatMap(all)];
const textOf = (node) => all(node).map((each) => each.text).join("");
const find = (root, test) => all(root).find(test);
const tagged = (root, tag) => find(root, (node) => node.tag === tag);

let app;
afterEach(() => {
  app?.unmount();
  app = null;
});

function render(learning) {
  fixture.learning = { mode: null, learnMode: false, lessonAttemptId: "", openCourses: vi.fn(), ...learning };
  const root = element("#root");
  app = renderer.createApp(pane, { projectPane: "dashboard" });
  // Vitest builds the component's script for the server, whose setup records it in Vue's SSR context: give it one.
  app.provide(ssrContextKey, { modules: new Set() });
  app.component("VBtn", { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h("button", attrs, slots.default?.()) });
  app.mount(root);
  return root;
}

it("fills the area with a lesson's Lesson pane and collapses the chat column when the lesson has no practice project", () => {
  const root = render({ mode: { on: true }, learnMode: true, lessonAttemptId: "attempt-1" });
  expect(tagged(root, "frame").props["data-chat-collapsed"]).toBe("true");
  expect(tagged(root, "lesson-pane")).toBeTruthy();
  expect(tagged(root, "empty-session")).toBeUndefined();
});

it("shows Learn's welcome and Choose a lesson, which opens Courses, when no lesson is in progress", () => {
  const root = render({ mode: { on: true }, learnMode: true });
  const layout = tagged(root, "empty-session");
  expect([layout.props["data-hint"], layout.props["data-preview-title"]]).toEqual(["", ""]);
  expect(tagged(root, "frame").props["data-chat-collapsed"]).toBe("false");
  expect(tagged(tagged(root, "chat"), "learn-welcome")).toBeTruthy();
  expect(tagged(tagged(root, "preview"), "learn-welcome")).toBeTruthy();
  expect(textOf(tagged(root, "chat"))).toContain("Your teacher chats with you here once a lesson starts.");
  const dashboard = tagged(root, "dashboard-shell");
  expect(textOf(dashboard)).toContain("No lesson in progress");
  const choose = find(dashboard, (node) => node.props["data-test"] === "choose-lesson");
  expect(textOf(choose).trim()).toBe("Choose a lesson");
  choose.props.onClick();
  expect(fixture.learning.openCourses).toHaveBeenCalledWith("courses");
});

it("says No project selected, with no welcome or lesson choice, before Learn's mode is read", () => {
  const root = render({});
  const layout = tagged(root, "empty-session");
  expect([layout.props["data-hint"], layout.props["data-preview-title"]]).toEqual(["No project selected", "No project selected"]);
  expect(tagged(root, "learn-welcome")).toBeUndefined();
  expect(textOf(tagged(root, "dashboard-shell"))).toContain("No project selected");
  expect(find(root, (node) => node.props["data-test"] === "choose-lesson")).toBeUndefined();
});
