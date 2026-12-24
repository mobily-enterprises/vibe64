import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import * as Vue from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configureHttpWebClient,
  getHttpWebClient
} from "@jskit-ai/http-web/client/lib/httpClient";

import {
  PROJECT_SELECTION_ENDPOINT,
  VIBE64_CONNECTIONS_CHANGED_EVENT,
  VIBE64_PROJECT_CHANGED_EVENT,
  projectSelectionQueryKey
} from "../../src/lib/studioGateApi.js";
import {
  projectSelectionGateEndpoint,
  projectSelectionGateQueryKey
} from "../../src/composables/useProjectSelectionGate.js";
import {
  resolveWebSocketUrl,
  resolveStudioRequestUrl,
  scopedDevelopmentApiUrl,
  scopedDevelopmentApiPathname
} from "../../src/lib/studioUrls.js";
import {
  vibe64AgentTerminalWebSocketUrl
} from "../../src/lib/vibe64SessionApi.js";
import {
  vibe64ProjectScopedStorageKey,
  vibe64ProjectQueryScope,
  normalizeProjectRoutePath,
  projectAppPath,
  projectSlugFromPathname
} from "../../src/lib/vibe64ProjectScope.js";
import { VIBE64_WELCOME_NAME_KEY } from "../../src/lib/vibe64WelcomeName.js";
import { ACCOUNTS_ENDPOINT } from "../../packages/vibe64-accounts/src/client/lib/accountsGateApi.js";
import { VIBE64_ACCOUNTS_CHANGED_EVENT } from "../../packages/vibe64-accounts/src/shared/accountEvents.js";

// What the page gives its account settings and its sessions: the account status and the welcome name.
const projectQueryMocks = vi.hoisted(() => ({ route: null, settingsAccounts: undefined, welcomeName: undefined }));
vi.mock("vue-router", () => ({
  RouterView: { render: () => null },
  useRoute: () => projectQueryMocks.route,
  useRouter: () => ({ push: vi.fn(), afterEach: vi.fn(() => vi.fn()), resolve: () => ({ matched: [] }) })
}));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: () => ({
    canRun: true, isRunning: false, message: "", messageType: "",
    run: vi.fn(async () => ({ ok: true, runtime: { open: true } }))
  })
}));
vi.mock("@/components/StudioAppShellLayout.vue", () => ({ default: passthroughComponent("section") }));
vi.mock("@/components/studio/Vibe64AuthSettingsButton.vue", () => ({ default: {
  props: { accounts: { type: Object, default: null } },
  setup(props) {
    projectQueryMocks.settingsAccounts = props.accounts;
    return () => null;
  }
} }));
vi.mock("@/components/studio/StudioErrorNotice.vue", () => ({ default: passthroughComponent("aside") }));
vi.mock("@/components/studio/Vibe64SessionPanel.vue", () => ({
  default: Vue.defineComponent({
    inheritAttrs: false,
    props: { projectContext: { type: Object, required: true } },
    setup(props) {
      projectQueryMocks.welcomeName = Vue.inject(VIBE64_WELCOME_NAME_KEY, null);
      return () => Vue.h("article", { "data-project-slug": props.projectContext.slug });
    }
  })
}));
vi.mock("vuetify", () => ({ useDisplay: () => ({ smAndDown: Vue.ref(false) }) }));
vi.mock("vuetify/components/VAlert", () => ({ VAlert: passthroughComponent("aside") }));
vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VForm", () => ({ VForm: passthroughComponent("form") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("span") }));
vi.mock("vuetify/components/VList", () => ({
  VList: passthroughComponent("ul"),
  VListItem: passthroughComponent("li")
}));
vi.mock("vuetify/components/VMenu", () => ({ VMenu: passthroughComponent("div") }));
vi.mock("vuetify/components/VSheet", () => ({ VSheet: passthroughComponent("section") }));
vi.mock("vuetify/components/VSkeletonLoader", () => ({ VSkeletonLoader: passthroughComponent("div") }));
vi.mock("vuetify/components/VTextField", () => ({ VTextField: passthroughComponent("input") }));

import ProjectPage from "../../src/pages/app/project/[slug].vue";
import { useVibe64ProjectsResource } from "../../src/composables/useVibe64ProjectsResource.js";
import { VIBE64_LEARNING_KEY } from "../../src/lib/vibe64AssistantHost.js";
import ProjectSelectionGate from "../../src/components/studio/ProjectSelectionGate.vue";
import { idleLearning } from "./helpers/learningHostParts.js";
import Vibe64ProjectPaneControls from "../../src/components/studio/Vibe64ProjectPaneControls.vue";
import { provideShellContext } from "./helpers/shellContext.js";

for (const [component, file] of [
  [ProjectPage, "../../src/pages/app/project/[slug].vue"],
  [ProjectSelectionGate, "../../src/components/studio/ProjectSelectionGate.vue"],
  [Vibe64ProjectPaneControls, "../../src/components/studio/Vibe64ProjectPaneControls.vue"]
]) {
  const filename = new URL(file, import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const script = compileScript(descriptor, { id: "project-query-owner-test" });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: script.bindings,
    mode: "function",
    prefixIdentifiers: true
  }).code)(Vue);
}

function passthroughComponent(element) {
  return Vue.defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => Vue.h(element, attrs, Object.values(slots).flatMap((slot) => slot({ props: {} })));
    }
  });
}

function projectSelection(slug) {
  const project = { slug, path: `/projects/${slug}`, runtime: { open: true } };
  return {
    currentProject: project,
    hasSelection: true,
    ok: true,
    projects: [project],
    projectsRoot: "/projects",
    targetRoot: project.path
  };
}

function findNode(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function mountProjectQueries(slug, { catalog = null, welcomeName = null } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const requests = [];
  const learningRequests = [];
  const accountRequests = [];
  let preferredName = "Ada";
  const listeners = new Map();
  const socket = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
    },
    off(event, handler) {
      listeners.get(event)?.delete(handler);
    }
  };
  configureHttpWebClient({
    request(url, options) {
      expect(options.method).toBe("GET");
      if (["/api/vibe64/training/courses", "/api/vibe64/training/learning"].includes(url)) {
        learningRequests.push(url);
        return Promise.resolve({ ok: true, available: false, courses: [], sessions: [] });
      }
      if (url === ACCOUNTS_ENDPOINT) {
        accountRequests.push(url);
        return Promise.resolve({ ok: true, ready: true, accounts: [], personalProfile: { available: true, preferredName } });
      }
      const response = Promise.withResolvers();
      requests.push({ url, ...response });
      return response.promise;
    }
  });
  if (catalog) queryClient.setQueryData(projectSelectionQueryKey("app", "public", slug), catalog);
  const route = Vue.reactive({ params: { slug }, path: projectAppPath(slug), query: {} });
  projectQueryMocks.route = route;
  const renderer = Vue.createRenderer({
    createElement: (type) => ({ type, children: [], props: {}, parent: null, style: {} }),
    createComment: (text) => ({ type: "comment", text, children: [], props: {} }),
    createText: (text) => ({ type: "text", text, children: [], props: {} }),
    insert(child, parent, anchor = null) {
      const previous = child.parent?.children?.indexOf(child) ?? -1;
      if (previous >= 0) child.parent.children.splice(previous, 1);
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) parent.children.push(child);
      else parent.children.splice(index, 0, child);
    },
    remove(child) {
      const index = child.parent?.children?.indexOf(child) ?? -1;
      if (index >= 0) child.parent.children.splice(index, 1);
    },
    parentNode: (node) => node.parent,
    nextSibling(node) {
      return node.parent?.children[node.parent.children.indexOf(node) + 1] || null;
    },
    patchProp: (node, key, _previous, value) => { node.props[key] = value; },
    setElementText: (node, text) => { node.text = text; },
    setText: (node, text) => { node.text = text; }
  });
  const app = renderer.createApp(ProjectPage);
  for (const [name, element] of [
    ["VAlert", "aside"], ["VBtn", "button"], ["VForm", "form"], ["VIcon", "span"],
    ["VList", "ul"], ["VListItem", "li"], ["VMenu", "div"], ["VSheet", "section"],
    ["VSkeletonLoader", "div"], ["VTextField", "input"]
  ]) app.component(name, passthroughComponent(element));
  app.use(VueQueryPlugin, { queryClient });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  provideShellContext(app, { learning: idleLearning() });
  if (welcomeName) app.provide(VIBE64_WELCOME_NAME_KEY, welcomeName);
  const container = { children: [], props: {}, type: "root" };
  app.mount(container);
  return {
    queryClient,
    requests,
    learningRequests,
    accountRequests,
    route,
    renderedProject: () => findNode(container, (node) => node.type === "article")?.props["data-project-slug"],
    navigationVisible: () => Boolean(findNode(container, (node) => node.props.role === "tablist")),
    skeletonVisible: () => Boolean(findNode(container, (node) => node.props["aria-label"] === "Loading project")),
    async projectChanged() {
      for (const handler of listeners.get(VIBE64_PROJECT_CHANGED_EVENT) || []) {
        handler({ projectSlug: route.params.slug });
      }
      await Vue.nextTick();
    },
    async accountsChanged(name) {
      preferredName = name;
      for (const handler of listeners.get(VIBE64_ACCOUNTS_CHANGED_EVENT) || []) handler({ accountId: "profile" });
      await Vue.nextTick();
    },
    listenerCount: () => [...listeners.values()].reduce((count, handlers) => count + handlers.size, 0),
    async resolveProject(projectSlug) {
      const queries = queryClient.getQueryCache().findAll({
        queryKey: projectSelectionQueryKey("app", "public", projectSlug)
      });
      const pending = queries.map((query) => query.promise);
      for (const request of requests) {
        if (request.url === `/api/app/${projectSlug}/vibe64/projects`) request.resolve(projectSelection(projectSlug));
      }
      await Promise.all(pending);
      await Vue.nextTick();
    },
    close() {
      app.unmount();
      queryClient.clear();
      for (const request of requests) request.resolve({});
    }
  };
}

describe("Vibe64 project client scope", () => {
  afterEach(() => {
    configureHttpWebClient();
    vi.unstubAllGlobals();
  });

  it("derives project scope from development paths", () => {
    expect(projectAppPath("alpha_1")).toBe("/app/project/alpha_1");
    expect(projectAppPath("beta-2", "/dashboard/history")).toBe("/app/project/beta-2/dashboard/history");
    expect(normalizeProjectRoutePath("app/project/beta-2/dashboard/history/")).toBe("/app/project/beta-2/dashboard/history");
    expect(normalizeProjectRoutePath("//app//project//beta-2//dashboard//history//")).toBe("/app/project/beta-2/dashboard/history");
    expect(normalizeProjectRoutePath("/")).toBe("/");
    expect(projectSlugFromPathname("/app/project/alpha_1")).toBe("alpha_1");
    expect(projectSlugFromPathname("/app/project/beta-2/dashboard/history")).toBe("beta-2");
    expect(projectSlugFromPathname("/app")).toBe("");
    expect(projectSlugFromPathname("/app/alpha_1")).toBe("");
    // A typed or broken address whose escape cannot be read names no project, as the router keeps it.
    expect(projectSlugFromPathname("/app/project/%E0%A4%A")).toBe("");
    expect(projectSlugFromPathname("/app/project/%E0%A4%A/dashboard")).toBe("");
  });

  it("scopes a page whose address has an unreadable escape as no project", () => {
    vi.stubGlobal("window", { location: { pathname: "/app/project/%E0%A4%A" } });
    expect(vibe64ProjectQueryScope()).toEqual(["project", "unscoped"]);
    expect(vibe64ProjectScopedStorageKey("vibe64:selected-session-id")).toBe("vibe64:selected-session-id:project:unscoped");
  });

  it("adds project scope to query and storage keys", () => {
    expect(VIBE64_CONNECTIONS_CHANGED_EVENT).toBe("vibe64.connections.changed");
    expect(vibe64ProjectQueryScope("alpha_1")).toEqual(["project", "alpha_1"]);
    expect(vibe64ProjectQueryScope()).toEqual(["project", "unscoped"]);
    expect(vibe64ProjectScopedStorageKey("vibe64:selected-session-id", "alpha_1"))
      .toBe("vibe64:selected-session-id:project:alpha_1");

  });

  it("does not rewrite global Studio and owner API paths into project API paths", () => {
    expect(scopedDevelopmentApiPathname("/api/studio/health", "alpha_1"))
      .toBe("/api/studio/health");
    expect(scopedDevelopmentApiPathname("/api/studio/health/tools", "alpha_1"))
      .toBe("/api/studio/health/tools");
    expect(scopedDevelopmentApiPathname("/api/vibe64/voice/voices", "alpha_1"))
      .toBe("/api/vibe64/voice/voices");
    expect(scopedDevelopmentApiPathname("/api/studio/browser-lifecycle/ws", "alpha_1"))
      .toBe("/api/studio/browser-lifecycle/ws");
    expect(scopedDevelopmentApiPathname("/api/vibe64/projects", "alpha_1"))
      .toBe("/api/vibe64/projects");
    expect(scopedDevelopmentApiPathname("/api/vibe64/projects/alpha_1/repository/github", "alpha_1"))
      .toBe("/api/vibe64/projects/alpha_1/repository/github");
    expect(scopedDevelopmentApiPathname("/api/vibe64/github/repositories/search", "alpha_1"))
      .toBe("/api/vibe64/github/repositories/search");
    // A person's secure requests are theirs across projects: their page and Colleague's cards read them from any page.
    expect(scopedDevelopmentApiPathname("/api/vibe64/secure-requests", "alpha_1")).toBe("/api/vibe64/secure-requests");
    expect(scopedDevelopmentApiPathname("/api/vibe64/secure-requests/abc", "alpha_1")).toBe("/api/vibe64/secure-requests/abc");
    // The lent browser is the person's, not a project's: Your browser reads and saves it from any page.
    for (const path of ["/api/vibe64/browser-loan", "/api/vibe64/browser-loan/site-lists", "/api/vibe64/browser-extension.zip"]) {
      expect(scopedDevelopmentApiPathname(path, "alpha_1"), path).toBe(path);
    }
    for (const project of ["alpha_1", "other-project"]) {
      for (const suffix of ["?clientId=tab-1", "/messages", "/focus", "/navigation/ack", "/stop"]) {
        const url = `/api/vibe64/colleague${suffix}`;
        expect(scopedDevelopmentApiUrl(url, project)).toBe(url);
      }
    }
  });

  it("keeps every workspace route reachable from a project page, as the route table records it", () => {
    // The page's one HTTP client scopes each /api/studio and /api/vibe64 path to the project the page shows, unless
    // the path is global. A workspace route (no /api/app/:slug) the client scopes must be registered under the
    // project too, or a request from a project page reaches no route.
    const table = readFileSync(new URL("../server/vibe64RouteTableSnapshot.unit.test.js", import.meta.url), "utf8")
      .split("\n").map((line) => line.trim().split(" ")).filter(([method, path]) => /^[A-Z]+$/u.test(method) && path?.startsWith("/api/"));
    const recorded = new Set(table.map(([method, path]) => `${method} ${path}`));
    // Opened as links the server builds (a Page's view and its files), never requested through the page's client.
    const linksOnly = new Set(["/api/vibe64/pages/view/:token", "/api/vibe64/pages/files/:token/*"]);
    const unreachable = table
      .filter(([, path]) => !path.startsWith("/api/app/") && !linksOnly.has(path))
      .filter(([method, path]) => {
        const scoped = scopedDevelopmentApiPathname(path, "shop");
        return scoped !== path && !recorded.has(`${method} ${scoped.replace("/api/app/shop/", "/api/app/:slug/")}`);
      })
      .map(([method, path]) => `${method} ${path}`);
    expect(table.length).toBeGreaterThan(300);
    expect(unreachable).toEqual([]);
    // Report a problem sends from any page, a project's included, to the workspace's one send route.
    for (const path of ["/api/studio/problem-report", "/api/studio/problem-report/send"]) {
      expect(scopedDevelopmentApiUrl(path, "shop"), path).toBe(path);
    }
  });

  it("resolves direct browser transport URLs through the current project scope", () => {
    vi.stubGlobal("window", {
      location: {
        host: "127.0.0.1:5173",
        origin: "http://127.0.0.1:5173",
        pathname: "/app/project/alpha_1/dashboard/health"
      }
    });

    expect(resolveStudioRequestUrl("/api/studio/health"))
      .toBe("/api/studio/health");
    expect(resolveWebSocketUrl("/api/studio/browser-lifecycle/ws"))
      .toBe("ws://127.0.0.1:5173/api/studio/browser-lifecycle/ws");
  });

  it("keeps authenticated lesson resources global through the real resolver and HTTP client on a project page", async () => {
    const attemptId = "f3420000-0000-4000-8000-000000000001";
    const resourceUrl = `/api/vibe64/training/attempts/${attemptId}/visuals/client-server`;
    vi.stubGlobal("window", { location: {
      origin: "http://127.0.0.1:5173", pathname: `/app/project/training-${attemptId}`
    } });
    configureHttpWebClient({ csrf: { enabled: false }, resolveRequestUrl: resolveStudioRequestUrl });
    const requestedUrls = [];
    vi.stubGlobal("fetch", vi.fn(async url => {
      requestedUrls.push(url);
      return { headers: { get: () => "application/json" }, ok: true, status: 200,
        json: async () => ({ id: "client-server" }) };
    }));
    expect(resolveStudioRequestUrl(resourceUrl)).toBe(resourceUrl);
    const result = await getHttpWebClient().request(resolveStudioRequestUrl(resourceUrl), { method: "GET" });
    expect(result.id).toBe("client-server");
    expect(requestedUrls).toEqual([resourceUrl]);
    expect(resolveStudioRequestUrl(`${resourceUrl}?retry=1#diagram`)).toBe(`${resourceUrl}?retry=1#diagram`);
    const absolute = `http://127.0.0.1:5173${resourceUrl}`;
    expect(resolveStudioRequestUrl(absolute)).toBe(absolute);
    expect(scopedDevelopmentApiPathname("/api/vibe64/training", "alpha_1")).toBe("/api/vibe64/training");
    expect(scopedDevelopmentApiPathname(resourceUrl, "other-project")).toBe(resourceUrl);
    expect(scopedDevelopmentApiPathname("/api/vibe64/training-other", "alpha_1"))
      .toBe("/api/app/alpha_1/vibe64/training-other");
    expect(scopedDevelopmentApiPathname(resourceUrl, "alpha_1", { scopeGlobalPaths: true }))
      .toBe(`/api/app/alpha_1${resourceUrl.slice("/api".length)}`);
    expect(resolveStudioRequestUrl("/api/vibe64/sessions/session-one/output-runs"))
      .toBe(`/api/app/training-${attemptId}/vibe64/sessions/session-one/output-runs`);
  });

  it("adds the tab origin to session assistant terminal WebSocket URLs", () => {
    vi.stubGlobal("window", {
      location: {
        host: "127.0.0.1:5173",
        origin: "http://127.0.0.1:5173",
        pathname: "/app/project/alpha_1"
      }
    });

    const url = vibe64AgentTerminalWebSocketUrl("session 1", "terminal 1");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/app/alpha_1/vibe64/sessions/session%201/agent-terminal/terminal%201/ws");
    expect(parsed.searchParams.get("originId")).toMatch(/^tab:/u);
  });

  it("scopes direct command URLs through the current project scope", () => {
    vi.stubGlobal("window", {
      location: {
        origin: "http://127.0.0.1:5173",
        pathname: "/app/project/shop"
      }
    });

    expect(scopedDevelopmentApiUrl("/api/vibe64/sessions/session-1/output-runs"))
      .toBe("/api/app/shop/vibe64/sessions/session-1/output-runs");
  });

  it("keeps JSKIT HTTP client project catalog requests global on project pages", async () => {
    const requestedUrls = [];
    configureHttpWebClient({
      csrf: {
        enabled: false
      },
      resolveRequestUrl(url) {
        return resolveStudioRequestUrl(url);
      }
    });
    vi.stubGlobal("window", {
      location: {
        origin: "http://127.0.0.1:5173",
        pathname: "/app/project/shop"
      }
    });
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      requestedUrls.push(url);
      return {
        headers: {
          get: () => "application/json"
        },
        json: async () => ({
          ok: true,
          projects: []
        }),
        ok: true,
        status: 200
      };
    }));

    await getHttpWebClient().request(PROJECT_SELECTION_ENDPOINT, { method: "GET" });

    expect(requestedUrls).toEqual([
      "/api/vibe64/projects"
    ]);
  });

  it("scopes the project selection gate endpoint on project pages without changing catalog defaults", () => {
    expect(projectSelectionGateEndpoint({
      projectSlug: "alpha_1"
    })).toBe(PROJECT_SELECTION_ENDPOINT);
    expect(projectSelectionGateQueryKey({
      ownershipFilter: "public",
      projectSlug: "alpha_1",
      surfaceId: "app"
    })).toEqual(projectSelectionQueryKey("app", "public", "alpha_1"));

    expect(projectSelectionGateEndpoint({
      projectSlug: "alpha_1",
      scopeSelectionToCurrentProject: true
    })).toBe("/api/app/alpha_1/vibe64/projects");
    expect(projectSelectionGateQueryKey({
      ownershipFilter: "public",
      projectSlug: "alpha_1",
      scopeSelectionToCurrentProject: true,
      surfaceId: "app"
    })).toEqual([
      ...projectSelectionQueryKey("app", "public", "alpha_1"),
      "route-selection"
    ]);
  });

  it("caches Learn mode's project list apart from Develop's", () => {
    const develop = projectSelectionGateQueryKey({ ownershipFilter: "public", surfaceId: "app" });
    expect(develop).toEqual(projectSelectionQueryKey("app", "public", ""));
    expect(projectSelectionGateQueryKey({ learnMode: true, ownershipFilter: "public", surfaceId: "app" }))
      .toEqual([...develop, "learn"]);
    expect(projectSelectionGateQueryKey({
      learnMode: true, ownershipFilter: "public", projectSlug: "alpha_1", scopeSelectionToCurrentProject: true, surfaceId: "app"
    })).toEqual([...projectSelectionQueryKey("app", "public", "alpha_1"), "route-selection", "learn"]);
  });

  it("never shows Learn mode's empty list in Develop, and a list read in a mode the tab missed rereads the mode", async () => {
    // The server lists no project of yours in Learn mode and says which mode it read the list in.
    const server = { learnMode: false };
    const project = { slug: "alpha" };
    const reads = [];
    configureHttpWebClient({
      request(url) {
        reads.push(url);
        return Promise.resolve({ ok: true, learnMode: server.learnMode, projects: server.learnMode ? [] : [project] });
      }
    });
    const learning = Vue.reactive({
      learnMode: false,
      state: { actorKey: "owner", modeBusy: "", modeRead: true },
      readLearningMode: vi.fn(async () => null)
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let projects;
    const renderer = Vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
    const app = renderer.createApp({ setup() { projects = useVibe64ProjectsResource().projects; return () => null; } });
    app.use(VueQueryPlugin, { queryClient });
    app.provide(VIBE64_LEARNING_KEY, learning);
    app.mount({});
    try {
      await vi.waitFor(() => expect(projects.value).toEqual([project]));
      // L to Learn: Learn's list is read and cached apart.
      server.learnMode = true;
      learning.learnMode = true;
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      await vi.waitFor(() => expect(projects.value).toEqual([]));
      // L back to Develop: Develop's own list at once, then read afresh.
      server.learnMode = false;
      learning.learnMode = false;
      await Vue.nextTick();
      expect(projects.value).toEqual([project]);
      await vi.waitFor(() => expect(reads).toHaveLength(3));
      expect(learning.readLearningMode).not.toHaveBeenCalled();

      // A switch to Learn this tab never heard of: the next list says Learn, so the tab reads its mode again.
      server.learnMode = true;
      await queryClient.refetchQueries();
      await vi.waitFor(() => expect(learning.readLearningMode).toHaveBeenCalledTimes(1));
      // Mid-switch, L's own answer settles the mode.
      learning.state.modeBusy = "set";
      server.learnMode = false;
      await queryClient.refetchQueries();
      server.learnMode = true;
      await queryClient.refetchQueries();
      await Vue.nextTick();
      expect(learning.readLearningMode).toHaveBeenCalledTimes(1);
    } finally {
      app.unmount();
      queryClient.clear();
    }
  });

  it("shares one scoped project query and initial request between the app and its gate", async () => {
    const slug = "shared-query-project";
    const fixture = mountProjectQueries(slug);
    try {
      // The project page reads no Learning resources; L reads them only while open.
      expect(fixture.learningRequests).toEqual([]);
      expect(fixture.requests.map(({ url }) => url)).toEqual([
        `/api/app/${slug}/vibe64/projects`
      ]);
      const queries = fixture.queryClient.getQueryCache().findAll({
        queryKey: projectSelectionQueryKey("app", "public", slug)
      });
      expect(queries).toHaveLength(1);
      expect(queries[0].getObserversCount()).toBe(2);
      expect(fixture.renderedProject()).toBeUndefined();
      expect(fixture.navigationVisible()).toBe(false);

      await fixture.resolveProject(slug);
      expect(fixture.renderedProject()).toBe(slug);
      expect(fixture.navigationVisible()).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("shares the destination query while project switching excludes late prior-project data", async () => {
    const firstSlug = "route-query-a";
    const nextSlug = "route-query-b";
    const fixture = mountProjectQueries(firstSlug);
    try {
      await fixture.resolveProject(firstSlug);
      expect(fixture.renderedProject()).toBe(firstSlug);
      expect(fixture.navigationVisible()).toBe(true);
      const earlierRefresh = fixture.queryClient.refetchQueries({
        queryKey: projectSelectionQueryKey("app", "public", firstSlug)
      });

      fixture.route.params.slug = nextSlug;
      fixture.route.path = projectAppPath(nextSlug);
      await Vue.nextTick();
      expect(fixture.renderedProject()).toBeUndefined();
      expect(fixture.navigationVisible()).toBe(false);
      expect(fixture.requests.filter(({ url }) => url === `/api/app/${nextSlug}/vibe64/projects`))
        .toHaveLength(1);
      const nextQueries = fixture.queryClient.getQueryCache().findAll({
        queryKey: projectSelectionQueryKey("app", "public", nextSlug)
      });
      expect(nextQueries).toHaveLength(1);
      expect(nextQueries[0].getObserversCount()).toBe(2);

      await fixture.resolveProject(nextSlug);
      expect(fixture.renderedProject()).toBe(nextSlug);
      expect(fixture.navigationVisible()).toBe(true);
      await fixture.resolveProject(firstSlug);
      await earlierRefresh;
      expect(fixture.renderedProject()).toBe(nextSlug);
      expect(fixture.navigationVisible()).toBe(true);

      fixture.route.params.slug = firstSlug;
      fixture.route.path = projectAppPath(firstSlug);
      await vi.waitFor(() => expect(fixture.renderedProject()).toBe(firstSlug));
      expect(fixture.navigationVisible()).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("refreshes the shared warm projects query once per realtime event without invalidating other scopes", async () => {
    const slug = "realtime-query-project";
    const fixture = mountProjectQueries(slug, { catalog: projectSelection("catalog-project") });
    try {
      await fixture.resolveProject(slug);
      const foreignKey = projectSelectionGateQueryKey({
        ownershipFilter: "public", projectSlug: "other-project", scopeSelectionToCurrentProject: true, surfaceId: "app"
      });
      fixture.queryClient.setQueryData(foreignKey, projectSelection("other-project"));

      await fixture.projectChanged();

      expect(fixture.requests.map(({ url }) => url)).toEqual([
        `/api/app/${slug}/vibe64/projects`,
        `/api/app/${slug}/vibe64/projects`
      ]);
      expect(fixture.queryClient.getQueryState(foreignKey).isInvalidated).toBe(false);
      expect(fixture.queryClient.getQueryState(projectSelectionQueryKey("app", "public", slug)).isInvalidated)
        .toBe(false);
      await fixture.resolveProject(slug);
      expect(fixture.renderedProject()).toBe(slug);
    } finally {
      fixture.close();
    }
  });

  it("reads once more after a held pre-mutation projects refresh, without cancelling it", async () => {
    const slug = "realtime-held-project";
    const fixture = mountProjectQueries(slug);
    try {
      await fixture.resolveProject(slug);
      const query = fixture.queryClient.getQueryCache().find({
        queryKey: projectSelectionGateQueryKey({
          ownershipFilter: "public", projectSlug: slug, scopeSelectionToCurrentProject: true, surfaceId: "app"
        })
      });
      const earlierRefresh = fixture.queryClient.refetchQueries({ queryKey: query.queryKey });
      await Vue.nextTick();
      const earlierRequest = fixture.requests.at(-1);
      expect(fixture.requests).toHaveLength(2);

      // Realtime never cancels a read in flight; it reads again once it settles.
      await fixture.projectChanged();
      expect(fixture.requests).toHaveLength(2);
      earlierRequest.resolve(projectSelection(slug));
      await earlierRefresh;
      await vi.waitFor(() => expect(fixture.requests).toHaveLength(3));
      const updated = projectSelection(slug);
      updated.currentProject.path = `/projects/${slug}/after-mutation`;
      fixture.requests.at(-1).resolve(updated);
      await vi.waitFor(() => expect(query.state.data.currentProject.path).toBe(updated.currentProject.path));
      expect(fixture.renderedProject()).toBe(slug);
    } finally {
      fixture.close();
    }
  });

  it("keeps one realtime refresh owner through project changes, refresh failure, retry and teardown", async () => {
    const fixture = mountProjectQueries("realtime-lifetime-a");
    try {
      await fixture.resolveProject("realtime-lifetime-a");
      fixture.route.params.slug = "realtime-lifetime-b";
      fixture.route.path = projectAppPath("realtime-lifetime-b");
      await Vue.nextTick();
      await fixture.resolveProject("realtime-lifetime-b");
      const query = fixture.queryClient.getQueryCache().find({
        queryKey: projectSelectionGateQueryKey({
          ownershipFilter: "public", projectSlug: "realtime-lifetime-b", scopeSelectionToCurrentProject: true, surfaceId: "app"
        })
      });
      const beforeRefresh = fixture.requests.length;
      await fixture.projectChanged();
      expect(fixture.requests.length - beforeRefresh).toBe(1);
      fixture.requests.at(-1).reject(new Error("Projects refresh failed."));
      await query.promise.catch(() => {});
      await Vue.nextTick();
      expect(query.state.error.message).toBe("Projects refresh failed.");

      await fixture.projectChanged();
      expect(fixture.requests.length - beforeRefresh).toBe(2);
      await fixture.resolveProject("realtime-lifetime-b");
      expect(query.state.error).toBeNull();
      expect(fixture.renderedProject()).toBe("realtime-lifetime-b");
      expect(fixture.requests.filter(({ url }) => url.includes("/realtime-lifetime-a/"))).toHaveLength(1);
    } finally {
      fixture.close();
    }
    const completedRequests = fixture.requests.length;
    expect(fixture.listenerCount()).toBe(0);
    await fixture.projectChanged();
    expect(fixture.requests).toHaveLength(completedRequests);
  });

  it("keeps the global catalog cache separate from both scoped project readers", async () => {
    const slug = "catalog-query-project";
    const catalog = projectSelection("globally-selected-project");
    const fixture = mountProjectQueries(slug, { catalog });
    try {
      const catalogKey = projectSelectionQueryKey("app", "public", slug);
      const catalogQuery = fixture.queryClient.getQueryCache().find({ queryKey: catalogKey, exact: true });
      expect(catalogQuery.getObserversCount()).toBe(0);
      expect(fixture.renderedProject()).toBeUndefined();
      expect(fixture.navigationVisible()).toBe(false);
      expect(fixture.requests.map(({ url }) => url)).toEqual([
        `/api/app/${slug}/vibe64/projects`
      ]);

      await fixture.resolveProject(slug);
      expect(fixture.queryClient.getQueryData(catalogKey)).toEqual(catalog);
      expect(fixture.renderedProject()).toBe(slug);
      expect(fixture.navigationVisible()).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("reads a project page's account status once, for its account settings and its session's welcome name", async () => {
    const fixture = mountProjectQueries("accounts-once");
    try {
      await fixture.resolveProject("accounts-once");
      await vi.waitFor(() => expect(fixture.renderedProject()).toBe("accounts-once"));
      await vi.waitFor(() => expect(projectQueryMocks.welcomeName?.value).toBe("Ada"));
      expect(fixture.accountRequests).toHaveLength(1);
      // The account settings show the page's status, so they read none of their own.
      expect(projectQueryMocks.settingsAccounts?.status.value.personalProfile.preferredName).toBe("Ada");

      // An account change is read once more, for both.
      await fixture.accountsChanged("Grace");
      await vi.waitFor(() => expect(projectQueryMocks.welcomeName.value).toBe("Grace"));
      expect(fixture.accountRequests).toHaveLength(2);
      expect(projectQueryMocks.settingsAccounts.status.value.personalProfile.preferredName).toBe("Grace");
    } finally {
      fixture.close();
    }
  });

  it("leaves the welcome name to a host that names the person itself", async () => {
    const hostName = Vue.ref("Host Ada");
    const fixture = mountProjectQueries("accounts-host", { welcomeName: hostName });
    try {
      await fixture.resolveProject("accounts-host");
      await vi.waitFor(() => expect(fixture.renderedProject()).toBe("accounts-host"));
      expect(projectQueryMocks.welcomeName).toBe(hostName);
    } finally {
      fixture.close();
    }
  });

  // Selecting or creating a project opens its page: projectSelectionGate.vitest.js runs both.
  it("shows the gate's skeleton while the selection first loads, and the project once it has loaded", async () => {
    const fixture = mountProjectQueries("skeleton-project");
    try {
      expect(fixture.skeletonVisible()).toBe(true);
      expect(fixture.renderedProject()).toBeUndefined();
      await fixture.resolveProject("skeleton-project");
      await vi.waitFor(() => expect(fixture.renderedProject()).toBe("skeleton-project"));
      expect(fixture.skeletonVisible()).toBe(false);
    } finally {
      fixture.close();
    }
  });

});
