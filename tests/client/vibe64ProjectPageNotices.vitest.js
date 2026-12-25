// The project workspace's page error and "project closed" notice float over its top: neither pushes the chat or Preview
// down when it appears or is dismissed, and both stay readable and pressable.
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileScript, parse } from "@vue/compiler-sfc";
import { describe, expect, it } from "vitest";
import * as Vue from "vue";
import { allNodes, compiledUi, createTreeRenderer } from "./helpers/compiledComponent.js";

const PAGE = path.resolve("src/pages/app/project/[slug].vue");
const uiWidget = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };
const slotted = (name) => ({ inheritAttrs: false,
  setup: (_props, { attrs, slots }) => () => Vue.h("div", { "data-stub": name, ...attrs },
    [slots.default?.({ title: "Shop" }), slots["top-left"]?.(), slots["top-right"]?.()]) });

function mountPage(page) {
  const imports = {
    vue: Vue,
    "@local/vibe64-accounts/client": { useVibe64Accounts: () => ({ status: Vue.ref(null) }) },
    "@local/vibe64-browser-loan/client": {
      BrowserLoanBanner: slotted("loan-banner"), BrowserLoanSwitch: slotted("loan-switch"), useBrowserLoan: () => ({})
    },
    "@/components/StudioAppShellLayout.vue": { default: slotted("shell") },
    "vue-router": { RouterView: slotted("router-view"), useRoute: () => ({ query: {} }) },
    "@jskit-ai/shell-web/client/components/ShellPageTitle": { default: slotted("page-title") },
    "@jskit-ai/shell-web/client/composables/useShellPageTitle": { useShellPageTitle: () => {} },
    "@/components/studio/ProjectSelectionGate.vue": { default: slotted("gate") },
    "@/components/studio/Vibe64AuthSettingsButton.vue": { default: slotted("account") },
    "@/components/studio/repository/Vibe64LocalRemoteControls.vue": { default: slotted("remotes") },
    "@/components/studio/Vibe64SessionPanel.vue": { default: slotted("sessions") },
    "@/components/learning/Vibe64LearningStage.vue": { default: slotted("lesson-stage") },
    "@/components/learning/Vibe64NoProjectPane.vue": { default: slotted("no-project") },
    "@/components/learning/Vibe64LearningCoursesItem.vue": { default: slotted("courses-item") },
    "@/components/studio/Vibe64ProjectPaneControls.vue": { default: slotted("pane-controls") },
    "@/composables/useVibe64AppPage.js": { useVibe64AppPage: () => page },
    "@/composables/useVibe64SessionSelection.js": { selectedSessionIdFromRoute: () => "" },
    "@/lib/vibe64PracticeProjectName.js": { projectDisplayName: () => "Shop", projectSubtitle: () => "" },
    "@/lib/vibe64WelcomeName.js": { VIBE64_WELCOME_NAME_KEY: Symbol("welcome") }
  };
  const component = compiledUi(PAGE, imports);
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component) });
  for (const tag of ["v-alert", "v-btn", "v-menu", "v-list", "v-list-item"]) app.component(tag, uiWidget);
  app.mount(root);
  return { app, root };
}

const pageFields = (overrides = {}) => ({
  chatCollapsed: false, projectClosedNotice: "", projectReopening: false, pageError: "", projectSlug: "shop",
  projectTitle: "Shop", projectTabs: [], switcherProjects: [], projectPane: "preview", emptySection: "",
  dashboardRouteActive: false, ...overrides
});
const insideClass = (node, className) => {
  for (let parent = node.parent; parent; parent = parent.parent) if (String(parent.props?.class || "").split(" ").includes(className)) return true;
  return false;
};

describe("the project page's notices", () => {
  it("floats the page error and the closed-project notice in one layer over the workspace", async () => {
    const { app, root } = mountPage(pageFields({ pageError: "Sessions could not load.", projectClosedNotice: "This project was closed." }));
    try {
      await Vue.nextTick();
      const alerts = allNodes(root).filter((node) => String(node.props?.class || "").includes("studio-screen__alert"));
      expect(alerts).toHaveLength(2);
      for (const alert of alerts) expect(insideClass(alert, "studio-screen__notices")).toBe(true);
    } finally { app.unmount(); }
  });

  it("adds no layer when there is nothing to say", async () => {
    const { app, root } = mountPage(pageFields());
    try {
      await Vue.nextTick();
      expect(allNodes(root).some((node) => String(node.props?.class || "").includes("studio-screen__notices"))).toBe(false);
    } finally { app.unmount(); }
  });

  it("takes the notices layer out of the page's flow", () => {
    const { descriptor } = parse(readFileSync(PAGE, "utf8"), { filename: PAGE });
    compileScript(descriptor, { id: "notices" });
    const css = descriptor.styles.map((style) => style.content).join("\n");
    const rule = (selector) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.]/gu, "\\.")}\\s*\\{([^}]*)\\}`, "u"))?.[1] || "";
    expect(rule(".studio-screen__notices")).toMatch(/position:\s*absolute/u);
    expect(rule(".studio-screen")).toMatch(/position:\s*relative/u);
    expect(rule(".studio-screen__alert"), "an alert over content is opaque").toMatch(/background:/u);
  });
});
