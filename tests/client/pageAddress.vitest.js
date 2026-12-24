import { createRenderer, defineComponent, nextTick, reactive, shallowRef } from "vue";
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

const PAGE = "/app/project/demo/dashboard/pages/status-0a1b2c";

/** The project page's address writer at an address, then session s1's main chat on screen once its view is ready. */
async function mountAt(start) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/app/project/:slug/:rest(.*)*", component: { render: () => null } }]
  });
  await router.push(start);
  // Every write the address writer makes goes through router.replace, called as the writer's watcher runs: a test that
  // expects no write reads this list after the watchers have run (nextTick), not after a count of timer turns.
  const replaces = [];
  const replace = router.replace.bind(router);
  router.replace = (...args) => { replaces.push(args[0]); return replace(...args); };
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
  await nextTick();
  view.ready = true;
  await nextTick();
  return { replaces, route: router.currentRoute, router, view };
}

describe("a page's address", () => {
  it("names the page alone, where another project address names the session and chat on screen", async () => {
    const { replaces, route, router } = await mountAt("/app/project/demo/dashboard/pages");
    await vi.waitFor(() => expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages?session=s1&chat=main"));

    // On a page's address the writer makes no write: the address stays what was pushed.
    replaces.length = 0;
    await router.push(PAGE);
    await nextTick();
    expect(route.value.fullPath).toBe(PAGE);
    expect(replaces).toEqual([]);

    await router.push("/app/project/demo/dashboard/pages/results-111111");
    await nextTick();
    expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages/results-111111");
    expect(replaces).toEqual([]);

    await router.push("/app/project/demo/dashboard/pages");
    await vi.waitFor(() => expect(route.value.fullPath).toBe("/app/project/demo/dashboard/pages?session=s1&chat=main"));
  });

  it("stays the page alone when the session or chat on screen changes", async () => {
    const { replaces, route, view } = await mountAt(PAGE);
    expect(route.value.fullPath).toBe(PAGE);
    view.conversationId = "temp-1";
    view.selectionRevision += 1;
    await nextTick();
    view.sessionId = "s2";
    view.selectionRevision += 1;
    await nextTick();
    expect(route.value.fullPath).toBe(PAGE);
    expect(replaces).toEqual([]);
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
    await nextTick();

    await navigate({ projectSlug: "b", pane: "files" });
    expect(router.currentRoute.value.fullPath).toBe("/app/project/b/dashboard/files");
  });
});
