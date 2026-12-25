import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import SectionContainerShell from "../../src/components/SectionContainerShell.vue";
import { VIBE64_SESSION_TOOL_DEFINITIONS, vibe64SessionToolGuideId } from "../../src/lib/vibe64SessionToolDefinitions.js";
import { learningVocabulary } from "../../packages/vibe64-training/src/shared/learningVocabulary.js";

// "Show me" rings the open pane when the learner is already at the place. On a
// phone the header tabs and the Dashboard menu are hidden, so the open panes
// and the Dashboard section select carry `data-vibe64-guide-pane` anchors.

function host(tag) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    }
  });
}

vi.mock("vuetify/components/VSheet", () => ({ VSheet: host("div") }));
vi.mock("vuetify/components/VSelect", () => ({ VSelect: host("select") }));
vi.mock("vuetify/components/VList", () => ({ VList: host("ul") }));
vi.mock("vuetify/components/VDialog", () => ({ VDialog: host("div") }));
vi.mock("vuetify/components/VBtn", () => ({ VBtn: host("button") }));
// The project panel's neighbours: it lays them out and puts the guide anchors on its own panes and buttons.
vi.mock("../../src/components/studio/Vibe64DestinationButton.vue", () => ({
  default: defineComponent({ props: { place: { type: String, default: "" } }, setup: () => () => h("button", { type: "button" }) })
}));
vi.mock("../../src/components/studio/Vibe64DashboardShell.vue", () => ({ default: host("div") }));
vi.mock("../../src/components/learning/Vibe64LessonSheet.vue", () => ({ default: host("div") }));
vi.mock("../../src/components/common/Vibe64AsyncModuleState.vue", () => ({ default: host("div") }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue", () => ({ default: host("div") }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: host("div") }));
// The architecture view is one async tool: its navigation slot holds that pane's Dashboard button.
vi.mock("@local/vibe64-system-graph/client", () => ({
  loadVibe64ArchitectureView: async () => defineComponent({ setup: (_props, { slots }) => () => h("div", slots.navigation?.()) })
}));
// The panel loads that view through the app's recoverable async component, whose load a server render does not wait
// for: here it is Vue's own, which the render awaits.
vi.mock("@/lib/vibe64AsyncComponent.js", async () => {
  const { defineAsyncComponent } = await import("vue");
  return { defineVibe64AsyncComponent: ({ loader }) => defineAsyncComponent(async () => (await loader()).default) };
});
import Vibe64AutopilotProjectPanel from "../../src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue";
import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";

async function renderShell({ phone }) {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: phone }) });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  await router.push("/app/project/alpha/dashboard/env");
  const app = createSSRApp({
    render: () => h(SectionContainerShell, {
      navigationGuidePane: "dashboard",
      mobileSectionLinks: [{ id: "env", label: "Env", to: "/app/project/alpha/dashboard/env" }]
    }, { tabs: () => h("span", "tabs"), default: () => h("p", "content") })
  });
  app.use(router);
  return renderToString(app);
}

// Paths are public's own, whatever directory vitest starts in.
function fromPublic(relative) {
  return fileURLToPath(new URL(`../../${relative}`, import.meta.url));
}

// The project panel with the Autopilot view's parts it reads, rendered as the server renders it.
async function renderProjectPanel({ projectPane, rightPaneTab }) {
  const view = {
    assistantAccessScopeKey: ref("scope"), assistantCanUsePurpose: () => false, assistantPurposes: {},
    dashboardContext: {}, dashboardRouteVisible: ref(true), dashboardShellVisible: ref(true), lessonShown: ref(false),
    projectSlug: ref("alpha"), rightPaneTab: ref(rightPaneTab), rightPaneTabMounted: (tab) => tab === "system",
    sessionSourceRoot: ref(""), sourceToolLoading: ref(false), systemRestoreRequest: ref(null),
    Vibe64OutputControls: host("div"),
    props: { active: true, projectPane, session: {}, sessionSelectionArchived: false, page: null }
  };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  await router.push("/app/project/alpha");
  const app = createSSRApp({ render: () => h(Vibe64AutopilotProjectPanel, { view }) });
  app.use(router);
  app.provide(VIBE64_AI_TASKS_KEY, { task: null });
  return renderToString(app);
}

// Each rendered element that carries a guide pane anchor, in page order.
function guidePanes(html) {
  return [...html.matchAll(/<(\w+)\s([^>]*\bdata-vibe64-guide-pane="([^"]*)"[^>]*)>/gu)].map(([, tag, attributes, pane]) => ({
    pane, role: attributes.match(/\brole="([^"]*)"/u)?.[1], tag
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("guide pane anchors", () => {
  it("anchors the Dashboard section select on a phone and the section menu otherwise", async () => {
    const phone = await renderShell({ phone: true });
    expect(phone).toMatch(/<select[^>]*class="section-container-shell__mobile-select"[^>]*data-vibe64-guide-pane="dashboard"/u);
    expect(phone).not.toContain("section-container-shell__nav");

    const wide = await renderShell({ phone: false });
    expect(wide).toMatch(/<nav[^>]*class="section-container-shell__nav"[^>]*data-vibe64-guide-pane="dashboard"/u);
    expect(wide).not.toContain("section-container-shell__mobile-select");
  });

  it("leaves the page's one main landmark to the layout, so the dashboard shell adds no second one", async () => {
    const wide = await renderShell({ phone: false });
    expect(wide).toContain('class="section-container-shell__content"');
    expect(wide).not.toMatch(/<main[\s>]/u);
  });

  it("names every guided session tool pane by its declared guide place", () => {
    const places = new Set(learningVocabulary.places().flatMap(place => place.steps.map(step => step.id)));
    for (const tool of VIBE64_SESSION_TOOL_DEFINITIONS) {
      expect(vibe64SessionToolGuideId(tool.id)).toBe(tool.guideId);
      if (tool.guideId) expect(places.has(tool.guideId)).toBe(true);
    }
    expect(vibe64SessionToolGuideId("dashboard")).toBeUndefined();
    expect(vibe64SessionToolGuideId("ai-terminal")).toBeUndefined();
  });

  it("anchors every lesson companion place on its real control", () => {
    const anchors = {
      lesson: "src/components/learning/Vibe64LessonToggle.vue", chat: "src/components/studio/vibe64-session/Vibe64AutopilotChat.vue",
      save: "src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue", "reload-preview": "src/components/studio/Vibe64PreviewAddressBar.vue",
      colleague: "packages/vibe64-colleague/src/client/Vibe64Colleague.vue", courses: "src/components/learning/Vibe64LearningStepBar.vue",
      "lesson-bar": "src/components/learning/Vibe64LearningStepBar.vue"
    };
    for (const [place, file] of Object.entries(anchors)) {
      expect(learningVocabulary.place(place)?.steps.at(-1).id, place).toBe(place);
      const source = readFileSync(fromPublic(file), "utf8");
      expect(source, `${place} in ${file}`).toMatch(new RegExp(`data-vibe64-guide="${place}"`, "u"));
    }
    expect(readFileSync(fromPublic("src/components/learning/Vibe64LearningCoursesItem.vue"), "utf8")).toContain('data-vibe64-guide="courses"');
  });

  it("marks each open project pane, rendered, with its guide place", async () => {
    const file = fromPublic("src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue");
    expect(parse(readFileSync(file, "utf8"), { filename: file }).errors).toEqual([]);
    const toolPane = (tool, tag) => ({ pane: vibe64SessionToolGuideId(tool), role: "tabpanel", tag });

    const dashboard = guidePanes(await renderProjectPanel({ projectPane: "dashboard", rightPaneTab: "changes" }));
    // The routed page carries the open tool's place; each standalone tool pane carries its own.
    expect(dashboard.filter((anchor) => anchor.role === "tabpanel")).toEqual([
      toolPane("changes", "div"), toolPane("changes", "section"), toolPane("editor", "section"),
      toolPane("database", "section"), toolPane("system", "section"), { pane: "preview", role: "tabpanel", tag: "div" }
    ]);
    for (const tool of ["changes", "editor", "database", "system"]) expect(vibe64SessionToolGuideId(tool), tool).toBeTruthy();
    // A standalone tool pane hides the Dashboard shell's section select, so its own Dashboard button is the
    // Dashboard step there (the architecture pane's button is in the architecture view's navigation slot).
    expect(dashboard.filter((anchor) => anchor.tag === "button")).toEqual(
      Array.from({ length: 4 }, () => ({ pane: "dashboard", role: undefined, tag: "button" }))
    );

    const preview = guidePanes(await renderProjectPanel({ projectPane: "preview", rightPaneTab: "changes" }));
    expect(preview.filter((anchor) => anchor.pane === "preview")).toEqual([{ pane: "preview", role: "tabpanel", tag: "div" }]);
  });

  it("anchors the preview and Dashboard places on the shells around the project panel", () => {
    // A standalone tool pane's own top bar has no Up arrow, so the app shell never carries an anchor.
    expect(readFileSync(fromPublic("src/components/StudioAppShellLayout.vue"), "utf8")).not.toMatch(/ShellUpButton|data-vibe64-guide-pane/u);
    const empty = readFileSync(fromPublic("src/components/studio/Vibe64EmptySessionLayout.vue"), "utf8");
    const emptyPane = empty.match(/<div(?=[^>]*class="studio-ai-sessions__preview-empty-pane")[^>]*>/u)?.[0];
    expect(emptyPane).toContain('data-vibe64-guide-pane="preview"');
    expect(readFileSync(fromPublic("src/components/studio/Vibe64DashboardShell.vue"), "utf8")).toContain('navigation-guide-pane="dashboard"');
  });
});
