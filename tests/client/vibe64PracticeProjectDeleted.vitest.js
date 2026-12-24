import * as Vue from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resources: [], slug: "training-12345678123442348234123456789abc", queryClient: null }));
vi.mock("@tanstack/vue-query", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, useQueryClient: () => mocks.queryClient };
});
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { slug: mocks.slug } }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource(options) {
    const error = Vue.ref(null);
    const resource = { options, data: Vue.ref(null), query: { error },
      loadError: Vue.computed(() => error.value?.message || ""),
      isInitialLoading: Vue.ref(false), isLoading: Vue.ref(false), reload: vi.fn(async () => null) };
    mocks.resources.push(resource);
    return resource;
  }
}));
// The gate's refusals that these tests do not open draw nothing.
vi.mock("@/components/studio/Vibe64TeamAiGate.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/StudioErrorNotice.vue", () => ({ default: { render: () => null } }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => Vue.reactive({ options, messageType: "", message: "", async run() { return { ok: true }; } })
}));

import { QueryClient } from "@tanstack/vue-query";
import { PRACTICE_PROJECT_DELETED_CODE, isPracticeNoticeForProject, useProjectSelectionGate } from "../../src/composables/useProjectSelectionGate.js";
import { VIBE64_LEARNING_KEY } from "../../src/lib/vibe64AssistantHost.js";
import ProjectSelectionGate from "../../src/components/studio/ProjectSelectionGate.vue";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const deletedError = () => Object.assign(new Error("This practice project was deleted. Its lesson is still in Learning."), {
  status: 404, code: "vibe64_practice_project_deleted" });

// The gate's own template as a client render function (Vitest builds the component for the server, which renders
// through ssrRender), so a test reads what the gate draws and presses what it offers.
const clientGate = compileClientRender({ ...ProjectSelectionGate },
  new URL("../../src/components/studio/ProjectSelectionGate.vue", import.meta.url).pathname, "deleted-gate");

// Every page of the shell has its one Learning controller (App.vue's Vibe64AssistantShellContext provides it), and the
// gate keys its selection's cache by the controller's mode, so a page opens with one: in Develop mode unless a test
// passes another.
function openPage(options, learning = Vue.reactive({ learnMode: false })) {
  mocks.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const app = Vue.createApp({});
  app.provide(VIBE64_LEARNING_KEY, learning);
  const emitted = [];
  const scope = Vue.effectScope();
  const gate = app.runWithContext(() => scope.run(() => useProjectSelectionGate((name, value) => emitted.push([name, value]), options)));
  return { gate, emitted, scope, selection: mocks.resources[0] };
}

// The real gate, mounted with its own composable (only the endpoint reads are doubles) and a Learning controller.
function mountGate(learning, props) {
  mocks.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const app = createTreeRenderer().createApp({ render: () => Vue.h(clientGate, props) });
  app.provide(VIBE64_LEARNING_KEY, learning);
  // Vitest builds the component's script for the server, whose setup records it in Vue's SSR context: give it one.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  const widget = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };
  for (const tag of ["v-sheet", "v-btn", "v-skeleton-loader", "v-form", "v-text-field", "v-chip"]) app.component(tag, widget);
  const root = { children: [] };
  app.mount(root);
  return { app, root, selection: mocks.resources[0] };
}

describe("an open practice project deleted elsewhere", () => {
  afterEach(() => { mocks.resources.length = 0; });

  it("turns the page's not-found into the deleted state instead of a load error", async () => {
    expect(PRACTICE_PROJECT_DELETED_CODE).toBe("vibe64_practice_project_deleted");
    const { gate, emitted, scope, selection } = openPage({ scopeSelectionToCurrentProject: true });
    selection.data.value = { hasSelection: true, currentProject: { slug: mocks.slug } };
    await Vue.nextTick();
    expect(emitted.at(-1)[0]).toBe("ready");
    expect(gate.practiceDeleted.value).toBe(false);
    selection.query.error.value = deletedError();
    await Vue.nextTick();
    expect(gate.practiceDeleted.value).toBe(true);
    expect(emitted.at(-1)).toEqual(["deleted", undefined]);
    expect(emitted.some(([name]) => name === "error")).toBe(false);
    scope.stop();
  });

  // The page's selection read fails with the deleted code once it is re-read.
  function selectionReadsDeleted(selection) {
    selection.reload.mockImplementation(async () => { selection.query.error.value = deletedError(); });
  }

  it("flips when another request of the open page is refused because the project was deleted", async () => {
    const { gate, emitted, scope, selection } = openPage({ scopeSelectionToCurrentProject: true });
    selection.data.value = { hasSelection: true, currentProject: { slug: mocks.slug } };
    selectionReadsDeleted(selection);
    await Vue.nextTick();
    // Another panel's ordinary failure re-reads nothing.
    await mocks.queryClient.fetchQuery({ queryKey: ["vibe64", "project", mocks.slug, "sessions"],
      queryFn: async () => { throw Object.assign(new Error("Busy."), { status: 503, code: "vibe64_busy" }); } }).catch(() => {});
    expect(selection.reload).not.toHaveBeenCalled();
    // The sessions panel's request is refused with the deleted code.
    await mocks.queryClient.fetchQuery({ queryKey: ["vibe64", "project", mocks.slug, "sessions"],
      queryFn: async () => { throw deletedError(); } }).catch(() => {});
    await Vue.nextTick();
    expect(selection.reload).toHaveBeenCalledTimes(1);
    expect(gate.practiceDeleted.value).toBe(true);
    expect(emitted.at(-1)).toEqual(["deleted", undefined]);
    scope.stop();
  });

  it("re-reads a practice project page's selection on the learner's Learning changes, ordinary pages never", async () => {
    const { gate, emitted, scope, selection } = openPage({ scopeSelectionToCurrentProject: true });
    selection.data.value = { hasSelection: true, currentProject: { slug: mocks.slug } };
    const { realtime } = selection.options;
    expect(realtime.events).toEqual(["vibe64.project.changed", "vibe64.training.learner.changed"]);
    const attemptId = "12345678-1234-4234-8234-123456789abc";
    const learner = (payload) => realtime.matches({ event: "vibe64.training.learner.changed", payload });
    // Practice archive or delete, also of a continued lesson whose attempt differs from the project.
    expect(learner({ attemptId, reason: "practice" })).toBe(true);
    expect(learner({ attemptId: "87654321-1234-4234-8234-123456789abc", reason: "practice" })).toBe(true);
    for (const reason of ["notes", "reader", "step", "learning-mode", undefined]) {
      expect(learner({ attemptId, reason }), `${reason} never archives or deletes a practice project`).toBe(false);
    }
    expect(realtime.matches({ event: "vibe64.project.changed", payload: {} })).toBe(true);
    expect(isPracticeNoticeForProject({ attemptId, reason: "practice" }, "my-app")).toBe(false);
    // The delivered notice invalidates the selection, which now reads deleted.
    selectionReadsDeleted(selection);
    await selection.reload();
    await Vue.nextTick();
    expect(gate.practiceDeleted.value).toBe(true);
    expect(emitted.at(-1)).toEqual(["deleted", undefined]);
    scope.stop();
  });

  it("keeps other load errors, and the picker's own errors, as ordinary errors", async () => {
    const page = openPage({ scopeSelectionToCurrentProject: true });
    page.selection.query.error.value = Object.assign(new Error("Project path is not readable."), { status: 404, code: "vibe64_project_path_not_accessible" });
    await Vue.nextTick();
    expect(page.gate.practiceDeleted.value).toBe(false);
    expect(page.emitted.at(-1)).toEqual(["error", "Project path is not readable."]);
    page.scope.stop();
    mocks.resources.length = 0;
    const picker = openPage({ scopeSelectionToCurrentProject: false });
    picker.selection.query.error.value = deletedError();
    await Vue.nextTick();
    expect(picker.gate.practiceDeleted.value).toBe(false);
    expect(picker.emitted.at(-1)[0]).toBe("error");
    // The picker keeps its plain project-changed refresh.
    expect(picker.selection.options.realtime).toEqual({ event: "vibe64.project.changed" });
    picker.scope.stop();
  });
});

describe("project page deleted notice", () => {

  function nodesOf(ctx) {
    const nodes = [];
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      nodes.push(node);
      walk(node.children);
      if (node.children && typeof node.children === "object" && typeof node.children.default === "function") walk(node.children.default());
    };
    walk(clientGate.render.call(null, ctx, [], ctx, ctx, ctx, ctx));
    return nodes;
  }
  const baseContext = (extra) => Vue.reactive({ busy: false, projects: [], displayError: "Project path is not readable.", selectionInitialLoading: false, runtimeReady: true,
    selectedSlotVisible: false, pickerVisible: false, projectsRoot: "~/vibe64", newProjectName: "", creating: false,
    recovering: false, selectingSlug: "", $props: {}, $slots: {}, ...extra });
  const texts = (nodes) => nodes.filter((node) => typeof node.children === "string").map((node) => node.children.trim());

  it("shows that the practice project was deleted with a button to Courses, not an error", async () => {
    const openCourses = vi.fn();
    const nodes = nodesOf(baseContext({ practiceDeleted: true, learning: { openCourses: vi.fn() }, openCourses }));
    expect(texts(nodes)).toContain("This practice project is gone");
    expect(nodes.some((node) => node.props?.title === "Project could not load")).toBe(false);
    const button = nodes.find((node) => String(node.props?.class || "").includes("project-selection-gate__deleted-learning"));
    expect(button).toBeTruthy();
    expect(texts(nodes).join(" ")).toContain("Courses → Archived");
    // What the button does is the gate's own openCourses, mounted below.
    expect(typeof button.props.onClick).toBe("function");
  });

  it("opens Courses when the notice's button is pressed, through the gate's own Learning controller", async () => {
    const learning = Vue.reactive({ learnMode: false, openCourses: vi.fn() });
    const { app, root, selection } = mountGate(learning, { scopeSelectionToCurrentProject: true });
    try {
      selection.data.value = { hasSelection: true, currentProject: { slug: mocks.slug } };
      selection.query.error.value = deletedError();
      await Vue.nextTick();
      expect(textOf(root)).toContain("This practice project is gone");
      const button = allNodes(root).find((node) => String(node.props?.class || "").includes("project-selection-gate__deleted-learning"));
      expect(learning.openCourses).not.toHaveBeenCalled();
      await button.props.onClick();
      expect(learning.openCourses).toHaveBeenCalledTimes(1);
    } finally { app.unmount(); mocks.resources.length = 0; }
  });

  it("leaves other load errors on the ordinary error notice", () => {
    const nodes = nodesOf(baseContext({ practiceDeleted: false, learning: null, openCourses: vi.fn() }));
    expect(texts(nodes)).not.toContain("This practice project is gone");
    expect(nodes.some((node) => node.props?.title === "Project could not load")).toBe(true);
  });
});

describe("the project picker", () => {
  afterEach(() => { mocks.resources.length = 0; });

  it("lists the projects the server gives, and has no Practice section: practice projects live only in Courses", async () => {
    const { app, root, selection } = mountGate(Vue.reactive({ learnMode: false, openCourses: vi.fn() }), {});
    try {
      selection.data.value = { hasSelection: false, projects: [{ slug: "my-shop", path: "/p/my-shop" }] };
      await Vue.nextTick();
      const text = textOf(root);
      expect(text).toContain("Choose a project");
      expect(text).toContain("my-shop");
      expect(text, "no section of practice projects, nothing to delete there").not.toMatch(/practice|delete/iu);
      expect(allNodes(root).some((node) => Object.keys(node.props || {}).some((key) => key.startsWith("data-practice")))).toBe(false);
    } finally { app.unmount(); }
  });
});

describe("the project picker in Learn mode", () => {
  afterEach(() => { mocks.resources.length = 0; });

  it("shows the server's listing as is, says when Learn mode is on and switches to Develop on request", async () => {
    const learning = Vue.reactive({ learnMode: true, toggleMode: vi.fn(async () => ({ on: false })) });
    const { gate, scope, selection } = openPage({}, learning);
    // The server lists no project of yours in Learn mode; practice projects are never listed.
    selection.data.value = { hasSelection: false, projects: [] };
    await Vue.nextTick();
    expect(gate.learnMode.value).toBe(true);
    expect(gate.projects.value).toEqual([]);
    expect(Object.hasOwn(gate, "practiceProjects")).toBe(false);
    await gate.toggleMode();
    expect(learning.toggleMode).toHaveBeenCalledTimes(1);
    learning.learnMode = false;
    selection.data.value = { hasSelection: false, projects: [{ slug: "my-shop", path: "/p/my-shop" }] };
    await Vue.nextTick();
    expect(gate.learnMode.value).toBe(false);
    expect(gate.projects.value.map(project => project.slug)).toEqual(["my-shop"]);
    scope.stop();
  });

  it("shows the server's reason, not a load error, when the mode refuses a project", async () => {
    const learning = Vue.reactive({ learnMode: true, toggleMode: vi.fn() });
    const { gate, emitted, scope, selection } = openPage({ scopeSelectionToCurrentProject: true }, learning);
    selection.query.error.value = Object.assign(new Error("You're in Learn mode. Press L to go back to your projects."),
      { status: 403, code: "vibe64_learning_mode_project" });
    await Vue.nextTick();
    expect(gate.learningModeBlocked.value).toBe(true);
    expect(gate.learningModeMessage.value).toBe("You're in Learn mode. Press L to go back to your projects.");
    expect(gate.errorMessage.value).toBe("");
    expect(emitted.some(([name]) => name === "error")).toBe(false);
    scope.stop();
  });
});
