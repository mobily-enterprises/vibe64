import { createRenderer, ref } from "vue";
import { EventEmitter } from "node:events";
import { routeLocationKey } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ request: vi.fn(), transport: null }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({ request: (...args) => http.transport.request(...args) })
}));
vi.mock("@jskit-ai/assistant-core/client", async (importOriginal) => ({
  ...await importOriginal(), assistantHttpClient: { request: (...args) => http.transport.request(...args) }
}));
import { provideConversationFixture } from "./helpers/conversationRuntimeFixture.js";
import { createTemporaryConversationFixture, temporaryCanonicalPath } from "./helpers/temporaryConversationFixture.js";

import { useAiTaskConversation } from "../../src/composables/useAiTaskConversation.js";
import { VIBE64_ASSISTANT_VIEWER_KEY } from "../../src/lib/vibe64AssistantHost.js";

const SESSIONS_PATH = "/api/app/project-a/vibe64/sessions";
const TASK_PATH = `${SESSIONS_PATH}/session-1/temporary-conversations/task-1`;
const CANONICAL_PATH = temporaryCanonicalPath("task-1");
const mountedApps = new Set();
const savedTask = (fields = {}) => ({ ok: true, task: { id: "task-1" }, conversationId: "task-1", status: "ready",
  draft: "Saved draft", messages: [], ...fields });

// The server: the task's saved record, its draft saves and the conversation's own routes.
function answer({ restore = () => savedTask(), patch = () => ({ ok: true }) } = {}) {
  http.request.mockImplementation(async (url, options = {}) => {
    if (url === TASK_PATH && options.method === "GET") return restore();
    if (url === TASK_PATH && options.method === "PATCH") return patch(options);
    if (url.endsWith("/messages")) return { ok: true, status: "inProgress", runId: "turn-1" };
    if (url.endsWith("/cancel")) return { ok: true, status: "interrupted" };
    return { ok: true };
  });
}

const patches = () => http.request.mock.calls.filter(([url, options]) => url === TASK_PATH && options?.method === "PATCH");

function mountTask() {
  let chat;
  const app = createRenderer({
    createComment: () => ({}), insert() {}, nextSibling: () => null, parentNode: () => null, remove() {}
  }).createApp({
    setup() {
      chat = useAiTaskConversation({
        taskId: () => "task-1", sessionId: () => "session-1", sessionsApiPath: () => SESSIONS_PATH,
        projectSlug: () => "project-a", assistantSelection: () => ({}), assistantReady: () => true,
        windowOpen: () => false, composerOpen: () => true, connectionUnavailable: () => false
      });
      return () => null;
    }
  });
  provideConversationFixture(app, http.transport.attach(new EventEmitter()), "owner");
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, ref({ actorKey: "owner" }));
  app.provide(routeLocationKey, { path: "/", params: { slug: "project-a" } });
  app.runWithContext(() => app.mount({}));
  mountedApps.add(app);
  return {
    chat,
    unmount() {
      app.unmount();
      mountedApps.delete(app);
    }
  };
}

async function mountRestoredTask() {
  const mounted = mountTask();
  await vi.waitFor(() => expect(mounted.chat.task.value?.draft).toBe("Saved draft"));
  return mounted;
}

describe("the AI task's conversation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    http.request.mockReset();
    http.transport = createTemporaryConversationFixture({ request: (...args) => http.request(...args) });
    vi.stubGlobal("window", {
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      location: { origin: "http://vibe64.local", pathname: "/app/project/project-a/development" }
    });
  });

  afterEach(() => {
    for (const app of mountedApps) app.unmount();
    mountedApps.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("restores the task's saved conversation with its draft", async () => {
    answer();
    const { chat } = await mountRestoredTask();
    expect(chat.task.value).toMatchObject({ id: "task-1", conversationId: "task-1", draftSaveState: "saved" });
    expect(chat.loadError.value).toBe("");
  });

  it("retries a restore refused while the assistant is busy, without showing an error", async () => {
    let busy = true;
    answer({ restore: () => {
      if (!busy) return savedTask();
      busy = false;
      return { ok: false, code: "vibe64_agent_write_mode_busy", error: "Another assistant operation is starting." };
    } });
    const { chat } = mountTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.task.value).toBeNull();
    expect(chat.loadError.value).toBe("");
    await vi.advanceTimersByTimeAsync(1000);
    expect(chat.task.value?.draft).toBe("Saved draft");
  });

  // A restore that failed left a window nobody could recover: Try again reads the conversation again, showing the
  // loading placeholder (no error) while it reads.
  it("reads a conversation that failed to restore again when the person tries again", async () => {
    let down = true;
    let reading;
    answer({ restore: () => {
      if (down) return { ok: false, code: "vibe64_unavailable", error: "The server is unavailable." };
      return new Promise((resolve) => { reading = resolve; });
    } });
    const { chat } = mountTask();
    await vi.waitFor(() => expect(chat.loadError.value).toBe("The conversation could not be loaded: The server is unavailable."));
    expect(chat.task.value).toBeNull();
    down = false;
    const retried = chat.retryLoad();
    expect(chat.loadError.value).toBe("");
    await vi.waitFor(() => expect(reading).toBeTypeOf("function"));
    reading(savedTask());
    await retried;
    expect(chat.task.value?.draft).toBe("Saved draft");
    expect(chat.loadError.value).toBe("");
  });

  it("saves a draft once the typing pauses, with only its latest words", async () => {
    answer();
    const { chat } = await mountRestoredTask();
    chat.updateDraft("Check the");
    await vi.advanceTimersByTimeAsync(100);
    chat.updateDraft("Check the migration.");
    expect(chat.task.value.draftSaveState).toBe("saving");
    await vi.advanceTimersByTimeAsync(250);
    expect(patches().map(([, options]) => options.body.presentation.draft)).toEqual(["Check the migration."]);
    expect(chat.task.value.draftSaveState).toBe("saved");
  });

  it("retries a draft save refused while the assistant is busy and clears its error", async () => {
    let busy = true;
    answer({ patch: () => {
      if (!busy) return { ok: true };
      busy = false;
      return { ok: false, code: "vibe64_agent_write_mode_busy", error: "Another assistant operation is starting." };
    } });
    const { chat } = await mountRestoredTask();
    chat.updateDraft("Retry me.");
    await vi.advanceTimersByTimeAsync(250);
    expect(chat.task.value.error).toBe("Draft could not be saved: Another assistant operation is starting.");
    expect(chat.task.value.draftSaveState).toBe("failed");
    await vi.advanceTimersByTimeAsync(1000);
    expect(patches()).toHaveLength(2);
    expect(chat.task.value.error).toBe("");
    expect(chat.task.value.draftSaveState).toBe("saved");
  });

  it("still sends a draft whose save failed when the view is removed", async () => {
    let failing = true;
    answer({ patch: () => failing ? { ok: false, error: "The server could not save." } : { ok: true } });
    const mounted = await mountRestoredTask();
    mounted.chat.updateDraft("Words worth keeping.");
    await vi.advanceTimersByTimeAsync(250);
    expect(mounted.chat.task.value.error).toBe("Draft could not be saved: The server could not save.");
    expect(patches()).toHaveLength(1);
    failing = false;
    mounted.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(patches().map(([, options]) => options.body.presentation.draft))
      .toEqual(["Words worth keeping.", "Words worth keeping."]);
  });

  it("releases the task the server closed while its draft was saving", async () => {
    answer({ patch: () => ({ ok: false, code: "vibe64_conversation_closed", error: "This conversation is closed." }) });
    const { chat } = await mountRestoredTask();
    chat.updateDraft("Too late.");
    await vi.advanceTimersByTimeAsync(250);
    expect(chat.task.value).toBeNull();
    chat.updateDraft("Ignored.");
    await vi.advanceTimersByTimeAsync(250);
    expect(patches()).toHaveLength(1);
  });

  it("sends the draft as the task's next message", async () => {
    answer();
    const { chat } = await mountRestoredTask();
    chat.updateDraft("Explain the failing check.");
    await chat.send({ attachmentsCanSubmit: () => true });
    const sends = http.request.mock.calls.filter(([url]) => url === `${CANONICAL_PATH}/messages`);
    expect(sends).toHaveLength(1);
    expect(sends[0][1].body.text).toBe("Explain the failing check.");
    expect(chat.task.value.draft).toBe("");
  });

  it("stops a working turn and shows it interrupted", async () => {
    http.transport.observe("task-1", { status: "inProgress", runId: "turn-1" });
    answer({ restore: () => savedTask({ status: "inProgress", runId: "turn-1" }) });
    const { chat } = await mountRestoredTask();
    expect(chat.task.value.busy).toBe(true);
    await chat.stop();
    expect(http.request.mock.calls.some(([url]) => url === `${CANONICAL_PATH}/cancel`)).toBe(true);
    expect(chat.task.value).toMatchObject({ busy: false, status: "interrupted", error: "" });
    expect(chat.stopping.value).toBe(false);
  });
});
