import { afterEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0 } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
});

const projectSlug = vi.hoisted(() => ({ ref: null }));

vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({
  usePaths: () => ({ api: (suffix) => `/api${suffix}` })
}));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({
  useVibe64ProjectSlug: () => projectSlug.ref
}));

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer, ref } = await import("vue");
const { useArchivedVibe64Sessions } = await import("../../src/composables/useArchivedVibe64Sessions.js");

let unmount = () => {};
afterEach(() => unmount());

function archivedSession(sessionId) {
  return { sessionId, status: "archived", archivedAt: "2026-12-01T00:00:00.000Z" };
}

// The History list in a page whose server holds each project's archive, newest first, and pages it as the archived
// sessions route does (sessionLimit rows from sessionOffset, with the whole count and the next offset). `reads`
// records each read's project and query; while `hold` is set, a read waits until the test answers it.
function mountArchivedSessions(archives) {
  projectSlug.ref = ref("project-a");
  const reads = [];
  const view = { hold: false, reads };
  configureHttpWebClient({
    request(path, { query = {} } = {}) {
      const project = projectSlug.ref.value;
      const sessions = archives[project] || [];
      const limit = Number(query.sessionLimit || 0);
      const offset = Number(query.sessionOffset || 0);
      const page = limit
        ? {
            ok: true,
            unavailableSessions: [],
            sessions: sessions.slice(offset, offset + limit),
            sessionCount: sessions.length,
            nextSessionOffset: offset + limit < sessions.length ? offset + limit : null
          }
        : { ok: true, unavailableSessions: [], sessions };
      const read = { path, project, query };
      reads.push(read);
      if (!view.hold) return Promise.resolve(page);
      return new Promise((resolve) => { read.answer = () => resolve(page); });
    }
  });
  const node = () => ({ children: [] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } } });
  const app = createRenderer({
    createElement: node, createText: node, createComment: node,
    setText() {}, setElementText() {}, insert() {}, remove() {}, patchProp() {},
    parentNode: () => null, nextSibling: () => null
  }).createApp({
    setup() {
      view.list = useArchivedVibe64Sessions(() => {});
      return () => null;
    }
  });
  app.use(VueQueryPlugin, { queryClient });
  app.config.warnHandler = () => {};
  app.mount(node());
  unmount = () => {
    app.unmount();
    queryClient.clear();
    configureHttpWebClient();
  };
  return view;
}

const ids = (list) => list.sessions.value.map(({ sessionId }) => sessionId);
const numbered = (count, prefix = "s") => Array.from({ length: count }, (_, index) => (
  archivedSession(`${prefix}-${String(index).padStart(4, "0")}`)
));

it("Show more reaches the oldest of more than a thousand archived sessions, thirty rows a read", async () => {
  const archive = numbered(1200);
  const view = mountArchivedSessions({ "project-a": archive });
  await vi.waitFor(() => expect(view.list.sessions.value).toHaveLength(30));

  for (let shown = 30; shown < archive.length; shown += 30) {
    expect(view.list.hasMore.value).toBe(true);
    expect(view.list.sessionCount.value).toBe(1200);
    view.list.showMore();
    await vi.waitFor(() => expect(view.list.sessions.value).toHaveLength(shown + 30), { interval: 1 });
  }

  expect(ids(view.list)).toEqual(archive.map(({ sessionId }) => sessionId));
  expect(view.list.hasMore.value).toBe(false);
  // Every read asks for one page: the rows a Show more reads do not grow with what is already shown.
  expect(view.reads).toHaveLength(40);
  expect(view.reads.every(({ query }) => Number(query.sessionLimit) === 30)).toBe(true);
});

it("a session archived between reads is listed once, and none is skipped", async () => {
  const archive = numbered(45);
  const view = mountArchivedSessions({ "project-a": archive });
  await vi.waitFor(() => expect(view.list.sessions.value).toHaveLength(30));

  // A chat archived meanwhile is the newest: every older one moves one place down.
  archive.unshift(archivedSession("newest"));
  view.list.showMore();
  await vi.waitFor(() => expect(view.list.hasMore.value).toBe(false));

  // The newest may wait for Refresh; every older one is listed, in order, once.
  const listed = ids(view.list);
  expect(new Set(listed).size).toBe(listed.length);
  expect(listed.filter((sessionId) => sessionId !== "newest")).toEqual(numbered(45).map(({ sessionId }) => sessionId));
  expect(view.list.sessionCount.value).toBe(46);
});

it("keeps the shown sessions on screen while Show more reads the next ones", async () => {
  const view = mountArchivedSessions({ "project-a": numbered(45) });
  await vi.waitFor(() => expect(view.list.sessions.value).toHaveLength(30));

  view.hold = true;
  view.list.showMore();
  await vi.waitFor(() => expect(view.reads).toHaveLength(2));
  expect(view.list.loading.value).toBe(true);
  expect(view.list.sessions.value).toHaveLength(30);

  view.reads[1].answer();
  await vi.waitFor(() => expect(view.list.sessions.value).toHaveLength(45));
  expect(view.list.loading.value).toBe(false);
});

it("never shows another project's archived sessions while this project's load", async () => {
  const view = mountArchivedSessions({ "project-a": [archivedSession("a-session")], "project-b": [archivedSession("b-session")] });
  await vi.waitFor(() => expect(ids(view.list)).toEqual(["a-session"]));

  view.hold = true;
  projectSlug.ref.value = "project-b";
  await vi.waitFor(() => expect(view.reads.at(-1).project).toBe("project-b"));
  expect(view.list.sessions.value).toEqual([]);

  view.reads.at(-1).answer();
  await vi.waitFor(() => expect(ids(view.list)).toEqual(["b-session"]));
});
