import { afterEach, expect, it, vi } from "vitest";

// TanStack Query decides on import whether it runs in a browser, so the page exists before anything else loads.
vi.hoisted(() => {
  globalThis.window = Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 0, onLine: true }, location: { pathname: "/app" } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", createElement: () => ({}) });
  // The component library's import asks the browser which CSS it supports.
  globalThis.CSS = { supports: () => false };
});

vi.mock("@/composables/useVibe64ProjectScope.js", async (importOriginal) => {
  const { ref } = await import("vue");
  const slug = ref("alpha");
  return { ...await importOriginal(), useVibe64ProjectSlug: () => slug };
});

const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
const { createRenderer, ref, ssrContextKey } = await import("vue");
const { VIBE64_AI_TASKS_KEY } = await import("@local/vibe64-ai-tasks/client");
const { VIBE64_COLLEAGUE_PREVIEW_KEY } = await import("../../src/lib/vibe64AssistantHost.js");
const { VIBE64_PROJECT_CHANGED_EVENT } = await import("../../src/lib/studioGateApi.js");
const { default: Vibe64ProjectOnboarding } = await import("../../src/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue");

let unmount = () => {};
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

// The session's Preview with its setup check, over a realtime connection the test drives; `reads` counts the
// onboarding reads the editor answers, each of which starts Genesis's inspection and its Git commands.
function mountOnboarding() {
  let reads = 0;
  configureHttpWebClient({
    async request(path) {
      if (String(path).includes("/onboarding")) reads += 1;
      return { ok: true, available: true, inspection: { state: "ready" }, environmentSetup: null, templates: [] };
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
  const queryClient = new QueryClient();
  const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ ...Vibe64ProjectOnboarding, render: () => null }, { active: true, canAsk: true, sessionId: "s1" });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.provide(VIBE64_AI_TASKS_KEY, { start() {}, starting: false, task: null });
  app.provide(VIBE64_COLLEAGUE_PREVIEW_KEY, ref(null));
  app.config.warnHandler = () => {};
  app.mount({});
  unmount = () => {
    app.unmount();
    queryClient.clear();
    configureHttpWebClient();
  };
  return {
    reads: () => reads,
    projectChanged(payload) {
      for (const listener of listeners.get(VIBE64_PROJECT_CHANGED_EVENT) || []) listener({ projectSlug: "alpha", ...payload });
    }
  };
}

const settle = () => vi.advanceTimersByTimeAsync(50);

// The project changes that name a reason open or close its runtime, follow GitHub, the pull request workflow or main
// chat's approvals: none changes the session's source, its Env or its prepared resources, which the check reads.
it("reads the setup again for a project save, and not for a change that cannot alter it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const page = mountOnboarding();
  await settle();
  expect(page.reads()).toBe(1);
  for (const reason of ["runtime-opened", "runtime-closed", "github-refreshed", "github-issue-commented",
    "repository-workflow-settings", "main-chat-approvals"]) {
    page.projectChanged({ reason, action: reason });
    await settle();
  }
  expect(page.reads()).toBe(1);
  // An action's save (Env values, a starter, Project settings) names no reason.
  page.projectChanged({});
  await settle();
  expect(page.reads()).toBe(2);
});

// Coming back to the tab reads the setup again, for a change made where Vibe64 cannot announce it, but at most once a
// minute however often the person switches tabs.
it("reads the setup again on focus at most once a minute", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const page = mountOnboarding();
  await settle();
  const focus = async () => {
    globalThis.window.dispatchEvent(new Event("visibilitychange"));
    await settle();
  };
  for (let index = 0; index < 5; index += 1) await focus();
  expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await focus();
  await focus();
  expect(page.reads()).toBe(2);
});
