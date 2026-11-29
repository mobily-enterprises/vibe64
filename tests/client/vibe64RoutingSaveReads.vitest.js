import { afterEach, beforeEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0, onLine: true } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
});

vi.mock("@/composables/useVibe64ProjectScope.js", async (importOriginal) => {
  const { ref } = await import("vue");
  const slug = ref("alpha");
  return { ...await importOriginal(), useVibe64ProjectSlug: () => slug };
});

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer } = await import("vue");
const { createSessionChangedPublisher } = await import("../../packages/vibe64-core/src/server/sessionRealtimeEvents.js");
const { VIBE64_SESSION_CHANGED_EVENT } = await import("../../src/lib/vibe64SessionRequestConfig.js");
const { useVibe64MountedSessionData } = await import("../../src/composables/useVibe64MountedSessionData.js");

let unmount = () => {};
// The page's timers run on a fake clock, which `settle` moves.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

const SESSIONS = "/api/vibe64/sessions";
const routed = (delivery, status = "working") => ({ messageId: "m1", status, delivery, stage: "implementation" });

// A session's main chat over a realtime connection the test drives. `answers` holds the session the editor answers with,
// and each answer may be held back to arrive after later changes, as a slow read does.
function mountSession(answer) {
  const reads = [];
  configureHttpWebClient({
    request(path, { method = "GET" } = {}) {
      if (method !== "GET" || path !== `${SESSIONS}/s1`) return Promise.resolve({ ok: true });
      const sent = answer();
      reads.push(sent);
      return sent.held ? sent.held.then(() => sent.session) : Promise.resolve(sent.session);
    }
  });
  const listeners = new Map();
  const socket = {
    active: true,
    connected: true,
    emit() {},
    on(event, listener) { listeners.set(event, [...listeners.get(event) || [], listener]); },
    off(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((entry) => entry !== listener)); }
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
  let mounted;
  const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({
      setup() {
        mounted = useVibe64MountedSessionData({ active: false, projectSlug: "alpha", sessionId: "s1", sessionsApiPath: SESSIONS });
        return () => null;
      }
    });
  app.use(VueQueryPlugin, { queryClient });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.config.warnHandler = () => {};
  app.mount({});
  unmount = () => {
    app.unmount();
    queryClient.clear();
    configureHttpWebClient();
  };
  // A change as the editor publishes it (sessionRealtimeEvents.js), delivered to the page's listeners.
  const publish = createSessionChangedPublisher({ events: { async publish(event) {
    if (event.realtime.event !== VIBE64_SESSION_CHANGED_EVENT) return;
    for (const listener of listeners.get(VIBE64_SESSION_CHANGED_EVENT) || []) listener(event.realtime.payload);
  } } });
  return {
    reads,
    shown: () => JSON.parse(mounted.session.value?.metadata?.assistant_routing_request || "null"),
    // A routing save as assistantRoutingRecords.js publishes it: the request, and the revision that holds it.
    save: (revision, request) => publish("s1", { reason: "assistant-routing-changed", projectSlug: "alpha", session: { sessionId: "s1", revision },
      payload: { assistantRoutingRequest: request, clientRefresh: { includeAccess: false, includeList: false } } }),
    change: (reason) => publish("s1", { reason, projectSlug: "alpha", session: { sessionId: "s1", revision: 0 } })
  };
}

const session = (revision, request) => ({ sessionId: "s1", projectSlug: "alpha", status: "active", revision,
  metadata: { assistant_routing_request: JSON.stringify(request) }, agentSession: { turn: { active: false, id: "turn-0" } } });
// Every timer the page has set runs, on the fake clock and in no time: a read the change causes, at once or later, is in
// the count.
const settle = () => vi.runAllTimersAsync();

// A main-chat message makes about five routing saves (ten in Auto), each of which read the session's detail and
// renewal state again on every page viewing it. The chat now shows each saved request from its change.
it("the main chat shows each routing save's request from its change, reading nothing", async () => {
  const page = mountSession(() => ({ session: session(3, routed("routing")) }));
  await settle();
  expect(page.reads).toHaveLength(1);
  const deliveries = ["routing", "sending", "sending", "accepted"];
  for (const [index, delivery] of deliveries.entries()) {
    await page.save(4 + index, routed(delivery));
    await settle();
    expect(page.shown()).toEqual(routed(delivery));
  }
  await page.save(8, routed("accepted", "complete"));
  await settle();
  expect(page.shown()).toEqual(routed("accepted", "complete"));
  expect(page.reads).toHaveLength(1);
});

// The session the editor answers with is the request's source again once it holds the last save shown; an answer read
// before that save, arriving after it, does not take it back.
it("a read that answers with an older revision keeps the saved request, and a newer one takes over", async () => {
  let release;
  let answer = { session: session(5, routed("routing")), held: new Promise((resolve) => { release = resolve; }) };
  const page = mountSession(() => answer);
  await page.save(6, routed("sending"));
  release();
  await settle();
  expect(page.shown()).toEqual(routed("sending"));
  answer = { session: session(9, routed("accepted", "complete")) };
  await page.change("session-agent-message-accepted");
  await settle();
  expect(page.reads).toHaveLength(2);
  expect(page.shown()).toEqual(routed("accepted", "complete"));
});
