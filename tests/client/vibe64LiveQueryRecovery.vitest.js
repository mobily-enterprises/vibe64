import path from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0, onLine: true } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
  // The component library's import asks the browser which CSS it supports.
  globalThis.CSS = { supports: () => false };
});

vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => ({ report() {} }) }));
vi.mock("@/composables/useVibe64ProjectScope.js", async (importOriginal) => {
  const { ref } = await import("vue");
  const slug = ref("fixture");
  return { ...await importOriginal(), useVibe64ProjectSlug: () => slug };
});

const { QueryClient, QueryObserver, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer, h, ref, shallowRef, ssrContextKey } = await import("vue");
const { attachVibe64RealtimeQueryRecovery } = await import("../../packages/main/src/client/vibe64RealtimeQueries.js");
const { invalidateVibe64LiveQueries, isVibe64LiveQuery, refetchOnBrowserReconnect } = await import("../../src/lib/vibe64LiveQueryRecovery.js");
const { VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_PLAN_KEY } = await import("../../src/lib/vibe64AssistantHost.js");
const { default: WorkPlan } = await import("../../src/components/studio/vibe64-session/Vibe64WorkPlan.vue");

let unmount = () => {};
// What a test must stop however it ends: observers and the clients that hold them.
const cleanups = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  unmount();
  unmount = () => {};
  vi.useRealTimers();
});

// The page's reads that a reconnect must read again, as their keys start. Only keys starting exactly "vibe64" were, so
// the plan line stayed on a plan another browser had archived.
const LIVE_READS = ["vibe64", "vibe64-work-plan-summary", "vibe64-work-plan", "vibe64-passes",
  "vibe64.issues", "vibe64.issue", "vibe64.issueLabels", "vibe64.issueMentions", "vibe64.pullRequests", "vibe64.pullRequest",
  "vibe64.branches", "vibe64.integrations"];

it("takes every Vibe64 read and leaves other queries to Vue Query", () => {
  for (const resource of LIVE_READS) {
    expect(isVibe64LiveQuery({ queryKey: [resource, "/api/path"] }), resource).toBe(true);
    expect(refetchOnBrowserReconnect({ queryKey: [resource, "/api/path"] }), resource).toBe(false);
  }
  for (const queryKey of [["users", "me"], ["vibe64x"], [["vibe64"]], [], undefined]) {
    expect(isVibe64LiveQuery({ queryKey }), JSON.stringify(queryKey)).toBe(false);
  }
});

// Plan allowance reads itself once a minute while shown, and a server read may start a one-shot Claude
// (Vibe64AgentPlanUsage.vue): a reconnect neither reads it nor marks it stale, so returning to the page, a reconnect
// and every tab's recovery after an editor restart add no read before its poll is due.
const OWN_POLL_READS = ["vibe64-agent-plan-usage"];

it("leaves plan allowance to its own poll on reconnect", async () => {
  const queryClient = new QueryClient();
  const queryKey = ["vibe64-agent-plan-usage", "claude", "fixture"];
  const sent = [];
  const stop = new QueryObserver(queryClient, {
    queryKey, staleTime: 60_000, retry: false,
    queryFn: () => { sent.push("usage"); return { windows: [] }; }
  }).subscribe(() => {});
  cleanups.push(stop, () => queryClient.clear());
  await vi.advanceTimersByTimeAsync(0);
  sent.length = 0;

  await invalidateVibe64LiveQueries(queryClient);

  expect(sent).toEqual([]);
  expect(queryClient.getQueryState(queryKey).isInvalidated).toBe(false);
  for (const resource of OWN_POLL_READS) expect(refetchOnBrowserReconnect({ queryKey: [resource] }), resource).toBe(true);
});

// The command resources ("vibe64.sessions.create", "vibe64.issueEditor"…) share the prefix: they are disabled queries,
// so a reconnect marks them stale and sends nothing for them.
it("reads the Vibe64 reads on screen again and sends no command resource", async () => {
  const queryClient = new QueryClient();
  const sent = [];
  const observe = (resource, enabled) => new QueryObserver(queryClient, {
    queryKey: [resource, "/api/path"], enabled, retry: false,
    queryFn: () => { sent.push(resource); return { ok: true }; }
  }).subscribe(() => {});
  const stops = [observe("vibe64.issues", true), observe("vibe64.sessions.create", false), observe("users", true)];
  cleanups.push(...stops, () => queryClient.clear());
  await vi.advanceTimersByTimeAsync(0);
  sent.length = 0;
  await invalidateVibe64LiveQueries(queryClient);
  expect(sent).toEqual(["vibe64.issues"]);
});

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(file);
    return /\.(?:js|vue)$/u.test(entry.name) ? [file] : [];
  });
}

// A new read whose key starts "vibe64" but that the reconnect would leave out (a "vibe64_" or "vibe64Pages" key) fails
// here by file: name it "vibe64", "vibe64.<read>" or "vibe64-<read>" (src/lib/vibe64LiveQueryRecovery.js).
it("every Vibe64 query key in the source is one a reconnect reads again", () => {
  const roots = [path.resolve("src"), ...readdirSync(path.resolve("packages"))
    .map((name) => path.resolve("packages", name, "src")).filter((root) => existsSync(root))];
  const keyPattern = /\b(?:queryKey|\w+Key)\s*[:=]\s*(?:computed\(\s*\(\)\s*=>\s*)?\[\s*["'`](vibe64[^"'`]*)["'`]/gu;
  const found = new Set();
  const leftOut = [];
  for (const file of roots.flatMap(sourceFiles)) {
    for (const [, resource] of readFileSync(file, "utf8").matchAll(keyPattern)) {
      found.add(resource);
      if (!isVibe64LiveQuery({ queryKey: [resource] }) && !OWN_POLL_READS.includes(resource)) leftOut.push(`${path.relative(process.cwd(), file)}: "${resource}"`);
    }
  }
  expect([...LIVE_READS, ...OWN_POLL_READS].filter((resource) => !found.has(resource))).toEqual([]);
  expect(leftOut, "query keys a reconnect does not read again (see isVibe64LiveQuery)").toEqual([]);
});

const SESSIONS = "/api/projects/fixture/sessions";
const PLAN = `${SESSIONS}/one/work-plan`;
const PlanLine = { ...WorkPlan, render: () => null };

// The editor's plan answers, each a moment later as over a network, recorded with whether the page cancelled the read.
function recordingClient(server) {
  const reads = [];
  configureHttpWebClient({
    request(requestPath, { query, signal } = {}) {
      const name = query?.summary ? "summary" : requestPath.startsWith(`${PLAN}?`) ? "plan" : requestPath;
      const read = { name, cancelled: false };
      reads.push(read);
      return new Promise((resolve, reject) => {
        const answer = setTimeout(() => resolve(name === "summary" ? server.summary : server.plan), 20);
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

// The plan line with its dialog open, over a realtime connection the test drops and restores, with the editor's query
// recovery attached as the main client provider attaches it.
function mountPlanLine(server) {
  const reads = recordingClient(server);
  const listeners = new Map();
  const socket = {
    active: true,
    connected: true,
    emit() {},
    on(event, listener) { listeners.set(event, [...listeners.get(event) || [], listener]); },
    off(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((entry) => entry !== listener)); }
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
  const detachRecovery = attachVibe64RealtimeQueryRecovery({ queryClient, realtime: { socket }, reconnect: { subscribe: () => () => {} } });
  const line = ref();
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({
    render: () => h(PlanLine, { active: true, session: { sessionId: "one" }, sessionsApiPath: SESSIONS, ref: line })
  });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, ref({ actorKey: "local" }));
  app.provide(VIBE64_COLLEAGUE_PLAN_KEY, shallowRef(null));
  app.config.warnHandler = () => {};
  app.mount({});
  unmount = () => {
    app.unmount();
    detachRecovery();
    queryClient.clear();
    configureHttpWebClient();
  };
  return {
    reads,
    state: () => line.value.$.setupState,
    exposed: () => line.value,
    // The connection drops, the editor moves on with no realtime event reaching the page, and the connection returns.
    async reconnect(whileAway) {
      socket.connected = false;
      for (const listener of listeners.get("disconnect") || []) listener();
      whileAway();
      reads.length = 0;
      socket.connected = true;
      for (const listener of listeners.get("connect") || []) listener();
      await vi.advanceTimersByTimeAsync(300);
    }
  };
}

const countReads = (reads) => reads.reduce((counts, { name, cancelled }) => {
  const key = cancelled ? `${name} (cancelled)` : name;
  return { ...counts, [key]: (counts[key] || 0) + 1 };
}, {});
const checkedItems = (state) => state.sections.filter((row) => row.checked !== undefined).map((row) => row.checked);

// One browser missed "plan archived": a reconnect read the session and chat again but not the plan line.
it("after a reconnect the plan line shows the plan as the editor has it now, reading each plan read once", async () => {
  const building = { step: "implementation", items: 1, built: 0, tested: 0, working: [], ready: [], blocked: [], waiting: [],
    planState: { on: true, phase: "building", at: "2026-12-07T09:12:03.000Z" } };
  const text = "Status: active\n# Reporting\n- [ ] Prove privacy\n";
  const archived = { id: "a1", archivedAt: "2026-12-07T10:00:00.000Z", built: 1, checked: 1, total: 1 };
  const server = {
    summary: { available: true, status: "active", current: { status: "active", step: building }, history: [] },
    plan: { available: true, status: "active", current: { status: "active" }, history: [], built: 0, checked: 0, total: 1, text }
  };
  const page = mountPlanLine(server);
  await vi.advanceTimersByTimeAsync(300);
  page.state().open = true;
  await vi.advanceTimersByTimeAsync(300);
  expect(checkedItems(page.state())).toEqual([false]);

  await page.reconnect(() => {
    server.plan = { ...server.plan, built: 1, checked: 1, text: text.replace("[ ]", "[x]") };
  });
  expect(checkedItems(page.state())).toEqual([true]);
  expect(countReads(page.reads)).toEqual({ summary: 1, plan: 1 });

  await page.reconnect(() => {
    server.summary = { available: false, current: null, history: [archived] };
    server.plan = { available: false, current: null, history: [archived], text: "" };
  });
  expect(page.state().currentActive).toBe(false);
  expect(page.state().label).toBe("View plan and history");
  expect(page.exposed().step).toBe(null);
  expect(page.state().history.map((item) => item.id)).toEqual(["a1"]);
  expect(countReads(page.reads)).toEqual({ summary: 1, plan: 1 });
});
