import { EventEmitter } from "node:events";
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

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { useAssistantConversation } = await import("@jskit-ai/assistant-runtime/client");
const { conversationTurnMessages } = await import("@jskit-ai/assistant-core/shared/conversation");
const { createRenderer, h, ref, shallowRef, ssrContextKey } = await import("vue");
const { attachVibe64RealtimeQueryRecovery } = await import("../../packages/main/src/client/vibe64RealtimeQueries.js");
const { attachVibe64RealtimeLiveness } = await import("../../packages/main/src/client/vibe64RealtimeLiveness.js");
const { useVibe64MountedSessionData } = await import("../../src/composables/useVibe64MountedSessionData.js");
const { VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_PLAN_KEY } = await import("../../src/lib/vibe64AssistantHost.js");
const { default: WorkPlan } = await import("../../src/components/studio/vibe64-session/Vibe64WorkPlan.vue");
const { createConversationFixtureSocket, provideConversationFixture } = await import("./helpers/conversationRuntimeFixture.js");

let unmount = () => {};
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unmount();
  unmount = () => {};
  Object.assign(globalThis.document, { hidden: false, visibilityState: "visible" });
  vi.useRealTimers();
});

const SESSIONS = "/api/projects/fixture/sessions";
const DETAIL = `${SESSIONS}/one`;
const PLAN = `${DETAIL}/work-plan`;
const CONVERSATION = "fixture-main";
const PlanLine = { ...WorkPlan, render: () => null };
const renderer = createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setElementText() {}, setText() {}, insert() {}, remove() {}, patchProp() {}, parentNode() {}, nextSibling() {} });

const turn = (turnId, role, text) => ({ turnId, [role]: { messageId: `m${turnId}`, role, text, status: "complete" } });
const A = turn("1", "user", "Build the report");
const B = turn("2", "user", "Carry on with the report");
const C = turn("3", "assistant", "Final check: every requirement proven");
const PLAN_TEXT = "Status: active\n# Reporting\n- [ ] Prove privacy\n";

// The editor mid-turn: the chat working on A, the session's turn active, the plan being built with its item open.
function midTurnServer() {
  return {
    conversation: { status: "working", conversationLog: [A] },
    session: { revision: 3, agentSession: { turn: { active: true, id: "turn-1", state: "active" } } },
    summary: { available: true, status: "active", history: [], current: { status: "active", step: { step: "implementation",
      items: 1, built: 0, tested: 0, working: [], ready: [], blocked: [], waiting: [],
      planState: { on: true, phase: "building", at: "2026-12-07T09:12:03.000Z" } } } },
    plan: { available: true, status: "active", current: { status: "active" }, history: [], built: 0, checked: 0, total: 1, text: PLAN_TEXT }
  };
}

// What the editor did while no realtime event reached the page: the person's message B that carried the plan on and the
// final check C, the turn ended, the plan's item ticked and the plan archived.
function moveOn(server) {
  const archived = { id: "a1", archivedAt: "2026-12-07T10:00:00.000Z", built: 1, checked: 1, total: 1 };
  server.conversation = { status: "ready", conversationLog: [A, B, C] };
  server.session = { revision: 4, agentSession: { turn: { active: false, id: "turn-1", state: "idle" } } };
  server.summary = { available: false, current: null, history: [archived] };
  server.plan = { available: false, current: null, history: [archived], text: "" };
}

// The editor's answers, each a moment later as over a network, recorded with whether the page cancelled the read. The
// session's detail answers after the assistant check, so the check's follow-up read joins it, as on a real editor.
function recordingClient(server) {
  const reads = [];
  configureHttpWebClient({
    request(requestPath, { method = "GET", query, signal } = {}) {
      const name = query?.summary ? "plan summary" : requestPath.startsWith(`${PLAN}?`) ? "plan" : `${method} ${requestPath}`;
      const read = { name, cancelled: false };
      reads.push(read);
      const body = () => {
        if (name === "plan summary") return server.summary;
        if (name === "plan") return server.plan;
        if (name === `GET ${DETAIL}`) return { sessionId: "one", status: "active", metadata: {}, ...server.session };
        return { ok: true };
      };
      return new Promise((resolve, reject) => {
        const answer = setTimeout(() => resolve(body()), name === `GET ${DETAIL}` ? 100 : 20);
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

function conversationState(server, id) {
  return { id, segmentId: "fixture-thread", status: server.conversation.status,
    capabilities: { steering: true, attachments: true }, conversationLog: [...server.conversation.conversationLog] };
}

// The realtime socket: the conversation fixture's, which answers each subscription with the editor's conversation now,
// given Socket.IO's manager (`io`, which emits the server's pings) and its disconnect() and connect().
function realtimeSocket(server) {
  const socket = createConversationFixtureSocket((id) => conversationState(server, id));
  const subscriptions = [];
  const emit = socket.emit;
  return Object.assign(socket, {
    active: true,
    io: new EventEmitter(),
    subscriptions,
    emit(name, input, acknowledge) {
      if (name === "assistant.conversation.subscribe") subscriptions.push(input.conversationId);
      return emit(name, input, acknowledge);
    },
    disconnect() {
      socket.connected = false;
      socket.active = false;
      socket.publish("disconnect", "io client disconnect");
      return socket;
    },
    // The handshake takes a moment.
    connect() {
      socket.active = true;
      setTimeout(() => {
        socket.connected = true;
        socket.publish("connect");
      }, 10);
      return socket;
    }
  });
}

// The session's page: its chat on the real conversation binding, its session detail and the plan line with its dialog
// open, with the editor's query recovery and liveness watch attached first, as the main client provider attaches them.
async function mountPage(server) {
  const reads = recordingClient(server);
  const socket = realtimeSocket(server);
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
  const detachRecovery = attachVibe64RealtimeQueryRecovery({ queryClient, realtime: { socket }, reconnect: { subscribe: () => () => {} } });
  const detachLiveness = attachVibe64RealtimeLiveness({ realtime: { socket } });
  const line = ref();
  let chat;
  let mounted;
  const app = renderer.createApp({
    setup() {
      chat = useAssistantConversation({ conversationId: CONVERSATION, actorKey: "local", surfaceId: "app", hostSurfaceId: "app",
        workspaceSlug: "", socket, api: { readConversation: (id) => {
          // The chat takes its state from its subscription; a read of it would be counted as one more.
          reads.push({ name: "conversation", cancelled: false });
          return conversationState(server, id);
        } } });
      mounted = useVibe64MountedSessionData({ active: true, projectSlug: "fixture", sessionId: "one", sessionsApiPath: SESSIONS });
      return () => h(PlanLine, { active: true, session: { sessionId: "one" }, sessionsApiPath: SESSIONS, ref: line });
    }
  });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, ref({ actorKey: "local" }));
  app.provide(VIBE64_COLLEAGUE_PLAN_KEY, shallowRef(null));
  provideConversationFixture(app, socket);
  app.config.warnHandler = () => {};
  app.runWithContext(() => app.mount({}));
  unmount = () => {
    app.unmount();
    detachLiveness();
    detachRecovery();
    queryClient.clear();
    configureHttpWebClient();
  };
  await settle();
  line.value.$.setupState.open = true;
  await settle();
  const plan = () => line.value.$.setupState;
  return {
    reads,
    socket,
    chat: () => chat.adapter.value.conversation.turns.flatMap(conversationTurnMessages).map((message) => message.text),
    chatWorking: () => chat.adapter.value.conversation.working,
    turnActive: () => mounted.session.value?.agentSession?.turn?.active,
    planOpenItems: () => plan().sections.filter((row) => row.checked !== undefined).map((row) => row.checked),
    planLine: () => ({ active: plan().currentActive, label: plan().label,
      history: plan().history.map((item) => `${item.id}: ${item.requirements}`) }),
    // Forget what was read so far.
    startCounting() {
      reads.length = 0;
      socket.subscriptions.length = 0;
    }
  };
}

// Past every answer here (the slowest, 100 ms) in no time.
const settle = () => vi.advanceTimersByTimeAsync(300);

const countReads = (reads) => reads.reduce((counts, { name, cancelled }) => {
  const key = cancelled ? `${name} (cancelled)` : name;
  return { ...counts, [key]: (counts[key] || 0) + 1 };
}, {});

function expectMidTurn(page) {
  expect(page.chat()).toEqual(["Build the report"]);
  expect(page.chatWorking()).toBe(true);
  expect(page.turnActive()).toBe(true);
  expect(page.planOpenItems()).toEqual([false]);
  expect(page.planLine().active).toBe(true);
}

// Everything on screen shows the editor's state now, each read sent once and none cancelled, the chat subscribed once.
function expectCaughtUp(page) {
  expect(page.chat()).toEqual(["Build the report", "Carry on with the report", "Final check: every requirement proven"]);
  expect(page.chatWorking()).toBe(false);
  expect(page.turnActive()).toBe(false);
  expect(page.planLine()).toEqual({ active: false, label: "View plan and history",
    history: ["a1: 1 built · 1 proven of 1 requirement"] });
  expect(countReads(page.reads)).toEqual({ [`GET ${DETAIL}`]: 1, [`POST ${DETAIL}/agent-session`]: 1, "plan summary": 1, plan: 1 });
  expect(page.socket.subscriptions).toEqual([CONVERSATION]);
}

// A laptop asleep, or a tab the browser froze, mid-turn: the server dropped the connection, the browser still says it
// is open, and nothing fires `connect`, so the chat, the session and the plan line stayed as they were (one browser kept
// showing a working turn and a plan another browser had archived). The liveness watch notices the silence when the tab
// is shown again and cycles the connection, and everything on screen catches up.
it("a connection that died silently mid-turn catches the page up when the tab is shown again", async () => {
  const server = midTurnServer();
  const page = await mountPage(server);
  expectMidTurn(page);

  // A healthy connection, pinged by the server, is left alone.
  page.startCounting();
  for (let second = 10; second <= 30; second += 10) {
    await vi.advanceTimersByTimeAsync(10_000);
    page.socket.io.emit("ping");
  }
  expect(page.reads).toEqual([]);

  // The tab freezes; the server drops the connection and moves on.
  Object.assign(globalThis.document, { hidden: true, visibilityState: "hidden" });
  moveOn(server);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(page.socket.connected).toBe(true);
  expect(page.reads).toEqual([]);
  expectMidTurn(page);

  Object.assign(globalThis.document, { hidden: false, visibilityState: "visible" });
  globalThis.document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expectCaughtUp(page);
});

// A drop the browser reported: Socket.IO reconnects by itself and the same catch-up follows its `connect`.
it("a reported drop and reconnect mid-turn catches the page up", async () => {
  const server = midTurnServer();
  const page = await mountPage(server);
  expectMidTurn(page);

  page.startCounting();
  page.socket.connected = false;
  page.socket.publish("disconnect", "transport close");
  moveOn(server);
  page.socket.connected = true;
  page.socket.publish("connect");
  await settle();
  expectCaughtUp(page);
});
