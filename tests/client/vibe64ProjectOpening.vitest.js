import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";

const mocks = vi.hoisted(() => ({
  command: null, requests: [], realtime: [], selectionReload: vi.fn(), listPath: "", send: null, projectsRead: null,
  otherCommandRuns: []
}));
vi.mock("@/lib/vibe64ProjectScope.js", async (importOriginal) => ({
  ...await importOriginal(), projectListPath: () => mocks.listPath
}));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent(options) { mocks.realtime.push(options); } }));
vi.mock("@/composables/useVibe64ProjectsResource.js", () => ({
  useVibe64ProjectsResource: () => ({
    loadError: Vue.ref(""), projects: Vue.ref([]), isLoading: Vue.ref(false),
    targetRoot: Vue.ref("/projects/shop"),
    resource: { query: { refetch: (options) => mocks.projectsRead(options) } }
  })
}));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand(options) {
    if (!options.apiSuffix.endsWith("/open")) return { run: vi.fn(() => { mocks.otherCommandRuns.push(options.apiSuffix); }) };
    mocks.command = Vue.reactive({
      canRun: true,
      isRunning: false,
      async run(context) {
        if (!this.canRun || this.isRunning) return null;
        this.isRunning = true;
        const commandOptions = options.buildCommandOptions(null, { context });
        // Each request the open sends, through the command's own client when it has one, waits for the test's answer.
        mocks.send = () => {
          const request = Promise.withResolvers();
          mocks.requests.push({ context, options: commandOptions, ...request });
          return request.promise;
        };
        try {
          return await (options.client || { request: mocks.send }).request(commandOptions.path,
            { method: commandOptions.method, body: options.buildRawPayload(null, { context }) });
        } finally { this.isRunning = false; }
      }
    });
    return mocks.command;
  }
}));
vi.mock("@/composables/useProjectSelectionGate.js", () => ({
  useProjectSelectionGate: () => ({
    busy: Vue.ref(false), creating: Vue.ref(false), errorMessage: Vue.ref(""),
    hasSelection: Vue.ref(true), practiceDeleted: Vue.ref(false), learningModeBlocked: Vue.ref(false), teamAiBlocked: Vue.ref(false),
    projectSelection: Vue.ref({ hasSelection: true }),
    projects: Vue.ref([]), projectsRoot: Vue.ref("/projects"), newProjectName: Vue.ref(""),
    selectingSlug: Vue.ref(""), selectionInitialLoading: Vue.ref(false), selectionReady: Vue.ref(true),
    loadProjectSelection: mocks.selectionReload
  })
}));
vi.mock("@/components/studio/StudioErrorNotice.vue", () => ({ default: {
  setup: (_props, { slots }) => () => Vue.h("aside", slots.actions?.())
} }));
vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthrough("button") }));
vi.mock("vuetify/components/VAlert", () => ({ VAlert: passthrough("aside") }));
vi.mock("vuetify/components/VSkeletonLoader", () => ({ VSkeletonLoader: passthrough("div") }));
vi.mock("vuetify/components/VSheet", () => ({ VSheet: passthrough("section") }));
vi.mock("vuetify/components/VForm", () => ({ VForm: passthrough("form") }));
vi.mock("vuetify/components/VTextField", () => ({ VTextField: passthrough("input") }));

import { useVibe64AppPage } from "../../src/composables/useVibe64AppPage.js";
import { useVibe64Issues } from "../../src/composables/useVibe64Issues.js";
import ProjectSelectionGate from "../../src/components/studio/ProjectSelectionGate.vue";
import { idleLearning } from "./helpers/learningHostParts.js";
import { provideShellContext } from "./helpers/shellContext.js";
import { VIBE64_UNSENT_CHATS_KEY } from "../../src/lib/vibe64AssistantHost.js";
import { NO_PROJECT_REOPEN, VIBE64_PROJECT_REOPEN_KEY } from "../../src/lib/vibe64ProjectReopen.js";

const filename = new URL("../../src/components/studio/ProjectSelectionGate.vue", import.meta.url).pathname;
const { descriptor } = parse(fs.readFileSync(filename, "utf8"), { filename });
const bindings = compileScript(descriptor, { id: "project-opening" }).bindings;
const { code } = compile(descriptor.template.content, { mode: "function", prefixIdentifiers: true, bindingMetadata: bindings });
ProjectSelectionGate.render = new Function("Vue", code)(Vue);

function passthrough(tag) {
  return Vue.defineComponent({ setup: (_props, { attrs, slots }) => () => Vue.h(tag, attrs, slots.default?.()) });
}

const dispose = [];
// The open's own client sends through this one.
configureHttpWebClient({ request: () => mocks.send() });
afterEach(() => { while (dispose.length) dispose.pop()(); mocks.listPath = ""; vi.unstubAllGlobals(); vi.useRealTimers(); });
const success = { ok: true, runtime: { open: true } };
async function flush() { for (let i = 0; i < 8; i += 1) await Vue.nextTick(); }

// unsent: whether the mounted chat holds words not yet delivered.
async function mountPage(path = "/app/project/shop", { unsent = Vue.ref(false) } = {}) {
  mocks.requests = [];
  mocks.realtime = [];
  mocks.otherCommandRuns = [];
  mocks.projectsRead = vi.fn(async () => ({ data: projectsAnswer({ open: true }) }));
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/app/project/:slug", component: { render: () => null } },
    { path: "/app/project/:slug/dashboard/files", component: { render: () => null } },
    { path: "/app/project/:slug/dashboard/settings", component: { render: () => null } },
    { path: "/app/project/:slug/dashboard/:page", component: { render: () => null } },
    { path: "/app", component: { render: () => null } },
    { path: "/projects", component: { render: () => null } }
  ] });
  await router.push(path);
  const renderer = Vue.createRenderer({
    createElement: (type) => ({ type, children: [], props: {} }),
    createText: (text) => ({ type: "text", text, children: [] }),
    createComment: (text) => ({ type: "comment", text, children: [] }),
    insert(node, parent, anchor) {
      const previous = node.parent?.children.indexOf(node) ?? -1;
      if (previous >= 0) node.parent.children.splice(previous, 1);
      node.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) parent.children.push(node); else parent.children.splice(index, 0, node);
    },
    remove(node) {
      const index = node.parent?.children.indexOf(node) ?? -1;
      if (index >= 0) node.parent.children.splice(index, 1);
      node.parent = null;
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null,
    patchProp: (node, key, _old, value) => { node.props[key] = value; },
    setElementText: (node, text) => { node.text = text; node.children = []; },
    setText: (node, text) => { node.text = text; }
  });
  let page;
  let issues;
  const sessionMounted = vi.fn();
  // The Reopen the page supplies to what it shows (a closed project's Preview).
  const supplied = { reopen: NO_PROJECT_REOPEN };
  const Session = Vue.defineComponent({ setup() {
    sessionMounted();
    Vue.inject(VIBE64_UNSENT_CHATS_KEY, null)?.add(() => unsent.value);
    supplied.reopen = Vue.inject(VIBE64_PROJECT_REOPEN_KEY, NO_PROJECT_REOPEN);
    return () => Vue.h("article", "Assistant ready");
  } });
  const app = renderer.createApp({ setup() {
    page = useVibe64AppPage();
    issues = useVibe64Issues(Vue.ref({ active: false }));
    return () => Vue.h(ProjectSelectionGate, {
      runtimeReady: page.projectRuntimeReady.value,
      runtimeError: page.projectRuntimeError.value,
      onRetryRuntime: page.retryProjectRuntime
    }, { default: () => Vue.h(Session) });
  } });
  app.use(router);
  const queryClient = new QueryClient();
  app.use(VueQueryPlugin, { queryClient });
  for (const [name, tag] of Object.entries({
    "v-skeleton-loader": "div", "v-alert": "aside", "v-btn": "button",
    "v-text-field": "input", "v-form": "form", "v-sheet": "section"
  })) app.component(name, passthrough(tag));
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  provideShellContext(app, { learning: idleLearning() });
  const root = { children: [] };
  app.mount(root);
  dispose.push(() => app.unmount());
  await flush();
  return { page, issues, queryClient, root, router, sessionMounted, supplied };
}
// A projects read naming the routed project with this runtime state.
function projectsAnswer(runtime) {
  const project = { slug: "shop", runtime };
  return { ok: true, currentProject: project, projects: [project] };
}
// A browser document whose visibility the test changes; `show(false)` hides the tab, `show(true)` shows it again.
function fakeDocument({ hidden = false } = {}) {
  const listeners = new Map();
  const doc = {
    hidden,
    get visibilityState() { return doc.hidden ? "hidden" : "visible"; },
    body: { classList: { toggle() {} } },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    show(visible) {
      doc.hidden = !visible;
      for (const listener of [...(listeners.get("visibilitychange") || [])]) listener();
    }
  };
  vi.stubGlobal("document", doc);
  return doc;
}
// The realtime socket's own connection events, as the page listens for them.
function connection(name) {
  return mocks.realtime.find((entry) => entry.event === name).onEvent({ event: name, payload: undefined });
}
// Mounts the routed project with its open answered, so the page is ready.
async function mountOpenedPage(options) {
  const view = await mountPage(undefined, options);
  mocks.requests[0].resolve(success);
  await flush();
  return view;
}
async function settle() { await flush(); await flush(); }

function find(node, type) {
  if (node.type === type) return node;
  for (const child of node.children || []) { const found = find(child, type); if (found) return found; }
  return null;
}

describe("opening a routed project", () => {
  it("refreshes only the notified project's GitHub caches and retains the comment draft and filters", async () => {
    const view = await mountPage();
    const filters = { issue: "40", issueState: "closed", issueSearch: "draft", issueLabel: ["bug", "help wanted"] };
    await view.router.replace({ query: filters });
    view.issues.draft.value = "An unsent comment";
    const base = "/api/app/shop/vibe64";
    const keys = [
      ["vibe64.issues", `${base}/issues`, { state: "closed", labels: ["bug", "help wanted"] }],
      ["vibe64.issue", `${base}/issues/40`, ""],
      ["vibe64.issue", `${base}/issues/41`, "older-page"],
      ["vibe64.issueLabels", `${base}/issue-labels`],
      ["vibe64.issueMentions", `${base}/issue-mentions`, 40],
      ["vibe64.pullRequests", `${base}/pull-requests`, { state: "open" }],
      ["vibe64.pullRequest", `${base}/pull-requests`, "7"]
    ];
    const unrelated = ["vibe64.issue", "/api/app/other/vibe64/issues/40", ""];
    view.queryClient.setQueryData(undefined, { ok: true });
    for (const key of [...keys, unrelated]) view.queryClient.setQueryData(key, { ok: true });
    const event = { payload: { projectSlug: "shop", githubRefresh: true } };
    const listener = mocks.realtime.find((entry) => entry.matches(event));
    expect(listener).toBeDefined();
    expect(listener.matches({ payload: { projectSlug: "other", githubRefresh: true } })).toBe(false);
    expect(listener.matches({ payload: { projectSlug: "shop" } })).toBe(false);
    await listener.onEvent(event);
    for (const key of keys) expect(view.queryClient.getQueryState(key).isInvalidated).toBe(true);
    expect(view.queryClient.getQueryState(unrelated).isInvalidated).toBe(false);
    expect(view.issues.draft.value).toBe("An unsent comment");
    expect(view.router.currentRoute.value.query).toEqual(filters);
    expect(view.issues.selectedLabels.value).toEqual(["bug", "help wanted"]);
    mocks.requests[0].resolve(success);
    await flush();
  });

  it("returns to /app when the open project closes and the host has no project list", async () => {
    const view = await mountPage();
    const event = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false } } };
    const listener = mocks.realtime.find((entry) => entry.matches(event));
    expect(listener).toBeDefined();
    const push = vi.spyOn(view.router, "push");
    listener.onEvent(event);
    await push.mock.results[0].value;
    expect(view.router.currentRoute.value.fullPath).toBe("/app");
    expect(view.page.pageError.value).toBe("Project is closed.");
  });

  it("returns to the host's project list, naming the closed project, where the host has one", async () => {
    mocks.listPath = "/projects";
    const view = await mountPage();
    const event = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false } } };
    const push = vi.spyOn(view.router, "push");
    mocks.realtime.find((entry) => entry.matches(event)).onEvent(event);
    await push.mock.results[0].value;
    expect(view.router.currentRoute.value.path).toBe("/projects");
    expect(view.router.currentRoute.value.query).toEqual({ projectClosed: "shop" });
  });

  // The project stays open when its page goes: the person's other tabs and idle cleanup decide when it closes, so
  // leaving the page, or the page unloading, sends nothing and leaves nothing behind to send it.
  it("opens the project and sends nothing to close it when the person leaves its page or the page goes away", async () => {
    const listened = [];
    vi.stubGlobal("window", { addEventListener: (type) => listened.push(type), removeEventListener() {},
      location: { origin: "http://vibe64.local", href: "http://vibe64.local/app/project/shop" } });
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("navigator", { sendBeacon: vi.fn() });
    const doc = fakeDocument();
    const listen = doc.addEventListener;
    doc.addEventListener = (type, listener) => { listened.push(type); listen(type, listener); };
    const view = await mountOpenedPage();
    expect(mocks.requests.map(({ options }) => options.path)).toEqual([expect.stringContaining("/project-runtime/open")]);
    await view.router.push("/app");
    await flush();
    dispose.pop()();
    await flush();
    expect(mocks.requests).toHaveLength(1);
    expect(mocks.otherCommandRuns).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(navigator.sendBeacon).not.toHaveBeenCalled();
    expect(listened.filter((type) => ["pagehide", "beforeunload", "unload"].includes(type))).toEqual([]);
  });

  // 2026-11-05: idle cleanup closed a project as its owner sent a message, and
  // the page left the project with the message.
  it("stays on a project idle cleanup closed while its chat holds unsent words, until a reopen", async () => {
    const unsent = Vue.ref(true);
    const view = await mountPage(undefined, { unsent });
    mocks.requests[0].resolve(success);
    await flush();
    const closed = (fields) => ({ payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false }, ...fields } });
    const push = vi.spyOn(view.router, "push");
    const idle = closed({ runtimeDormantClose: true, runtimeCloseReason: "idle-timeout" });
    mocks.realtime.find((entry) => entry.matches(idle)).onEvent(idle);
    await flush();
    expect(push).not.toHaveBeenCalled();
    expect(view.router.currentRoute.value.path).toBe("/app/project/shop");
    expect(view.page.projectClosedNotice.value).toMatch(/^Idle cleanup closed this project\. Your chat is kept/u);
    expect(view.page.projectRuntimeReady.value).toBe(true);
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
    // The page's later reads of the closed project close it again; the page stays.
    unsent.value = false;
    const reread = closed({ runtimeCloseReason: "project-runtime-marker-missing" });
    mocks.realtime.find((entry) => entry.matches(reread)).onEvent(reread);
    await flush();
    expect(push).not.toHaveBeenCalled();
    const reopening = view.page.reopenProject();
    await flush();
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    mocks.requests[1].resolve(success);
    await reopening;
    expect(view.page.projectClosedNotice.value).toBe("");
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
  });

  it("clears the closed notice when a sent message opens the project again", async () => {
    const view = await mountPage(undefined, { unsent: Vue.ref(true) });
    mocks.requests[0].resolve(success);
    await flush();
    const idle = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false }, runtimeDormantClose: true } };
    mocks.realtime.find((entry) => entry.matches(idle)).onEvent(idle);
    expect(view.page.projectClosedNotice.value).not.toBe("");
    const opened = { payload: { projectSlug: "shop", action: "runtime-opened", runtime: { open: true } } };
    const listener = mocks.realtime.find((entry) => entry.matches(opened));
    expect(listener.matches({ payload: { ...opened.payload, projectSlug: "other" } })).toBe(false);
    listener.onEvent(opened);
    expect(view.page.projectClosedNotice.value).toBe("");
    expect(mocks.requests).toHaveLength(1);
  });

  it("leaves a project idle cleanup closed when its chats hold nothing unsent", async () => {
    const view = await mountPage();
    mocks.requests[0].resolve(success);
    await flush();
    const idle = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false }, runtimeDormantClose: true } };
    const push = vi.spyOn(view.router, "push");
    mocks.realtime.find((entry) => entry.matches(idle)).onEvent(idle);
    await push.mock.results[0].value;
    expect(view.router.currentRoute.value.fullPath).toBe("/app");
    expect(view.page.projectClosedNotice.value).toBe("");
  });

  it("keeps project pane navigation scoped to the selected project", async () => {
    const view = await mountPage();
    expect(view.page.projectPaneNavigationVisible.value).toBe(false);
    view.page.handleProjectSelectionReady({ currentProject: { slug: "books" } });
    expect(view.page.projectPaneNavigationVisible.value).toBe(false);
    view.page.handleProjectSelectionReady({ currentProject: { slug: "shop" } });
    expect(view.page.projectPaneNavigationVisible.value).toBe(true);
    await view.router.push("/app/project/other");
    await flush();
    expect(view.page.projectPaneNavigationVisible.value).toBe(false);
    view.page.handleProjectSelectionReady({ projectSlug: "other" });
    expect(view.page.projectPaneNavigationVisible.value).toBe(true);
    view.page.handleProjectSelectionError("Selection failed.");
    expect(view.page.projectPaneNavigationVisible.value).toBe(false);
    mocks.requests[0].resolve(success);
    await flush();
  });

  it("holds cached session content until the direct-link open request succeeds", async () => {
    const view = await mountPage();
    expect(mocks.requests).toHaveLength(1);
    expect(mocks.requests[0].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    expect(view.sessionMounted).not.toHaveBeenCalled();
    mocks.requests[0].resolve(success);
    await flush();
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
    expect(view.page.projectRuntimeReady.value).toBe(true);
  });

  it("shows an opening failure and retries from the visible action without reloading", async () => {
    const view = await mountPage();
    mocks.requests[0].reject(new Error("Project could not open."));
    await flush();
    expect(view.sessionMounted).not.toHaveBeenCalled();
    expect(view.page.projectRuntimeError.value).toBe("Project could not open.");
    const retry = find(view.root, "button");
    expect(retry).toBeTruthy();
    retry.props.onClick();
    await flush();
    expect(mocks.requests).toHaveLength(2);
    mocks.requests[1].resolve(success);
    await flush();
    expect(view.page.projectRuntimeError.value).toBe("");
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
  });

  // An open that arrives while idle cleanup closes the project waits for that Close, which can outlast the hosted
  // edge's minute.
  it("repeats an open held behind idle cleanup's Close until the project opens", async () => {
    const view = await mountPage();
    mocks.requests[0].resolve({ ok: true, opening: true, waitingFor: "project-close" });
    await flush();
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options).toEqual(mocks.requests[0].options);
    expect(view.page.projectRuntimeReady.value).toBe(false);
    expect(view.sessionMounted).not.toHaveBeenCalled();
    mocks.requests[1].resolve(success);
    await flush();
    expect(view.page.projectRuntimeReady.value).toBe(true);
    expect(view.page.projectRuntimeError.value).toBe("");
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
  });

  it.each([0, 502, 504])("repeats an open whose answer was lost with status %s, and never shows that failure", async (status) => {
    const view = await mountPage();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    mocks.requests[0].reject(Object.assign(new Error(`Request failed with status ${status}.`), { status }));
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(mocks.requests).toHaveLength(2);
    expect(view.page.projectRuntimeError.value).toBe("");
    mocks.requests[1].resolve(success);
    await flush();
    expect(view.page.projectRuntimeReady.value).toBe(true);
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
  });

  it("words an open failure the server did not word, never showing its status", async () => {
    const view = await mountPage();
    mocks.requests[0].reject(Object.assign(new Error("Request failed with status 404."), { status: 404 }));
    await flush();
    expect(view.page.projectRuntimeError.value).toBe("The project could not be opened. Try again.");
    expect(view.sessionMounted).not.toHaveBeenCalled();
  });

  it("opens the latest project after an earlier navigation's request finishes", async () => {
    const view = await mountPage();
    await view.router.push("/app/project/other");
    await flush();
    expect(mocks.requests).toHaveLength(1);
    mocks.requests[0].resolve(success);
    await flush();
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].context.projectSlug).toBe("other");
    expect(view.sessionMounted).not.toHaveBeenCalled();
    mocks.requests[1].resolve(success);
    await flush();
    expect(view.sessionMounted).toHaveBeenCalledTimes(1);
  });

  it("reuses a healthy same-project route and reopens on explicit selection from Dashboard", async () => {
    const view = await mountPage();
    mocks.requests[0].resolve(success);
    await flush();
    await view.router.push("/app/project/shop");
    await flush();
    expect(mocks.requests).toHaveLength(1);
    expect(view.page.projectRuntimeReady.value).toBe(true);
    await view.router.push("/app/project/shop/dashboard/files");
    await flush();
    expect(mocks.requests).toHaveLength(1);
    view.page.openProject({ slug: "shop" });
    await flush();
    expect(mocks.requests).toHaveLength(2);
    // The project is not ready again until the reopening answers.
    expect(view.page.projectRuntimeReady.value).toBe(false);
    mocks.requests[1].resolve(success);
    await flush();
    expect(view.page.projectRuntimeReady.value).toBe(true);
  });

  it("does not reuse an earlier opening when returning while another project is opening", async () => {
    const view = await mountPage();
    mocks.requests[0].resolve(success);
    await flush();
    await view.router.push("/app/project/other");
    await flush();
    await view.router.push("/app/project/shop");
    await flush();
    expect(view.page.projectRuntimeReady.value).toBe(false);
    mocks.requests[1].resolve(success);
    await flush();
    expect(mocks.requests).toHaveLength(3);
    expect(mocks.requests[2].context.projectSlug).toBe("shop");
    expect(view.page.projectRuntimeReady.value).toBe(false);
    mocks.requests[2].resolve(success);
    await flush();
    expect(view.page.projectRuntimeReady.value).toBe(true);
  });

  it("opens a phone at a Dashboard page's address on the project side before its session loads", async () => {
    const opened = async (path, { phone = true } = {}) => {
      vi.stubGlobal("window", {
        location: new URL("http://vibe64.local/"),
        matchMedia: () => ({ matches: phone, addEventListener() {}, removeEventListener() {} })
      });
      const { page, sessionMounted } = await mountPage(path);
      expect(sessionMounted).not.toHaveBeenCalled();
      return [page.chatCollapsed.value, page.chatToggleTitle.value];
    };
    // Reload, Back or a link to Files: the tool's own side, not chat until its session loads.
    expect(await opened("/app/project/shop/dashboard/files")).toEqual([true, "Show chat"]);
    // A link to any other Dashboard page (Settings, Env, App access) opens that page, as it does on a wide screen.
    expect(await opened("/app/project/shop/dashboard/settings")).toEqual([true, "Show chat"]);
    expect(await opened("/app/project/shop/dashboard/env")).toEqual([true, "Show chat"]);
    expect(await opened("/app/project/shop/dashboard/access")).toEqual([true, "Show chat"]);
    // The project's own address names no page: the phone shows the chat.
    expect(await opened("/app/project/shop")).toEqual([false, "Show project"]);
    expect(await opened("/app/project/shop/dashboard/files", { phone: false })).toEqual([false, "Collapse chat"]);
    expect(await opened("/app/project/shop/dashboard/settings", { phone: false })).toEqual([false, "Collapse chat"]);
  });

  // The page template calls this when a session's chat asks for attention (vibe64RecoveryChatAttention.vitest.js).
  it("shows the chat again, and offers the project, when something in the chat asks for it", async () => {
    vi.stubGlobal("window", {
      location: new URL("http://vibe64.local/"),
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    });
    const { page } = await mountPage("/app/project/shop/dashboard/files");
    expect(page.chatCollapsed.value).toBe(true);
    page.setChatCollapsed(false);
    expect(page.chatCollapsed.value).toBe(false);
    expect(page.chatToggleTitle.value).toBe("Show project");
  });
});

// Item 9: coming back to a project re-reads it, and reopens it only when it was closed for being idle.
describe("coming back to a routed project", () => {
  it("reopens a project idle cleanup closed when the connection returns while the tab is visible", async () => {
    fakeDocument();
    const view = await mountOpenedPage({ unsent: Vue.ref(true) });
    const idle = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false }, runtimeDormantClose: true } };
    mocks.realtime.find((entry) => entry.matches(idle)).onEvent(idle);
    expect(view.page.projectClosedNotice.value).not.toBe("");
    connection("disconnect");
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "idle-timeout", closedAt: "2026-12-14T08:00:00.000Z" }) });
    connection("connect");
    await settle();
    // One read, joining the one reconnect recovery already started.
    expect(mocks.projectsRead).toHaveBeenCalledTimes(1);
    expect(mocks.projectsRead).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    mocks.requests[1].resolve(success);
    await settle();
    expect(view.page.projectClosedNotice.value).toBe("");
    expect(view.page.projectRuntimeReady.value).toBe(true);
    expect(mocks.requests).toHaveLength(2);
  });

  it("waits while the tab is hidden, and reopens the idle-closed project once the tab is shown", async () => {
    const doc = fakeDocument();
    await mountOpenedPage();
    doc.show(false);
    connection("disconnect");
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "idle-timeout" }) });
    connection("connect");
    await settle();
    expect(mocks.projectsRead).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveLength(1);
    doc.show(true);
    await settle();
    expect(mocks.projectsRead).toHaveBeenCalledTimes(1);
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    mocks.requests[1].resolve(success);
    await settle();
  });

  it("joins a return already under way instead of reading again", async () => {
    const doc = fakeDocument();
    await mountOpenedPage();
    const read = Promise.withResolvers();
    mocks.projectsRead.mockReturnValue(read.promise);
    connection("disconnect");
    connection("connect");
    doc.show(true);
    await settle();
    expect(mocks.projectsRead).toHaveBeenCalledTimes(1);
    read.resolve({ data: projectsAnswer({ open: false, closeReason: "idle-timeout" }) });
    await settle();
    expect(mocks.requests).toHaveLength(2);
    mocks.requests[1].resolve(success);
    await settle();
  });

  it("never reopens a project closed on purpose, and goes the closed path", async () => {
    fakeDocument();
    const view = await mountOpenedPage();
    const push = vi.spyOn(view.router, "push");
    connection("disconnect");
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "user-close-project" }) });
    connection("connect");
    await settle();
    expect(mocks.projectsRead).toHaveBeenCalledTimes(1);
    expect(mocks.requests).toHaveLength(1);
    await push.mock.results[0].value;
    expect(view.router.currentRoute.value.fullPath).toBe("/app");
    expect(view.page.pageError.value).toBe("Project is closed.");
  });

  it("does nothing more when the project is still open", async () => {
    const doc = fakeDocument();
    const view = await mountOpenedPage();
    const push = vi.spyOn(view.router, "push");
    connection("disconnect");
    connection("connect");
    await settle();
    doc.show(false);
    doc.show(true);
    await settle();
    // The return was caught up already: showing the tab again owes nothing.
    expect(mocks.projectsRead).toHaveBeenCalledTimes(1);
    expect(mocks.requests).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
    expect(view.page.projectClosedNotice.value).toBe("");
  });

  // Review 2026-12-14: every tab shown read the whole project catalogue again. While the connection stays up the
  // page hears a close as it happens, and one that died while hidden is reconnected when shown, which catches up.
  // The connection stayed up while the tab was hidden, so idle cleanup's close arrived live: the hidden tab keeps the
  // project and reopens it only when the person comes back to it, never while nobody looks.
  it("keeps a hidden tab on a project idle cleanup closed while it was hidden, and reopens it once shown", async () => {
    const doc = fakeDocument();
    const view = await mountOpenedPage();
    doc.show(false);
    const idle = { payload: { projectSlug: "shop", action: "runtime-closed", runtime: { open: false }, runtimeDormantClose: true } };
    const push = vi.spyOn(view.router, "push");
    mocks.realtime.find((entry) => entry.matches(idle)).onEvent(idle);
    await settle();
    expect(push).not.toHaveBeenCalled();
    expect(mocks.projectsRead).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveLength(1);
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "idle-timeout" }) });
    doc.show(true);
    await settle();
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    mocks.requests[1].resolve(success);
    await settle();
    expect(push).not.toHaveBeenCalled();
  });

  it("reads nothing when the tab is shown and its connection never dropped", async () => {
    const doc = fakeDocument();
    await mountOpenedPage();
    for (let shown = 0; shown < 3; shown += 1) {
      doc.show(false);
      doc.show(true);
    }
    await settle();
    expect(mocks.projectsRead).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveLength(1);
  });

  // Review 2026-12-14: the person moved to another project while the return's reopen was under way.
  it("leaves another project the person moved to without the idle notice when the return's reopen fails", async () => {
    fakeDocument();
    const view = await mountOpenedPage();
    connection("disconnect");
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "idle-timeout" }) });
    connection("connect");
    await settle();
    expect(mocks.requests).toHaveLength(2);
    await view.router.push("/app/project/other");
    await settle();
    mocks.requests[1].reject(Object.assign(new Error("Close another project to open this one."), { status: 409 }));
    await settle();
    expect(view.page.projectSlug.value).toBe("other");
    expect(view.page.projectClosedNotice.value).toBe("");
    mocks.requests.at(-1).resolve(success);
    await settle();
  });

  it("reads nothing on the first connect at load", async () => {
    fakeDocument();
    await mountOpenedPage();
    connection("connect");
    await settle();
    expect(mocks.projectsRead).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveLength(1);
  });
});

// Review 2026-12-14: a host's own project page, which never supplied the Reopen, offered none in its closed Preview. The page's composable supplies it, so every host that uses it does.
describe("the Reopen the page supplies", () => {
  it("reaches what the page shows, reopens the project and says while it is reopening", async () => {
    fakeDocument();
    const view = await mountOpenedPage();
    const { reopen, reopening } = view.supplied.reopen;
    expect(view.supplied.reopen).not.toBe(NO_PROJECT_REOPEN);
    expect(Vue.unref(reopening)).toBe(false);
    const reopened = reopen();
    await settle();
    expect(mocks.requests).toHaveLength(2);
    expect(mocks.requests[1].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    expect(Vue.unref(reopening)).toBe(true);
    mocks.requests[1].resolve(success);
    expect(await reopened).toBe(true);
    expect(Vue.unref(reopening)).toBe(false);
  });
});

// Item 10: a failed automatic reopen leaves the visible notice and its Reopen.
describe("an automatic reopen that fails", () => {
  it("keeps the idle notice and the refusal's words, and reopens only from Reopen, which clears them", async () => {
    fakeDocument();
    const view = await mountOpenedPage();
    const push = vi.spyOn(view.router, "push");
    connection("disconnect");
    mocks.projectsRead.mockResolvedValue({ data: projectsAnswer({ open: false, closeReason: "idle-timeout" }) });
    connection("connect");
    await settle();
    expect(mocks.requests).toHaveLength(2);
    mocks.requests[1].reject(Object.assign(new Error("Close another project to open this one."), { status: 409 }));
    await settle();
    expect(view.page.projectClosedNotice.value).toMatch(/^Idle cleanup closed this project\. Your chat is kept/u);
    expect(view.page.projectRuntimeError.value).toBe("Close another project to open this one.");
    expect(push).not.toHaveBeenCalled();
    // Nothing reopens by itself.
    await settle();
    expect(mocks.requests).toHaveLength(2);
    const reopening = view.page.reopenProject();
    await settle();
    expect(mocks.requests).toHaveLength(3);
    expect(mocks.requests[2].options.path).toBe("/api/app/shop/vibe64/project-runtime/open");
    mocks.requests[2].resolve(success);
    expect(await reopening).toBe(true);
    expect(view.page.projectClosedNotice.value).toBe("");
    // The reopened project no longer shows the refusal that came before it.
    expect(view.page.projectRuntimeError.value).toBe("");
  });
});
