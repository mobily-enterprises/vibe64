import { afterEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0 } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
});

vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({
  usePaths: () => ({ api: () => "/api/vibe64/sessions" })
}));

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer, ref } = await import("vue");
const { VIBE64_SESSION_CHANGED_EVENT } = await import("@/lib/vibe64SessionRequestConfig.js");
const { VIBE64_PROJECT_CHANGED_EVENT } = await import("@/lib/studioGateApi.js");
const { useVibe64OutputStatus } = await import("../../src/composables/useVibe64OutputStatus.js");

let unmount = () => {};
afterEach(() => unmount());

// The selected session's outputs status in a page whose realtime connection the test drives. Each outputs read stays
// open until the test answers it; `reads` records each one and whether the page cancelled it, which the server still
// answers in full.
function mountOutputStatus({ post = null, session = {} } = {}) {
  const reads = [];
  let outputs;
  configureHttpWebClient({
    request(path, { method, signal } = {}) {
      if (method === "POST") return post(path);
      return new Promise((resolve) => {
        const read = { path, cancelled: false, answer: () => resolve({ ok: true, outputTargets: [], outputRuns: [] }) };
        signal?.addEventListener("abort", () => { read.cancelled = true; });
        reads.push(read);
      });
    }
  });
  const listeners = new Map();
  const socket = {
    on(event, listener) { listeners.set(event, [...listeners.get(event) || [], listener]); },
    off(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((entry) => entry !== listener)); }
  };
  const node = () => ({ children: [] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
  const app = createRenderer({
    createElement: node, createText: node, createComment: node,
    setText() {}, setElementText() {}, insert() {}, remove() {}, patchProp() {},
    parentNode: () => null, nextSibling: () => null
  }).createApp({
    setup() {
      outputs = useVibe64OutputStatus({
        localLaunchStarting: () => false,
        projectSlug: ref("alpha"),
        session: ref({ sessionId: "one", status: "active", sourcePath: "/work/one", metadata: {}, ...session }),
        sourceOperationsSuspended: false,
        windowDisplayed: true
      });
      return () => null;
    }
  });
  app.use(VueQueryPlugin, { queryClient });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.config.warnHandler = () => {};
  app.mount(node());
  unmount = () => {
    app.unmount();
    queryClient.clear();
    configureHttpWebClient();
  };
  return {
    outputs,
    reads,
    emit(event, payload) { for (const listener of listeners.get(event) || []) listener(payload); }
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it("a burst of output changes costs at most the read in flight and one after it, and cancels none", async () => {
  const view = mountOutputStatus();
  await settle();
  expect(view.reads.map(({ path }) => path)).toEqual(["/api/vibe64/sessions/one/outputs"]);
  view.reads[0].answer();
  await settle();

  // An agent's restart reports its target started, ready and its results while the page still reads.
  for (const reason of ["output-target-started", "output-target-ready", "output-results-ready", "output-target-ready",
    "preview-test-state-changed"]) {
    view.emit(VIBE64_SESSION_CHANGED_EVENT, { sessionId: "one", projectSlug: "alpha", reason });
    await settle();
  }
  expect(view.reads).toHaveLength(2);
  view.reads[1].answer();
  await settle();
  await settle();
  // A change that arrived during the read is read once more after it.
  expect(view.reads).toHaveLength(3);
  view.reads[2].answer();
  await settle();
  expect(view.reads).toHaveLength(3);
  expect(view.reads.filter(({ cancelled }) => cancelled)).toEqual([]);

  // A change for another session reads nothing.
  view.emit(VIBE64_SESSION_CHANGED_EVENT, { sessionId: "two", projectSlug: "alpha", reason: "output-target-ready" });
  await settle();
  expect(view.reads).toHaveLength(3);
});

it("the project opening or closing re-reads its Preview once, and another project's reads nothing", async () => {
  const view = mountOutputStatus();
  await settle();
  view.reads[0].answer();
  await settle();

  // Another tab, the Reopen action or a return to the page opened the project; later it closed.
  for (const action of ["runtime-opened", "runtime-closed"]) {
    const before = view.reads.length;
    view.emit(VIBE64_PROJECT_CHANGED_EVENT, { projectSlug: "alpha", action });
    await settle();
    expect(view.reads).toHaveLength(before + 1);
    view.reads.at(-1).answer();
    await settle();
    expect(view.reads).toHaveLength(before + 1);
  }

  // Another project opening, or this project's change that neither opens nor closes it, reads nothing.
  view.emit(VIBE64_PROJECT_CHANGED_EVENT, { projectSlug: "beta", action: "runtime-opened" });
  view.emit(VIBE64_PROJECT_CHANGED_EVENT, { projectSlug: "alpha", githubRefresh: true });
  await settle();
  expect(view.reads).toHaveLength(3);
});

// Retry setup on a failed Workspace setup: a refusal (the server's, or a lost connection) is said where the setup failure
// is shown, until the next attempt, instead of leaving a button that seems to do nothing.
it("says why a refused Retry setup was refused, and clears it on the next attempt", async () => {
  const answers = [
    () => Promise.reject(Object.assign(new Error("Source operations are paused. Try again when they resume."), { status: 409, code: "paused" })),
    () => Promise.resolve({ ok: false, error: "The session is closing." }),
    () => Promise.reject(Object.assign(new Error("Failed to fetch"), { status: 0 })),
    () => Promise.resolve({ ok: true })
  ];
  const view = mountOutputStatus({ post: () => answers.shift()(), session: { workspaceSetup: { status: "failed", diagnostic: "Setup failed." } } });
  const { outputs } = view;
  expect(outputs.launchStatusLoadError.value).toBe("Setup failed.");

  await expect(outputs.startWorkspaceSetupWhen("failed")).resolves.toBe(false);
  expect(outputs.launchStatusLoadError.value).toBe("Source operations are paused. Try again when they resume.");
  await expect(outputs.startWorkspaceSetupWhen("failed")).resolves.toBe(false);
  expect(outputs.launchStatusLoadError.value).toBe("The session is closing.");
  await expect(outputs.startWorkspaceSetupWhen("failed")).resolves.toBe(false);
  expect(outputs.launchStatusLoadError.value).toBe("Vibe64 could not be reached to retry setup. Check your connection and try again.");
  await expect(outputs.startWorkspaceSetupWhen("failed")).resolves.toBe(true);
  expect(outputs.launchStatusLoadError.value).toBe("Setup failed.");
});
