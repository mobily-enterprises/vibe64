import { createRenderer, defineComponent, toValue } from "vue";
import { createMemoryHistory, createRouter, useRoute, useRouter } from "vue-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAiTaskHost } from "@local/vibe64-ai-tasks/client";
import { useAiTasks } from "../../packages/vibe64-ai-tasks/src/client/useAiTasks.js";

// Every realtime subscription the page makes, so a test delivers the notices its server would send.
const realtime = vi.hoisted(() => ({ subscriptions: [] }));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent: (subscription) => { realtime.subscriptions.push(subscription); }
}));

const TASK = {
  id: "task-1", kind: "project-setup", title: "Fix project setup", noun: "fix", tray: "Setting up the project…",
  steps: ["The AI sets up the project", "Vibe64 inspects the project"],
  check: { by: "vibe64", label: "Vibe64 is inspecting the project…", retryLimit: 3, output: "", unstoppable: "" },
  revision: 1, phase: "working", active: true, reason: "", message: "", waiting: false, checkRunning: false,
  problem: { key: "project-setup", summary: "The project's setup needs a repair.", details: "" },
  conflictReview: "", conflictPaths: [], startedBy: null, endedBy: null, attempt: 1, report: "", log: [], diagnostic: ""
};
const ENDED = { ...TASK, revision: 4, phase: "done", active: false, message: "Vibe64 inspected the project: it is ready." };

const nodeOps = {
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {},
  patchProp() {}, insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null
};
const unmounts = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  realtime.subscriptions.splice(0);
});

// The code under test has no timers: all its work is promise chains, and every promise job of a chain, however
// long, runs before the next timer turn. One turn is therefore "every pending answer has been handled", with no count.
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** A server that answers each request only when the test says, so answers can arrive in any order. */
function heldServer() {
  const calls = [];
  return {
    calls,
    request(path, options = {}) {
      const call = { path, method: options.method || "GET", body: options.body, ...Promise.withResolvers() };
      calls.push(call);
      return call.promise;
    },
    async answer(index, value) {
      calls[index].resolve(value);
      await settle();
    }
  };
}

function notify(event, payload = {}) {
  for (const subscription of realtime.subscriptions) {
    if (subscription.event !== event || !toValue(subscription.enabled)) continue;
    if (subscription.matches && !subscription.matches({ payload })) continue;
    subscription.onEvent({ payload });
  }
}
const taskChanged = fields => notify("vibe64.session.changed", { projectSlug: "demo", sessionId: "s1", reason: "ai-task-changed", ...fields });

async function mount(setup, start = "/app/project/demo?session=s1") {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/app/project/:slug/:rest(.*)*", component: { render: () => null } }]
  });
  await router.push(start);
  let made;
  const Root = defineComponent({
    setup() {
      made = setup({ route: useRoute(), router: useRouter() });
      return () => null;
    }
  });
  const app = createRenderer(nodeOps).createApp(Root);
  app.use(router);
  app.mount({});
  unmounts.push(() => app.unmount());
  await settle();
  return { made, route: router.currentRoute };
}

async function mountTasks(server) {
  const closed = [];
  const { made } = await mount(() => useAiTasks({
    sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions", projectSlug: "demo", enabled: true,
    request: server.request, onClosed: task => closed.push(task)
  }));
  return { tasks: made, closed };
}

async function mountHost(server, start) {
  const { made, route } = await mount(({ route: current, router }) => useAiTaskHost({
    sessionId: "s1", sessionsApiPath: "/api/vibe64/sessions", projectSlug: "demo", enabled: true, active: true,
    request: server.request, route: current, router, openAiSetup() {}, reviewResolved() {}, fallbackFocus: () => null
  }), start);
  return { host: made, route };
}

describe("a session's AI task in the browser", () => {
  it("keeps the newest answer: a lower revision never replaces a higher one", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [{ ...TASK, revision: 2 }], viewerId: "ana" });
    expect(tasks.task.value.revision).toBe(2);
    taskChanged({ aiTask: { ...TASK, revision: 1 } });
    expect(tasks.task.value.revision).toBe(2);
    taskChanged({ aiTask: { ...TASK, revision: 3, phase: "checking" } });
    expect([tasks.task.value.revision, tasks.task.value.phase]).toEqual([3, "checking"]);
  });

  it("a read that left before a start never wipes the task the start answered", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    const started = tasks.start("project-setup", { mode: "repair" });
    expect(server.calls.map(({ method }) => method)).toEqual(["GET", "POST"]);
    await server.answer(1, { task: TASK });
    expect(await started).toEqual(TASK);
    // The read was answered before the start was saved, and arrives last.
    await server.answer(0, { tasks: [], viewerId: "ana" });
    expect(tasks.task.value?.id).toBe("task-1");
    expect([tasks.loaded.value, tasks.viewerId.value]).toEqual([true, "ana"]);
  });

  it("a read that left before Close never brings the closed task back", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    notify("connect");
    const closing = tasks.close();
    expect(server.calls.map(({ method }) => method)).toEqual(["GET", "GET", "DELETE"]);
    await server.answer(2, { ok: true, closed: true });
    await closing;
    expect(tasks.task.value).toBe(null);
    await server.answer(1, { tasks: [ENDED], viewerId: "ana" });
    expect(tasks.task.value).toBe(null);
  });

  it("a task another page closed leaves this one and says how it ended", async () => {
    const server = heldServer();
    const { tasks, closed } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    taskChanged({ aiTaskClosed: { ...ENDED, id: "another-task" } });
    expect(tasks.task.value?.id).toBe("task-1");
    taskChanged({ aiTaskClosed: { ...ENDED, closedBy: { id: "ben", name: "Ben" } } });
    expect(tasks.task.value).toBe(null);
    expect(closed.map(({ id, phase }) => [id, phase])).toEqual([["task-1", "done"]]);
  });

  it("a task closed here says nothing more when its closing notice arrives first", async () => {
    const server = heldServer();
    const { tasks, closed } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    const closing = tasks.close();
    taskChanged({ aiTaskClosed: ENDED });
    expect(tasks.task.value).toBe(null);
    await server.answer(1, { ok: true, closed: true });
    await closing;
    expect(tasks.task.value).toBe(null);
    expect(closed).toEqual([]);
  });

  // A start closes the session's ended task itself, and the server tells every page so before it answers the start.
  it("the ended task a start closes says nothing when its closing notice arrives before the start's answer", async () => {
    const server = heldServer();
    const { tasks, closed } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    const started = tasks.start("project-setup", {}, { showEnded: true });
    expect(server.calls[1].body).toEqual({ kind: "project-setup", input: {}, showEnded: true });
    taskChanged({ aiTaskClosed: ENDED });
    await server.answer(1, { task: { ...TASK, id: "task-2" } });
    expect((await started)?.id).toBe("task-2");
    expect(tasks.task.value?.id).toBe("task-2");
    expect(closed).toEqual([]);
  });

  it("an address naming a task that has gone loses it once the tasks are read", async () => {
    const server = heldServer();
    const { route } = await mountHost(server, "/app/project/demo?session=s1&aiTask=gone");
    expect(route.value.query).toEqual({ session: "s1", aiTask: "gone" });
    await server.answer(0, { tasks: [TASK], viewerId: "ana" });
    expect(route.value.query).toEqual({ session: "s1" });
  });

  it("a task that ends while its window is hidden raises the See result toast", async () => {
    const server = heldServer();
    const { host } = await mountHost(server);
    await server.answer(0, { tasks: [TASK], viewerId: "ana" });
    expect(host.toast).toBe(null);
    taskChanged({ aiTask: ENDED });
    await settle();
    expect(host.toast).toEqual({ text: "Fix project setup: Done.", action: true });
  });

  it("sends a Check now once, however often it is pressed before the server answers", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [TASK], viewerId: "ana" });
    const first = tasks.check();
    void tasks.check();
    void tasks.finish();
    expect(tasks.acting.value).toBe(true);
    expect(server.calls.map(({ method, path }) => `${method} ${path.split("/").at(-1)}`)).toEqual(["GET ai-tasks", "POST check"]);
    await server.answer(1, { task: { ...TASK, revision: 2, phase: "checking" } });
    await first;
    expect(tasks.acting.value).toBe(false);
    void tasks.finish();
    expect(server.calls.map(({ path }) => path.split("/").at(-1))).toEqual(["ai-tasks", "check", "finish"]);
  });

  it("lets Cancel through while another action waits, and again while it is cancelling", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [TASK], viewerId: "ana" });
    void tasks.check();
    void tasks.cancel();
    void tasks.cancel();
    expect(server.calls.map(({ path }) => path.split("/").at(-1))).toEqual(["ai-tasks", "check", "cancel", "cancel"]);
  });

  it("closes once, however often Close is pressed before the server answers", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    const closing = tasks.close();
    void tasks.close();
    expect(server.calls.map(({ method }) => method)).toEqual(["GET", "DELETE"]);
    await server.answer(1, { ok: true, closed: true });
    await closing;
    expect(tasks.error.value).toBe("");
  });

  it("shows the server's reason when Close is refused, and the plain words when it gave none", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    const refused = tasks.close();
    server.calls[1].reject(new Error("Only the person who started this task can close it."));
    await refused;
    expect(tasks.error.value).toBe("Only the person who started this task can close it.");
    const silent = tasks.close();
    server.calls[2].reject(new Error(""));
    await silent;
    expect(tasks.error.value).toBe("That didn't finish. Try again.");
  });

  it("drops a request error once a newer state of the task arrives, and keeps it for the same state", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [TASK], viewerId: "ana" });
    const failing = tasks.check();
    server.calls[1].reject(new Error("That didn't reach Vibe64. Try again."));
    await failing;
    expect(tasks.error.value).toBe("That didn't reach Vibe64. Try again.");
    // The read that follows the failure finds the task as it was: the error still explains the press.
    await server.answer(2, { tasks: [TASK], viewerId: "ana" });
    expect(tasks.error.value).toBe("That didn't reach Vibe64. Try again.");
    taskChanged({ aiTask: { ...TASK, revision: 2, phase: "checking" } });
    expect(tasks.error.value).toBe("");
  });

  it("drops a request error once the task has gone", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    await server.answer(0, { tasks: [ENDED], viewerId: "ana" });
    const failing = tasks.close();
    server.calls[1].reject(new Error("Closing failed."));
    await failing;
    expect(tasks.error.value).toBe("Closing failed.");
    taskChanged({ aiTaskClosed: ENDED });
    expect(tasks.task.value).toBe(null);
    expect(tasks.error.value).toBe("");
  });

  it("reads the task again when the first read failed and nothing else says it changed", async () => {
    const server = heldServer();
    const { tasks } = await mountTasks(server);
    vi.useFakeTimers();
    try {
      server.calls[0].reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
      expect(tasks.loaded.value).toBe(false);
      expect(server.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.calls.map(({ method }) => method)).toEqual(["GET", "GET"]);
      server.calls[1].resolve({ tasks: [TASK], viewerId: "ana" });
      await vi.advanceTimersByTimeAsync(0);
      expect([tasks.loaded.value, tasks.task.value?.id]).toEqual([true, "task-1"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
