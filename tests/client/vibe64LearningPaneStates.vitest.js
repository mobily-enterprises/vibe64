// The lesson step's Show me (one press at a time) and the teacher notes pane (a stable loading shape, and a failed read
// that is never mistaken for "no notes yet").
import path from "node:path";
import * as Vue from "vue";
import { describe, expect, it, vi } from "vitest";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const widget = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };
const WIDGETS = ["v-btn", "v-alert", "v-skeleton-loader", "v-textarea", "v-checkbox", "v-dialog", "v-card", "v-divider", "v-icon"];
const byTest = (root, id) => allNodes(root).find((node) => node.props?.["data-test"] === id);
const flush = async () => { for (let i = 0; i < 4; i += 1) { await Promise.resolve(); await Vue.nextTick(); } };
const markdown = { default: { props: ["text"], setup: (props) => () => Vue.h("section", { "data-markdown": props.text }) } };

function mountUi(component, props) {
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component, props) });
  for (const tag of WIDGETS) app.component(tag, widget);
  app.mount(root);
  return { app, root };
}

describe("Show me on a lesson step", () => {
  const step = { id: "s1", title: "Open the preview", bodyText: "Look.", required: true, guide: { place: "preview" }, check: null };
  const stepUi = () => compiledUi(path.resolve("src/components/learning/Vibe64LearningStep.vue"), {
    vue: Vue,
    "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request: async () => ({}) }) },
    "@local/vibe64-training/client/visual-player": { default: { render: () => null } },
    "@local/vibe64-core/shared/pageRandomUUID": { pageRandomUUID: () => "id" },
    "@/lib/studioUrls.js": { resolveStudioRequestUrl: (url) => url },
    "@/lib/vibe64Learning.js": { STEP_STATUS_LABELS: {}, VIBE64_LEARNING_ROUTES: {}, checkNote: () => "", reviewRunNote: () => "" },
    "./Vibe64LearningMarkdown.vue": markdown
  });

  it("starts the guide once for a double press, shows it is working, and works again when it is done", async () => {
    let finish;
    const showMe = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const learning = { lesson: Vue.shallowRef({ steps: [step], attempt: {}, results: [] }), currentStep: Vue.shallowRef(step),
      state: Vue.reactive({ busy: "", attemptId: "a1" }), stepStatus: () => "todo", showMe };
    const view = mountUi(stepUi(), { learning });
    try {
      const button = byTest(view.root, "learning-show-me");
      expect([button.props.loading, button.props.disabled]).toEqual([false, false]);
      button.props.onClick();
      button.props.onClick();
      await flush();
      expect(showMe).toHaveBeenCalledTimes(1);
      expect([button.props.loading, button.props.disabled]).toEqual([true, true]);
      finish({ guide: { shown: true } });
      await flush();
      expect([button.props.loading, button.props.disabled]).toEqual([false, false]);
      button.props.onClick();
      await flush();
      expect(showMe).toHaveBeenCalledTimes(2);
      finish({ guide: { shown: true } });
      await flush();
    } finally { view.app.unmount(); }
  });
});

describe("Teacher notes", () => {
  const notesUi = () => compiledUi(path.resolve("src/components/learning/Vibe64LearningTeacherNotes.vue"), {
    vue: Vue, "@/lib/vibe64Learning.js": { VIBE64_LEARNING_NOTES_MAX: 4000 }, "./Vibe64LearningMarkdown.vue": markdown
  });
  function mountNotes(fields = {}) {
    const learning = { notes: Vue.shallowRef(null), notesState: Vue.reactive({ loading: false, saving: false, error: "" }),
      readNotes: vi.fn(async () => null), ...fields };
    return { learning, ...mountUi(notesUi(), { learning }) };
  }
  const has = (view, id) => Boolean(byTest(view.root, id));

  it("shows a skeleton in the shape of the notes while they load, never a blank gap or the empty line", async () => {
    const view = mountNotes();
    try {
      view.learning.notesState.loading = true;
      await flush();
      expect(has(view, "teacher-notes-loading")).toBe(true);
      expect(has(view, "teacher-notes-empty")).toBe(false);
      view.learning.notesState.loading = false;
      await flush();
      expect(has(view, "teacher-notes-loading")).toBe(false);
      expect(has(view, "teacher-notes-empty")).toBe(true);
    } finally { view.app.unmount(); }
  });

  it("says a failed read failed: no 'nothing yet' line, no Write notes, and a Retry that reads again", async () => {
    const view = mountNotes();
    try {
      expect(view.learning.readNotes).toHaveBeenCalledTimes(1);
      view.learning.notesState.error = "The notes could not be read.";
      await flush();
      expect(textOf(byTest(view.root, "teacher-notes-error"))).toContain("The notes could not be read.");
      expect(has(view, "teacher-notes-empty")).toBe(false);
      expect(byTest(view.root, "teacher-notes-edit").props.disabled).toBe(true);
      byTest(view.root, "teacher-notes-retry").props.onClick();
      expect(view.learning.readNotes).toHaveBeenCalledTimes(2);
    } finally { view.app.unmount(); }
  });

  it("offers no Retry for a failed save while the notes are on screen, and keeps them editable", async () => {
    const view = mountNotes({ notes: Vue.shallowRef({ text: "Likes diagrams.", updatedBy: "colleague", updatedAt: "" }) });
    try {
      view.learning.notesState.error = "The notes could not be saved.";
      await flush();
      expect(has(view, "teacher-notes-error")).toBe(true);
      expect(has(view, "teacher-notes-retry")).toBe(false);
      expect(byTest(view.root, "teacher-notes-edit").props.disabled).toBe(false);
    } finally { view.app.unmount(); }
  });
});
