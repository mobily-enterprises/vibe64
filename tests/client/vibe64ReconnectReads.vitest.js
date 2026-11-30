import { afterEach, beforeEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0, onLine: true } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
});

// The project page's address and feedback, which the session list's page needs and this test does not look at.
vi.mock("vue-router", async (importOriginal) => {
  const { reactive } = await import("vue");
  const route = reactive({ path: "/app/alpha", hash: "", params: { slug: "alpha" }, query: { session: "s1" } });
  return {
    ...await importOriginal(),
    useRoute: () => route,
    useRouter: () => ({
      beforeResolve: () => () => {},
      push: async () => null,
      replace: async () => null,
      resolve: (target) => ({ fullPath: String(target?.path || "/") })
    })
  };
});
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({
  usePaths: () => ({ api: (suffix = "") => `/api${suffix}` })
}));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({
  useUiFeedback: () => ({ error() {}, success() {} })
}));
vi.mock("@/composables/useVibe64ProjectScope.js", async (importOriginal) => {
  const { ref } = await import("vue");
  const slug = ref("alpha");
  return { ...await importOriginal(), useVibe64ProjectSlug: () => slug };
});

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer } = await import("vue");
const { attachVibe64RealtimeQueryRecovery } = await import("../../packages/main/src/client/vibe64RealtimeQueries.js");
const { usePlannedRestartWatch } = await import("../../src/composables/usePlannedRestart.js");
const { useVibe64CrashSummary } = await import("../../src/composables/useVibe64Crashes.js");
const { useVibe64MountedSessionData } = await import("../../src/composables/useVibe64MountedSessionData.js");
const { useVibe64SessionData } = await import("../../src/composables/useVibe64SessionData.js");

let unmount = () => {};
// The page's timers and the editor's answers run on a fake clock, which `settle` moves.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

const SESSIONS = "/api/vibe64/sessions";
const idle = { turn: { active: false, id: "turn-1", state: "idle" } };

// The editor's answers, each a moment later as over a network, recorded with whether the page cancelled the read,
// which the server still answers in full. `sessions` holds each session's detail as the editor reads it now.
function recordingClient(sessions) {
  const reads = [];
  configureHttpWebClient({
    request(path, { body: sent, method = "GET", signal } = {}) {
      const read = { method, path, sent, cancelled: false, answered: false,
        detailUnanswered: reads.some((entry) => entry.method === "GET" && /\/sessions\/s1$/u.test(entry.path) && !entry.answered) };
      reads.push(read);
      const id = /\/sessions\/(s\d)(\/agent-session)?$/u.exec(path);
      const body = () => {
        if (id?.[2]) return { ok: true };
        if (id) return { sessionId: id[1], status: "active", metadata: {}, ...sessions[id[1]] };
        if (path === SESSIONS) return { sessions: Object.keys(sessions).map((sessionId) => ({ sessionId, status: "active", metadata: {} })) };
        if (path.includes("planned-restart")) return { ok: true, active: null };
        if (path.includes("crashes")) return { ok: true, unacknowledged: 0, latest: null };
        return { ok: true };
      };
      return new Promise((resolve, reject) => {
        const answer = setTimeout(() => {
          read.answered = true;
          resolve(body());
        }, method === "GET" && id && !id[2] ? sessions[id[1]].answerMs ?? 20 : 20);
        signal?.addEventListener("abort", () => {
          read.cancelled = true;
          clearTimeout(answer);
          reject(signal.reason);
        }, { once: true });
      });
    }
  });
  return reads;
}

// A project page with the shell's planned restart and crash banners, the project's session list and a host for each
// visited session, s1 selected, over a realtime connection the test drops and restores. The editor's query recovery is
// attached first, as the main client provider attaches it when the app starts.
function mountPage(sessions) {
  const reads = recordingClient(sessions);
  const listeners = new Map();
  const socket = {
    active: true,
    connected: true,
    emit() {},
    on(event, listener) { listeners.set(event, [...listeners.get(event) || [], listener]); },
    off(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((entry) => entry !== listener)); }
  };
  const emit = (event) => { for (const listener of listeners.get(event) || []) listener(); };
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
  const detachRecovery = attachVibe64RealtimeQueryRecovery({
    queryClient,
    realtime: { socket },
    reconnect: { subscribe: () => () => {} }
  });
  const node = () => ({ children: [] });
  const app = createRenderer({
    createElement: node, createText: node, createComment: node,
    setText() {}, setElementText() {}, insert() {}, remove() {}, patchProp() {},
    parentNode: () => null, nextSibling: () => null
  }).createApp({
    setup() {
      usePlannedRestartWatch();
      useVibe64CrashSummary();
      useVibe64SessionData();
      for (const sessionId of Object.keys(sessions)) {
        useVibe64MountedSessionData({ active: sessionId === "s1", projectSlug: "alpha", sessionId, sessionsApiPath: SESSIONS });
      }
      return () => null;
    }
  });
  app.use(VueQueryPlugin, { queryClient });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.config.warnHandler = () => {};
  app.mount(node());
  unmount = () => {
    app.unmount();
    detachRecovery();
    queryClient.clear();
    configureHttpWebClient();
  };
  return {
    reads,
    checkedBeforeDetail: () => reads.find(({ path }) => path === `${SESSIONS}/s1/agent-session`)?.detailUnanswered === true,
    async reconnect(whileAway = () => {}) {
      socket.connected = false;
      emit("disconnect");
      whileAway();
      reads.length = 0;
      socket.connected = true;
      emit("connect");
      await settle();
    }
  };
}

// 300 ms of the fake clock, past the editor's slowest answer here (250 ms), in no time: every read the page sends in
// that time, also one sent a tick or an answer later, is in the count. The planned restart's 20-second poll always
// keeps a timer, so the clock moves a set time rather than until no timer is left.
const settle = () => vi.advanceTimersByTimeAsync(300);

function countReads(reads) {
  const counts = {};
  for (const { method, path, cancelled } of reads) {
    const name = `${method} ${path}${cancelled ? " (cancelled)" : ""}`;
    counts[name] = (counts[name] || 0) + 1;
  }
  return counts;
}

function visitedSessions(count) {
  return Object.fromEntries(Array.from({ length: count }, (_value, index) => [`s${index + 1}`, { revision: 3, agentSession: idle }]));
}

// A restored connection reads again what the page shows, since it may have missed changes: the editor's query
// recovery reads every Vibe64 query on screen. The banners and the session hosts read their own again on the same
// connect and the session list read itself once more after, so that every read but the selected session's assistant
// check was sent twice, one of them cancelled after the editor had started answering it: 9 requests for one visited
// session and 13 for three, where 5 and 7 are needed.
it.each([1, 3])("a reconnect reads each of the page's reads once and cancels none (%s visited sessions)", async (visited) => {
  const page = mountPage(visitedSessions(visited));
  await settle();
  await page.reconnect();
  const sessionReads = Object.fromEntries(Array.from({ length: visited }, (_value, index) => [`GET ${SESSIONS}/s${index + 1}`, 1]));
  expect(countReads(page.reads)).toEqual({
    "GET /api/studio/health/planned-restart": 1,
    "GET /api/studio/health/crashes/summary": 1,
    [`GET ${SESSIONS}`]: 1,
    ...sessionReads,
    [`POST ${SESSIONS}/s1/agent-session`]: 1
  });
});

// The selected session's assistant check never waits for a slow display read.
it("the selected session checks its assistant before its slow detail read answers", async () => {
  const sessions = visitedSessions(1);
  const page = mountPage(sessions);
  await settle();
  sessions.s1.answerMs = 250;
  await page.reconnect();
  expect(page.checkedBeforeDetail()).toBe(true);
  expect(page.reads.filter(({ answered }) => !answered)).toEqual(page.reads.filter(({ cancelled }) => cancelled));
});

// A hidden session prepares its assistant after a reconnect only if it has active work, which it judges from the read
// made after the connection returned: work that started while the page was away is resumed.
it("a hidden session judges active work from the read made after the connection returned", async () => {
  const sessions = visitedSessions(2);
  const page = mountPage(sessions);
  await settle();
  await page.reconnect(() => {
    sessions.s2 = { revision: 4, agentSession: { turn: { active: true, id: "turn-2", state: "active" } } };
  });
  expect(countReads(page.reads)[`POST ${SESSIONS}/s2/agent-session`]).toBe(1);
});

// After a restart, the sessions left at work resume in turn, and the one the person has on screen goes first: the page
// says which session that is when it prepares them after a reconnect.
it("after a reconnect, the selected session's assistant check says it is on screen and a hidden session's does not", async () => {
  const sessions = visitedSessions(2);
  const page = mountPage(sessions);
  await settle();
  await page.reconnect(() => {
    sessions.s1 = { revision: 4, agentSession: { turn: { active: true, id: "turn-1", state: "active" } } };
    sessions.s2 = { revision: 4, agentSession: { turn: { active: true, id: "turn-2", state: "active" } } };
  });
  const checks = Object.fromEntries(page.reads.filter(({ method }) => method === "POST").map(({ path, sent }) => [path, sent]));
  expect(checks).toEqual({ [`${SESSIONS}/s1/agent-session`]: { onScreen: true }, [`${SESSIONS}/s2/agent-session`]: {} });
});
