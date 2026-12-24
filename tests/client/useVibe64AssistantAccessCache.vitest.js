import { createRenderer, nextTick, ref } from "vue";
import { QueryClient, VueQueryPlugin, focusManager } from "@tanstack/vue-query";
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, expect, it, vi } from "vitest";
import { VIBE64_ASSISTANT_VIEWER_KEY } from "../../src/lib/vibe64AssistantHost.js";

const project = vi.hoisted(() => ({ slug: null }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => project.slug }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({ useCommand: () => ({ run: vi.fn() }) }));
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api${suffix}` }) }));
import { useVibe64AssistantAccess } from "../../src/composables/useVibe64AssistantAccess.js";
import { useVibe64DatabaseTools } from "../../packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js";

const request = vi.fn();
const originalClient = getHttpWebClient();
let app;
let queryClient;
afterEach(() => { app?.unmount(); queryClient?.clear(); request.mockReset(); configureHttpWebClient(originalClient); });
// For a claim that something did NOT happen: lets the pending work run first. A positive claim waits on its condition.
const letPendingWorkRun = async () => { await nextTick(); await new Promise((resolve) => setTimeout(resolve, 0)); await nextTick(); };

it.each([true, false])("waits for the newly selected session's access result before reporting availability (%s)", async (available) => {
  configureHttpWebClient({ request });
  project.slug = ref("first");
  const selected = ref("session-a");
  const second = Promise.withResolvers();
  request.mockImplementation((path) => path.includes("session-b") ? second.promise : Promise.resolve({
    ok: true, available: true, canUse: true
  }));
  const access = {};
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() {
      for (const sessionId of ["session-a", "session-b"]) {
        access[sessionId] = useVibe64AssistantAccess({
          active: () => selected.value === sessionId,
          sessionId, sessionsApiPath: "/api/sessions"
        });
      }
      return () => null;
    } });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, ref({ actorKey: "owner" }));
  app.mount({});
  await vi.waitFor(() => expect(access["session-a"].canUseChat.value).toBe(true));

  selected.value = "session-b";
  await vi.waitFor(() => expect(access["session-b"].initialAccessLoading.value).toBe(true));
  expect(access["session-b"].canUseChat.value).toBe(false);
  expect(access["session-b"].restrictionMessage.value).toBe("");
  second.resolve({ ok: true, available, canUse: available });
  await vi.waitFor(() => expect(access["session-b"].initialAccessLoading.value).toBe(false));
  expect(access["session-b"].canUseChat.value).toBe(available);
  expect(access["session-b"].restrictionMessage.value).toBe(available ? "" : "The selected AI connection is unavailable.");
});

it("isolates real access caches when users or projects change", async () => {
  configureHttpWebClient({ request });
  project.slug = ref("first");
  const viewer = ref({ actorKey: "owner" });
  const member = Promise.withResolvers();
  request.mockImplementation((path) => {
    if (viewer.value.actorKey === "member" && path.endsWith("assistant-access")) return member.promise;
    expect(path).toMatch(/assistant-access$/);
    return Promise.resolve({ ok: true, canUse: true, canUseAny: true, currentMode: "auto", purposes: { auto: { available: true } } });
  });
  let access;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ setup() {
    access = useVibe64AssistantAccess({ sessionId: "same-session", sessionsApiPath: "/api/sessions" });
    return () => null;
  } });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, viewer);
  app.mount({});
  await vi.waitFor(() => expect(access.canUsePurpose("auto")).toBe(true));
  const ownerScope = access.scopeKey.value;

  viewer.value = { actorKey: "member" };
  await vi.waitFor(() => expect(access.scopeKey.value).not.toBe(ownerScope));
  expect(access.access.value).toBeNull();
  expect(access.canUseChat.value).toBe(false);
  member.resolve({ ok: true, canUse: true, currentMode: "junior", purposes: {
    junior: { available: true, backupUsed: true }, auto: { available: false }, prompt_hint: { available: true }
  } });
  await vi.waitFor(() => expect(access.canUseChat.value).toBe(true));
  expect(access.canUsePurpose("auto")).toBe(false);
  expect(access.canUsePurpose("prompt_hint")).toBe(true);

  const memberScope = access.scopeKey.value;
  project.slug.value = "second";
  await vi.waitFor(() => expect(access.scopeKey.value).not.toBe(memberScope));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  viewer.value = null;
  await vi.waitFor(() => expect(access.access.value).toBeNull());
  await letPendingWorkRun();
  expect(request).toHaveBeenCalledTimes(3);
});

it("isolates database private workspaces and Helper availability for owner, member and sign-out", async () => {
  configureHttpWebClient({ request });
  const viewer = ref({ actorKey: "owner" });
  const slug = ref("first");
  const member = Promise.withResolvers();
  request.mockImplementation(() => viewer.value?.actorKey === "member" ? member.promise : Promise.resolve({
    assistant: { available: true, engineId: "codex", model: "gpt-6-luna" }, workspace: { history: ["owner query"] }
  }));
  let database;
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() {
      database = useVibe64DatabaseTools({ sessionId: "same-session", projectSlug: slug });
      return () => null;
    } });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  app.use(VueQueryPlugin, { queryClient });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, viewer);
  app.mount({});
  await vi.waitFor(() => expect(database.state.value?.workspace.history).toEqual(["owner query"]));
  viewer.value = { actorKey: "member" };
  await vi.waitFor(() => expect(database.state.value).toBeNull());
  member.resolve({ assistant: { available: true, engineId: "opencode", model: "deepseek-flash" }, workspace: { history: [] } });
  await vi.waitFor(() => expect(database.state.value?.assistant.model).toBe("deepseek-flash"));
  expect(database.state.value.workspace.history).toEqual([]);
  slug.value = "second";
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  viewer.value = null;
  await vi.waitFor(() => expect(database.state.value).toBeNull());
  await letPendingWorkRun();
  expect(request).toHaveBeenCalledTimes(3);
});

// A real query client and a counted server: the access is read again when the session's view is mounted again
// and when the person returns to the window, whatever it already holds.
function mountAccess(client) {
  let access;
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() {
      access = useVibe64AssistantAccess({ sessionId: "session-a", sessionsApiPath: "/api/sessions" });
      return () => null;
    } });
  queryClient = client;
  app.use(VueQueryPlugin, { queryClient: client });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, ref({ actorKey: "owner" }));
  app.mount({});
  return access;
}

it("reads a session's access again when its view is mounted again, even from a cache that never goes stale", async () => {
  configureHttpWebClient({ request });
  project.slug = ref("first");
  request.mockResolvedValue({ ok: true, available: true, canUse: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const first = mountAccess(client);
  await vi.waitFor(() => expect(first.canUseChat.value).toBe(true));
  expect(request).toHaveBeenCalledTimes(1);
  app.unmount();
  const second = mountAccess(client);
  expect(second.canUseChat.value).toBe(true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

it("reads a session's access again when the person returns to the window", async () => {
  configureHttpWebClient({ request });
  project.slug = ref("first");
  request.mockResolvedValue({ ok: true, available: true, canUse: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The plugin mounts a client (its focus and online listeners) only in a browser; this runs under Node.
  client.mount();
  const access = mountAccess(client);
  try {
    await vi.waitFor(() => expect(access.canUseChat.value).toBe(true));
    expect(request).toHaveBeenCalledTimes(1);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  } finally {
    focusManager.setFocused(undefined);
    client.unmount();
  }
});
