import { createRenderer, defineComponent, reactive, shallowRef } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVibe64ColleagueNavigation } from "../../src/composables/useVibe64ColleagueNavigation.js";
import { provideShellContext } from "./helpers/shellContext.js";

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent: () => {} }));

// A page belongs to its project, not to a session: its address names the page alone, so a link to it opens it
// in whoever opens it own session, while every other project address names the session and chat on screen.
const nodeOps = {
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {},
  patchProp() {}, insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null
};
const unmounts = [];
afterEach(() => { for (const unmount of unmounts.splice(0)) unmount(); });

const settle = async () => {
  for (let round = 0; round < 10; round += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

const PAGE = "/app/project/demo/dashboard/pages/status-0a1b2c";

/** The project page's address writer at an address, then session s1's main chat on screen once its view is ready. */
async function mountAt(start) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/app/project/:slug/:rest(.*)*", component: { render: () => null } }]
  });
  await router.push(start);
  const view = reactive({
    projectSlug: "demo", sessionId: "s1", ready: false, conversationId: "", temporarySelected: false, selectionRevision: 0,
    async openConversation() {}
  });
  const Root = defineComponent({
    setup() {
      useVibe64ColleagueNavigation({ conversationQuery: true });
      return () => null;
    }
  });
  const app = createRenderer(nodeOps).createApp(Root);
  app.use(router);
  provideShellContext(app, { learning: reactive({}), colleagueView: shallowRef(view) });
  app.mount({});
  unmounts.push(() => app.unmount());
  await settle();
  view.ready = true;
  await settle();
  return { route: router.currentRoute, router, view };
}

describe("a page's address", () => {
  it("names the page alone, where another project address names the session and chat on screen", async () => {
    const { route, router } = await mountAt("/app/project/demo/dashboard/pages");
    expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages?session=s1&chat=main");

    await router.push(PAGE);
    await settle();
    expect(route.value.fullPath).toBe(PAGE);

    await router.push("/app/project/demo/dashboard/pages/results-111111");
    await settle();
    expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages/results-111111");

    await router.push("/app/project/demo/dashboard/pages");
    await settle();
    expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages?session=s1&chat=main");
  });

  it("stays the page alone when the session or chat on screen changes", async () => {
    const { route, view } = await mountAt(PAGE);
    expect(route.value.fullPath).toBe(PAGE);
    view.conversationId = "temp-1";
    view.selectionRevision += 1;
    await settle();
    view.sessionId = "s2";
    view.selectionRevision += 1;
    await settle();
    expect(route.value.fullPath).toBe(PAGE);
  });

  it("keeps a session it was opened with, as a page's refresh log opens its AI task there", async () => {
    const { route } = await mountAt(`${PAGE}?session=s1&aiTask=task-1`);
    expect(route.value.fullPath).toBe(`${PAGE}?session=s1&aiTask=task-1`);
  });
});

describe("Colleague's navigation", () => {
  // Show me's view replaces the shown one: the lesson's ?lesson=1 and another project's session stay behind.
  it("opens the requested view from a clean query", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/app/project/:slug/:rest(.*)*", component: { render: () => null } }]
    });
    await router.push("/app/project/a?lesson=1&session=s0");
    let navigate;
    const Root = defineComponent({
      setup() {
        ({ navigate } = useVibe64ColleagueNavigation({ conversationQuery: true }));
        return () => null;
      }
    });
    const app = createRenderer(nodeOps).createApp(Root);
    app.use(router);
    const layout = { projectSlug: "b", ready: true, projectVisible: true, chatVisible: false, lessonVisible: false, showProject() {}, showChat() {} };
    provideShellContext(app, { learning: reactive({}), colleagueLayout: shallowRef(layout) });
    app.mount({});
    unmounts.push(() => app.unmount());
    await settle();

    await navigate({ projectSlug: "b", pane: "files" });
    expect(router.currentRoute.value.fullPath).toBe("/app/project/b/dashboard/files");
  });
});
