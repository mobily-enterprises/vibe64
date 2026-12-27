import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent: () => {} }));

import { VIBE64_AI_TASKS_KEY, useAiTaskHost } from "@local/vibe64-ai-tasks/client";
import ButtonComponent from "../../packages/vibe64-ai-tasks/src/client/Vibe64AiTaskButton.vue";

// Fix it with AI on a page whose problem already has an open task (one Colleague opened, say): the person's press shows
// that task's window and still reaches the server, which counts their press for it when it takes it.

/** The component with its template compiled to resolve Vuetify's components by name, so v-btn stays a tag. */
function byTag(component) {
  const { descriptor } = parse(fs.readFileSync(component.__file, "utf8"), { filename: component.__file });
  const { code } = compile(descriptor.template.content, {
    bindingMetadata: compileScript(descriptor, { id: component.__file }).bindings,
    mode: "function",
    prefixIdentifiers: true
  });
  return { ...component, render: new Function("Vue", code)(Vue) };
}
const AiTaskButton = byTag(ButtonComponent);

const TASK = {
  id: "task-1", kind: "staging-publish", title: "Fix Publish to staging", noun: "fix", tray: "Fixing Publish to staging…",
  steps: ["The AI fixes what stops Publish to staging", "Vibe64 publishes again"],
  check: { by: "vibe64", label: "Publishing…", retryLimit: 3, output: "", unstoppable: "" },
  revision: 1, phase: "working", active: true, reason: "", message: "", waiting: false, checkRunning: false,
  problem: { key: "k", summary: "Build failed.", details: "" },
  conflictReview: "", conflictPaths: [], startedBy: null, endedBy: null, attempt: 1, report: "", log: [], diagnostic: ""
};

const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

/**
 * The button under a real task host whose session already has `task` open, mounted in a plain node tree; `refusal`, the
 * words of a server that refuses every start.
 */
async function mounted({ allowed = true, task = TASK, refusal = "", answer = task } = {}) {
  const posts = [];
  const route = Vue.reactive({ path: "/app/project/demo", query: {}, hash: "" });
  const router = {
    async push(to) { Object.assign(route, to); },
    async replace(to) { Object.assign(route, to); }
  };
  const node = (tag) => Object.defineProperty({ children: [], props: {}, tag }, "parent", { value: null, writable: true });
  const renderer = Vue.createRenderer({
    createComment: () => node("#comment"),
    createElement: (tag) => node(tag),
    createText: () => node("#text"),
    insert(child, parent) { child.parent = parent; parent.children.push(child); },
    nextSibling: () => null,
    parentNode: (target) => target.parent,
    patchProp(target, key, _previous, next) { target.props[key] = next; },
    remove(target) { target.parent?.children.splice(target.parent.children.indexOf(target), 1); },
    setElementText() {},
    setText() {}
  });
  const shared = {};
  const Page = Vue.defineComponent({
    setup() {
      shared.host = useAiTaskHost({
        sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions", projectSlug: "demo", enabled: true, active: true,
        request: async (path, options = {}) => {
          if (options.method === "POST") posts.push({ path, body: options.body });
          if (options.method === "POST" && refusal) throw new Error(refusal);
          return { tasks: [task], task: options.method === "POST" ? answer : task, viewerId: "owner" };
        },
        route, router, openAiSetup() {}, reviewResolved() {}, fallbackFocus: () => null
      });
      Vue.provide(VIBE64_AI_TASKS_KEY, shared.host);
      return () => Vue.h(AiTaskButton, { kind: "staging-publish", allowed, title: "Fix it with AI", input: { from: "page" } });
    }
  });
  const root = node("#root");
  const app = renderer.createApp(Page);
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  cleanups.push(() => app.unmount());
  await vi.waitFor(() => expect(shared.host.task?.id).toBe(task.id));
  const find = (target) => target.tag === "v-btn" ? target : target.children.map(find).find(Boolean);
  return { button: find(root), host: shared.host, posts, route };
}

it("a press on the task already open for its problem posts a start, and shows its window", async () => {
  const { button, host, posts } = await mounted();
  expect(host.task?.id).toBe("task-1");
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(posts).toEqual([{ path: "/api/vibe64/sessions/s1/ai-tasks", body: { kind: "staging-publish", input: { from: "page" } } }]));
  await vi.waitFor(() => expect(host.starting).toBe(false));
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect(host.toast).toBe(null);
});

it("a person who may not start one only looks at the open task", async () => {
  const { button, host, posts } = await mounted({ allowed: false });
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect(posts).toEqual([]);
});

// An ended task waits for Close, and its button reads See result. A new problem of its kind may have come since (Update
// failed again, say), so the press asks the server: it answers the ended task for its own problem, or when there is
// none, and otherwise closes it and starts the newer problem's fix. Only the person's own press says so (showEnded).
const ENDED = { ...TASK, phase: "not_done", active: false, reason: "stopped" };
it("a press on See result of an ended task asks the server, and shows the newer problem's fix it starts", async () => {
  const fresh = { ...TASK, id: "task-2", problem: { key: "k2", summary: "Build failed again.", details: "" } };
  const { button, host, posts } = await mounted({ task: ENDED, answer: fresh });
  expect(host.projection.ended).toBe(true);
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(posts).toEqual([{
    path: "/api/vibe64/sessions/s1/ai-tasks", body: { kind: "staging-publish", input: { from: "page" }, showEnded: true }
  }]));
  await vi.waitFor(() => expect(host.task?.id).toBe("task-2"));
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect(host.toast).toBe(null);
});

it("a press on See result that the server answers with the ended task shows its result", async () => {
  const { button, host, posts } = await mounted({ task: ENDED });
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect([host.task?.id, host.projection.ended]).toEqual(["task-1", true]);
});

it("a person who may not start one only looks at an ended task's result, posting no start", async () => {
  const { button, host, posts } = await mounted({ task: ENDED, allowed: false });
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect(posts).toEqual([]);
});

// A page that starts a task itself (the Autopilot panel, onboarding) hears a refusal even while a task of that kind is
// open, unless its window shows that task already.
it("a refused start toasts its refusal while the task window is closed, even with a task of its kind open", async () => {
  const { host, posts } = await mounted({ refusal: "Another fix runs in this session." });
  expect([host.task?.kind, host.open]).toEqual(["staging-publish", false]);
  expect(await host.start("staging-publish", null, {})).toBe(null);
  expect(posts).toHaveLength(1);
  expect(host.toast).toEqual({ text: "Another fix runs in this session.", action: false });
});

// The server refuses the press when the kind's problem moved while its own task works on it (a data overview the AI's
// edits changed, say), with the kind's busy words. The window shows that very task, so the press only shows it: no
// alert inside the window telling the person to finish the task they are looking at, and no toast over it.
it("a refused press on the open task's button shows its window, with no refusal in it or over it", async () => {
  const { button, host, posts } = await mounted({ refusal: "Publish to staging is being fixed. Finish that first." });
  button.props.onClick({ currentTarget: null });
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  // The refusal has been handled once the start is over, so nothing it might still set is missed below.
  await vi.waitFor(() => expect(host.starting).toBe(false));
  await vi.waitFor(() => expect(host.open).toBe(true));
  expect(host.error).toBe("");
  expect(host.toast).toBe(null);
});
