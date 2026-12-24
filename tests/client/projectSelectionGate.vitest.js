import * as Vue from "vue";
import { createRenderer, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resources: [], commands: [], next: {}, listPath: "", dialogs: [], push: null, answers: {} }));
vi.mock("@/lib/vibe64ProjectScope.js", async (importOriginal) => ({
  ...await importOriginal(), projectListPath: () => mocks.listPath
}));
vi.mock("@tanstack/vue-query", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, useQueryClient: () => new original.QueryClient() };
});
vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { slug: "hello-node" } }),
  useRouter: () => ({ push: (...args) => mocks.push?.(...args) })
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource(options) {
    const error = Vue.ref(mocks.next.error || null);
    const resource = { options, data: Vue.ref(mocks.next.data || null), query: { error },
      loadError: Vue.computed(() => error.value?.message || ""),
      isInitialLoading: Vue.ref(false), isLoading: Vue.ref(false), reload: vi.fn(async () => null) };
    mocks.resources.push(resource);
    return resource;
  }
}));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    mocks.commands.push(options);
    // Each command answers as its test sets it (by placement source), else { ok: true }.
    return Vue.reactive({ options, messageType: "", message: "", async run() { return mocks.answers[options.placementSource] || { ok: true }; } });
  }
}));
vi.mock("../../src/lib/vibe64AccountConnectionsDialog.js", () => ({
  requestVibe64AccountConnectionsDialog: (detail) => mocks.dialogs.push(detail)
}));

import ProjectSelectionGate from "../../src/components/studio/ProjectSelectionGate.vue";
import { TEAM_AI_REQUIRED_CODE, useProjectSelectionGate } from "../../src/composables/useProjectSelectionGate.js";
import { VIBE64_LEARNING_KEY } from "../../src/lib/vibe64AssistantHost.js";
import { idleLearning } from "./helpers/learningHostParts.js";

const gated = (ownerName = "Tony") => Object.assign(new Error(`Ask ${ownerName || "the workspace owner"} to set up AI for team members.`), {
  status: 403, code: "vibe64_team_ai_required", details: { ownerName } });
const teamAi = (extra = {}) => ({ available: true, ownerName: "Tony", memberCount: 2, ready: false, ...extra });
const text = (html) => html.replace(/<!--[\s\S]*?-->/gu, "").replace(/<[^>]+>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ");

afterEach(() => {
  mocks.resources.length = 0;
  mocks.commands.length = 0;
  mocks.listPath = "";
  mocks.dialogs.length = 0;
  mocks.next = {};
  mocks.push = null;
  mocks.answers = {};
});

// The gate's script without its template, for its handlers.
function mountGate(next, props = {}) {
  mocks.next = next;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const gate = Vue.ref();
  const app = renderer.createApp({ render: () => Vue.h({ ...ProjectSelectionGate, render: () => null }, { ...props, ref: gate }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_LEARNING_KEY, idleLearning());
  app.mount({});
  return { state: gate.value.$.setupState, unmount: () => app.unmount() };
}

async function renderGate(next, props = {}) {
  mocks.next = next;
  const app = Vue.createSSRApp({ render: () => Vue.h(ProjectSelectionGate, props, { default: () => Vue.h("p", "Project workspace") }) });
  app.use(createVuetify());
  app.provide(VIBE64_LEARNING_KEY, idleLearning());
  return renderToString(app);
}

describe("a team member's project before team AI is set up", () => {
  it("shows the team AI screen with the owner's name instead of a load error", async () => {
    expect(TEAM_AI_REQUIRED_CODE).toBe("vibe64_team_ai_required");
    const html = text(await renderGate({ error: gated() }, { scopeSelectionToCurrentProject: true }));
    expect(html).toContain("Team AI isn't set up yet");
    expect(html).toContain("Tony needs to set up AI for team members before you can open projects here.");
    expect(html).toContain("Ask Tony to set up AI for team members.");
    expect(html).toContain("Check again");
    expect(html).not.toContain("All projects");
    expect(html).not.toContain("Project could not load");
    expect(html).not.toContain("Project workspace");
  });

  it("names the workspace owner when the host has no name", async () => {
    const html = text(await renderGate({ error: gated("") }, { scopeSelectionToCurrentProject: true }));
    expect(html).toContain("The workspace owner needs to set up AI for team members");
    expect(html).toContain("Ask the workspace owner to set up AI for team members.");
  });

  it("offers All projects only where the host has a project list", async () => {
    mocks.listPath = "/projects";
    const html = await renderGate({ error: gated() }, { scopeSelectionToCurrentProject: true });
    expect(text(html)).toContain("All projects");
    expect(mountGate({ error: gated() }).state.projectsPath).toBe("/projects");
  });

  it("is a refusal, not an error: no error event, and Check again reads the selection again", async () => {
    mocks.next = { error: gated() };
    const emitted = [];
    const scope = Vue.effectScope();
    const gate = scope.run(() => useProjectSelectionGate((name, value) => emitted.push([name, value]),
      { scopeSelectionToCurrentProject: true }));
    expect(gate.teamAiBlocked.value).toBe(true);
    expect(gate.teamAiOwnerName.value).toBe("Tony");
    expect(gate.errorMessage.value).toBe("");
    expect(emitted).toEqual([]);
    await gate.loadProjectSelection();
    expect(mocks.resources[0].reload).toHaveBeenCalledTimes(1);
    mocks.resources[0].query.error.value = null;
    mocks.resources[0].data.value = { hasSelection: true, currentProject: { slug: "hello-node" } };
    await Vue.nextTick();
    expect(gate.teamAiBlocked.value).toBe(false);
    expect(emitted.at(-1)[0]).toBe("ready");
    scope.stop();
  });

  it("Check again re-reads the selection from the screen", async () => {
    const { state, unmount } = mountGate({ error: gated() }, { scopeSelectionToCurrentProject: true });
    await state.retryProject();
    expect(mocks.resources[0].reload).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe("a project the current Learn or Develop mode refuses", () => {
  it("shows the refusal and its switch in place of the project it last showed", async () => {
    const refused = Object.assign(new Error("This project belongs to Develop. Switch to Develop to open it."), {
      status: 409, code: "vibe64_learning_mode_project" });
    // The selection read keeps its last answer when the read is refused, as TanStack Query does.
    const html = await renderGate({ data: { hasSelection: true, currentProject: { slug: "hello-node" } }, error: refused },
      { scopeSelectionToCurrentProject: true });
    expect(html).toContain('data-test="learning-mode-project-note"');
    expect(text(html)).toContain("This project belongs to Develop. Switch to Develop to open it.");
    expect(text(html)).not.toContain("Project workspace");
  });
});

describe("the owner's project list", () => {
  const projects = [{ slug: "hello-node", path: "/p/hello-node", approvalsWaiting: 2 }, { slug: "shop", path: "/p/shop", approvalsWaiting: 0 }];

  it("prompts the owner while team members can't open projects", async () => {
    const html = text(await renderGate({ data: { hasSelection: false, projects, teamAi: teamAi() } }));
    expect(html).toContain("Team members can't open projects yet");
    expect(html).toContain("Set up AI for team members so they can work here.");
    expect(html).toContain("Set up team AI");
  });

  it("does not prompt without team members, once ready, or on a host without a team", async () => {
    for (const value of [teamAi({ memberCount: 0 }), teamAi({ ready: true }), teamAi({ available: false }), undefined]) {
      const html = text(await renderGate({ data: { hasSelection: false, projects, teamAi: value } }));
      expect(html).not.toContain("Team members can't open projects yet");
    }
  });

  it("opens AI setup at the team setup", () => {
    const { state, unmount } = mountGate({ data: { hasSelection: false, projects, teamAi: teamAi() } });
    state.openTeamAiSetup();
    expect(mocks.dialogs).toEqual([{ providerId: "ai", section: "team" }]);
    unmount();
  });

  it("selects a project at that project's own address, the only project the server selects", () => {
    const { unmount } = mountGate({ data: { hasSelection: false, projects } });
    const select = mocks.commands.find((options) => options.placementSource === "vibe64.projects.select");
    const context = { slug: "shop" };
    expect(select.buildCommandOptions({}, { context })).toEqual({ method: "POST", path: "/api/app/shop/vibe64/projects/select" });
    expect(select.buildRawPayload({}, { context })).toEqual({ slug: "shop" });
    unmount();
  });

  it("opens a selected or created project at its own page where the gate navigates, and stays put where it does not", async () => {
    const pushed = [];
    mocks.push = (path) => { pushed.push(path); };
    mocks.answers["vibe64.projects.create"] = { ok: true, currentProject: { slug: "bakery" } };
    const navigating = mountGate({ data: { hasSelection: false, projects } }, { navigateOnSelect: true });
    await navigating.state.handleSelectProject("shop");
    expect(pushed).toEqual(["/app/project/shop"]);
    navigating.state.newProjectName = "Bakery";
    await navigating.state.handleCreateProject();
    expect(pushed).toEqual(["/app/project/shop", "/app/project/bakery"]);
    // A create the server answers without a project goes nowhere.
    mocks.answers["vibe64.projects.create"] = { ok: true };
    navigating.state.newProjectName = "Nameless";
    await navigating.state.handleCreateProject();
    expect(pushed).toHaveLength(2);
    navigating.unmount();

    const staying = mountGate({ data: { hasSelection: false, projects } });
    await staying.state.handleSelectProject("shop");
    staying.state.newProjectName = "Bakery";
    mocks.answers["vibe64.projects.create"] = { ok: true, currentProject: { slug: "bakery" } };
    await staying.state.handleCreateProject();
    expect(pushed).toHaveLength(2);
    staying.unmount();
  });

  it("shows how many messages wait for approval on each project", async () => {
    const html = await renderGate({ data: { hasSelection: false, projects } });
    expect(text(html)).toContain("2 waiting");
    expect(html.match(/data-test="project-approvals-waiting"/gu)).toHaveLength(1);
  });
});

describe("the list a switch of mode or viewer shows", () => {
  // The gate's composable in a component, with a Learning host whose mode and viewer change.
  function mountSelection(learning) {
    const emitted = [];
    let gate = null;
    const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
    const app = renderer.createApp({
      setup() {
        gate = useProjectSelectionGate((name, value) => emitted.push([name, value]));
        return () => null;
      }
    });
    app.provide(VIBE64_LEARNING_KEY, learning);
    app.mount({});
    return { emitted, gate, unmount: () => app.unmount() };
  }
  const develop = { hasSelection: true, currentProject: { slug: "hello-node" }, projects: [{ slug: "hello-node" }, { slug: "shop" }] };
  const learn = { hasSelection: false, projects: [{ slug: "practice-1" }] };

  it("never shows Develop's list in Learn while Learn's own list loads", async () => {
    const learning = Vue.reactive(idleLearning({ state: { actorKey: "viewer-develop-first", modeBusy: "", modeRead: true } }));
    const { emitted, gate, unmount } = mountSelection(learning);
    mocks.resources[0].data.value = develop;
    await Vue.nextTick();
    expect(gate.projects.value.map(project => project.slug)).toEqual(["hello-node", "shop"]);
    const before = emitted.length;
    learning.learnMode = true;
    mocks.resources[0].data.value = null;
    await Vue.nextTick();
    expect(gate.projects.value).toEqual([]);
    expect(gate.selectionReady.value).toBe(false);
    expect(emitted.slice(before).map(([name]) => name)).not.toContain("ready");
    mocks.resources[0].data.value = learn;
    await Vue.nextTick();
    expect(gate.projects.value.map(project => project.slug)).toEqual(["practice-1"]);
    unmount();
  });

  it("never shows Learn's list in Develop, nor one viewer's list to the next", async () => {
    const learning = Vue.reactive(idleLearning({ learnMode: true,
      state: { actorKey: "viewer-learn-first", modeBusy: "", modeRead: true } }));
    const { gate, unmount } = mountSelection(learning);
    mocks.resources[0].data.value = learn;
    await Vue.nextTick();
    learning.learnMode = false;
    mocks.resources[0].data.value = null;
    await Vue.nextTick();
    expect(gate.projects.value).toEqual([]);
    expect(gate.selectionReady.value).toBe(false);
    // Back in Learn, the same viewer sees Learn's list at once; another viewer does not.
    learning.learnMode = true;
    await Vue.nextTick();
    expect(gate.projects.value.map(project => project.slug)).toEqual(["practice-1"]);
    learning.state.actorKey = "viewer-next";
    await Vue.nextTick();
    expect(gate.projects.value).toEqual([]);
    unmount();
  });
});
