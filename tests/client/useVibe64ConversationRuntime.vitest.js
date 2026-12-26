import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { computed, createRenderer, h, onScopeDispose, provide, reactive, ref, nextTick, ssrContextKey, watch } from "vue";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_UNSENT_CHATS_KEY } from "../../src/lib/vibe64AssistantHost.js";
const mocks = vi.hoisted(() => ({ mounted: vi.fn(), log: vi.fn(), access: vi.fn(), request: vi.fn(), read: vi.fn() }));
vi.mock("../../src/composables/useVibe64MountedSessionData.js", () => ({ useVibe64MountedSessionData: mocks.mounted }));
vi.mock("../../src/composables/useVibe64ConversationLog.js", () => ({ useVibe64ConversationLog: mocks.log }));
vi.mock("../../src/composables/useVibe64AssistantAccess.js", () => ({ useVibe64AssistantAccess: mocks.access }));
vi.mock("../../src/composables/useVibe64AgentSettings.js", () => ({ useVibe64AgentSettings: () => ({ settings: ref({ providerId: "codex" }), requestSettings: ref(null) }) }));
const fixtureClient = vi.hoisted(() => ({ request: (url, options) => options?.method === "GET" ? mocks.read(url, options) : mocks.request(url, options) }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => fixtureClient }));
// Installed http-web is external, so its own relative client import escapes the
// mock above. Give the real useCommand the same fixture client (as source-composed
// JSKIT does), keeping Main's focus and ACK writes on the coordinated fixture.
vi.mock("@jskit-ai/http-web/client/composables/useCommand", async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, useCommand: options => actual.useCommand({ ...options, client: options?.client || fixtureClient }) };
});
// The real conversation log, which one test mounts, takes the sessions path its identity gives; nothing else here
// resolves paths.
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: () => "/api/vibe64/sessions" }) }));
// Same feedback resource interface; original tests have no practical commands.
vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => ({ report: vi.fn() }) }));
// The runtime takes the account event names from their own module: the accounts client entry loads every account
// setup screen, which took this file 2.7 s of a 12 s load on its own (24 Nov), for one constant.
vi.mock("@local/vibe64-accounts/client", () => {
  throw new Error("The conversation runtime loaded @local/vibe64-accounts/client, every account setup screen with it.");
});
// Likewise its voice accessor: the voice client entry loads the avatar artwork and settings screens as well.
vi.mock("@local/vibe64-voice/client", () => {
  throw new Error("The conversation runtime loaded @local/vibe64-voice/client, every voice screen with it.");
});
import { useVibe64ConversationRuntime } from "../../src/composables/useVibe64ConversationRuntime.js";
import { createProjectVoiceBinding } from "../../packages/vibe64-voice/src/client/projectVoiceBinding.js";
import VoiceHost from "../../packages/vibe64-voice/src/client/Vibe64VoiceHost.vue";
import { useVibe64Voice, VIBE64_VOICE_KEY } from "../../packages/vibe64-voice/src/client/voiceHost.js";
import { mainConversationId } from "../../packages/vibe64-sessions/src/shared/conversationIdentity.js";
import { VIBE64_SESSION_CHANGED_EVENT } from "../../src/lib/vibe64SessionRequestConfig.js";
import { VIBE64_ACCOUNTS_CHANGED_EVENT } from "@local/vibe64-accounts/shared/accountEvents";
import { createConversationFixtureSocket, provideConversationFixture } from "./helpers/conversationRuntimeFixture.js";
import { provideVoiceDouble } from "./helpers/shellContext.js";
const renderer = createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setElementText() {}, setText() {}, insert() {}, remove() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
const releases = [];
afterEach(() => { releases.splice(0).reverse().forEach(release => release()); vi.clearAllMocks(); });
function fixture({ readGoal = () => null, status = "ready", steering = true,
  projectSlug = "one", sessionId = "s1", sessionsApiPath = "/api/vibe64/sessions", beforeMount, provideShell,
  session = identity => ({ sessionId: identity.sessionId, agentSession: { turn: {} } }),
  log = ({ conversation }) => ({ turns: conversation.turns }) } = {}) {
  const disposed = [];
  const owners = [];
  mocks.mounted.mockImplementation(identity => {
    const value = { identity, session: ref(session(identity)),
      detailState: ref({}), agentConnectionStatus: ref("connected"), refresh: vi.fn(async () => {}) };
    owners.push(value); onScopeDispose(() => disposed.push(`${identity.projectSlug}/${identity.sessionId}`)); return value;
  });
  const states = new Map();
  function read(id) {
    if (!states.has(id)) states.set(id, reactive({ id, segmentId: "native-thread", status,
      capabilities: { steering, attachments: true }, conversationLog: [] }));
    return states.get(id);
  }
  const socket = createConversationFixtureSocket(read);
  mocks.read.mockImplementation(url => url.endsWith("/goal") ? readGoal() : read(decodeURIComponent(url.split("/conversations/")[1])));
  mocks.log.mockImplementation(log);
  const access = { canUseChat: ref(true), restrictionMessage: ref(""), accessError: ref("") };
  mocks.access.mockReturnValue(access);
  mocks.request.mockResolvedValue({ ok: true });
  const viewer = ref({ actorKey: "owner" });
  const selected = reactive({ sessionId, projectSlug, sessionsApiPath });
  let runtime;
  const readerKey = ref(0);
  const reader = { setup() {
    runtime = useVibe64ConversationRuntime({ sessionId: computed(() => selected.sessionId), projectSlug: computed(() => selected.projectSlug), sessionsApiPath: computed(() => selected.sessionsApiPath) });
    return () => h("div");
  } };
  const app = renderer.createApp({ setup() { provideShell?.(); return () => h(reader, { key: readerKey.value }); } });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, viewer);
  if (!beforeMount) provideVoiceDouble(app);
  provideConversationFixture(app, socket, "owner");
  if (!beforeMount) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    app.use(VueQueryPlugin, { queryClient });
    releases.push(() => queryClient.clear());
  }
  beforeMount?.(app, { socket, read, selected }); app.mount({});
  releases.push(() => app.unmount());
  return { app, get runtime() { return runtime; }, selected, viewer, owners, disposed, access, socket,
    async remountReader() { readerKey.value += 1; await nextTick(); },
    snapshot(identity, fields) {
      const id = mainConversationId(identity);
      Object.assign(read(id), fields);
      socket.notify({ type: "phase" }, id);
    },
    receipt(identity, turn) {
      const id = mainConversationId(identity);
      const saved = { turnId: `fixture-${turn.user.messageId}`, ...turn };
      read(id).conversationLog.push(saved);
      socket.notify({ type: "transcript", patch: { type: "upsert-turn", turn: saved } }, id);
    } };
}

describe("retained project conversation ownership", () => {
  it("tells the project page while its chat holds words not yet delivered", async () => {
    const unsentChats = new Set();
    const f = fixture({ provideShell: () => provide(VIBE64_UNSENT_CHATS_KEY, unsentChats) });
    const runtime = f.runtime.value;
    const unsent = () => [...unsentChats].some(check => check());
    expect(unsentChats.size).toBe(1);
    expect(unsent()).toBe(false);
    runtime.draft.value = "Make the header blue";
    expect(unsent()).toBe(true);
    runtime.draft.value = "";
    for (const status of ["pending", "failed", "uncertain"]) {
      runtime.delivery.state.messages = [{ id: "m1", status, payload: { message: "Make it blue" } }];
      expect(unsent()).toBe(true);
    }
    runtime.delivery.state.messages = [{ id: "m1", status: "accepted", payload: { message: "Make it blue" } }];
    expect(unsent()).toBe(false);
    await f.remountReader();
    expect(unsentChats.size).toBe(1);
  });
  it("continues accepted and uncertain workflows through the authorized session action", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const request = { messageId: "original-request", input: { message: "Review this work" } };
    const endpoint = "/api/app/one/vibe64/sessions/s1/agent-message";
    for (const status of ["accepted", "uncertain"]) {
      runtime.delivery.state.messages = [{ id: request.messageId, status, payload: { message: request.input.message } }];
      mocks.request.mockResolvedValueOnce({ ok: true, delivered: true });
      expect(await runtime.continueWorkflow(request)).toMatchObject({ ok: true });
      expect(mocks.request).toHaveBeenLastCalledWith(endpoint, {
        body: { messageId: request.messageId, message: request.input.message, reviewAction: "retry" }, method: "POST"
      });
    }
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(runtime.delivery.state.messages).toHaveLength(1);
    mocks.request.mockResolvedValueOnce({ ok: false, error: "The retained plan changed." });
    await expect(runtime.continueWorkflow(request)).rejects.toThrow("The retained plan changed.");
  });
  it("refreshes a pinned foreign goal through the same binding on scoped product invalidations", async () => {
    let view = { status: "available", goal: { id: "pinned", objective: "Plain objective", status: "paused" },
      target: { segmentId: "foreign-goal", capabilities: { goals: true, goalBudgets: false,
        goalCommands: { resume: { delivery: "message", interruptsTurn: false } } } },
      routing: { mode: "senior", selection: { engineId: "claude" } } };
    const f = fixture({ readGoal: () => structuredClone(view) });
    const runtime = f.runtime.value;
    await vi.waitFor(() => {
      expect(runtime.goalView.value).toEqual(view);
      expect(runtime.goalState.value.pending).toBe(false);
    });
    const reads = () => mocks.read.mock.calls.filter(([url]) => url.endsWith("/goal"));
    const before = reads().length;
    f.socket.publish(VIBE64_SESSION_CHANGED_EVENT, { projectSlug: "other", sessionId: "s1", reason: "claude-goal" });
    f.socket.publish(VIBE64_SESSION_CHANGED_EVENT, { projectSlug: "one", sessionId: "s2", reason: "claude-goal" });
    await nextTick();
    expect(reads()).toHaveLength(before);
    view = { ...view, goal: { ...view.goal, status: "active" } };
    f.socket.publish(VIBE64_SESSION_CHANGED_EVENT, { projectSlug: "one", sessionId: "s1", reason: "claude-goal" });
    await vi.waitFor(() => expect(runtime.goalView.value.goal.status).toBe("active"));
    const retained = runtime.retain(); releases.push(retained.release);
    f.app.unmount();
    view = { ...view, goal: { ...view.goal, status: "paused" } };
    f.socket.publish(VIBE64_ACCOUNTS_CHANGED_EVENT, {});
    await vi.waitFor(() => expect(runtime.goalView.value.goal.status).toBe("paused"));
    expect(runtime.goalView.value.target.segmentId).toBe("foreign-goal");
    expect(mocks.request).not.toHaveBeenCalled();
    expect(reads().every(([url]) => url.startsWith("/api/assistant/app/conversations/") && !url.includes("/agent-goal"))).toBe(true);
  });
  it("reads the conversation and its goal once when its session arrives with a completed turn, and again for a later or missed one", async () => {
    const { useVibe64ConversationLog } = await vi.importActual("../../src/composables/useVibe64ConversationLog.js");
    const conversationReads = () => mocks.read.mock.calls.filter(([url]) => url.includes("/conversations/") && !url.endsWith("/goal")).length;
    const goalReads = () => mocks.read.mock.calls.filter(([url]) => url.endsWith("/goal")).length;
    const settled = async () => {
      for (let turn = 0; turn < 5; turn += 1) {
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    };
    // A page load: the binding reads at mount, then the session's detailed record arrives.
    async function load(sessionId, turn, status = "ready") {
      const before = { conversation: conversationReads(), goal: goalReads() };
      const f = fixture({ sessionId, status, session: () => null, log: useVibe64ConversationLog });
      await vi.waitFor(() => expect(f.runtime.value?.goalState.value.pending).toBe(false));
      f.owners[0].session.value = { sessionId, revision: 4, agentSession: { turn } };
      await settled();
      return { f, reads: { conversation: conversationReads() - before.conversation, goal: goalReads() - before.goal } };
    }
    const working = await load("s-working", { id: "t1", active: true });
    const completed = await load("s-completed", { id: "t1", active: false });
    // The binding's first state comes from its subscription: a conversation GET is a reload, and the mount has none.
    expect(working.reads).toEqual({ conversation: 0, goal: 1 });
    expect(completed.reads).toEqual(working.reads);
    // A conversation still showing the turn working when its session arrives completed missed that completion.
    const missed = await load("s-missed", { id: "t1", active: false }, "working");
    expect(missed.reads).toEqual({ conversation: 1, goal: 2 });

    // A turn completed after the session arrived reloads the conversation once.
    const before = conversationReads();
    completed.f.owners[0].session.value = { sessionId: "s-completed", revision: 6, agentSession: { turn: { id: "t2", active: false } } };
    await vi.waitFor(() => expect(conversationReads()).toBe(before + 1));
    working.f.owners[0].session.value = { sessionId: "s-working", revision: 5, agentSession: { turn: { id: "t1", active: false } } };
    await vi.waitFor(() => expect(conversationReads()).toBe(before + 2));
    await settled();
    expect(conversationReads()).toBe(before + 2);
  });

  it("keeps the original target after navigation and text-screen unmount, then disposes its last reader", async () => {
    const f = fixture(); const original = f.runtime.value;
    const binding = createProjectVoiceBinding(original);
    expect(binding.conversationId).toBe(mainConversationId(original.identity));
    expect(binding.showAvatar).toBeUndefined();
    expect(binding.id).toBe(JSON.stringify(["project", "owner", "one", "s1"]));
    binding.retain(); releases.push(() => binding.release());
    const context = binding.captureContext();
    f.selected.projectSlug = "two"; f.selected.sessionId = "s2";
    await nextTick();
    expect(f.disposed).not.toContain("one/s1");
    f.app.unmount();
    expect(original.available.value).toBe(true);
    await binding.submitText("Same conversation", { messageId: "voice-1", context });
    expect(mocks.request).toHaveBeenCalledWith(`/api/assistant/app/conversations/${encodeURIComponent(mainConversationId({ projectSlug: "one", sessionId: "s1" }))}/messages`, expect.objectContaining({ method: "POST", body: expect.objectContaining({ messageId: "voice-1", text: "Same conversation" }) }));
    binding.release();
    expect(f.disposed).toContain("one/s1");
    expect(original.available.value).toBe(false);
  });
  // The runtime finds each conversation's delivery by id for the held message it follows. A page that visits many
  // sessions keeps only the conversations it still holds: a released one's delivery, with its messages, goes with it.
  it("keeps the delivery of only the conversations it still holds, however many sessions the page visits", async () => {
    const set = vi.spyOn(Map.prototype, "set");
    try {
      const f = fixture();
      const deliveriesOf = (runtime) => set.mock.contexts[set.mock.calls.findIndex(([key, value]) => (
        key === mainConversationId(runtime.identity) && value === runtime.delivery))];
      const deliveries = deliveriesOf(f.runtime.value);
      expect(deliveries.size).toBe(1);
      for (const sessionId of ["s2", "s3", "s4", "s5"]) {
        f.selected.sessionId = sessionId;
        await nextTick();
      }
      expect(f.disposed).toEqual(["one/s1", "one/s2", "one/s3", "one/s4"]);
      expect(deliveriesOf(f.runtime.value)).toBe(deliveries);
      expect([...deliveries.keys()]).toEqual([mainConversationId(f.runtime.value.identity)]);
    } finally { set.mockRestore(); }
  });
  it("shares admission and canonical message receipts between text and voice without repeat submission", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const pending = Promise.withResolvers(); mocks.request.mockReturnValue(pending.promise);
    const sending = runtime.send({ message: "Check it" }, { messageId: "same-id" });
    expect(await runtime.send({ message: "Check it" }, { messageId: "same-id" })).toBe(false);
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    f.receipt(runtime.identity, { user: { messageId: "same-id", text: "Check it" } });
    expect(await sending).toEqual({ ok: true, status: "accepted", messageId: "same-id" });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(runtime.delivery.state.messages).toEqual([]);
    pending.reject(new Error("The HTTP receipt was lost")); await nextTick();
  });
  it("sends the full test suite reminder's Run with its fullTestSuite field, as a pass's fields are sent", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const sending = runtime.send({ message: "Run the full test suite", fullTestSuite: true, submissionKind: "send" }, { messageId: "suite-run" });
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    expect(mocks.request.mock.calls[0][1].body.data).toMatchObject({ fullTestSuite: true });
    f.receipt(runtime.identity, { user: { messageId: "suite-run", text: "Run the full test suite" } });
    expect(await sending).toMatchObject({ ok: true });
  });
  it("answers an accepted message without waiting for the session's re-read that follows it", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const reread = Promise.withResolvers();
    f.owners[0].refresh.mockReturnValue(reread.promise);
    mocks.request.mockImplementation(async (_url, { body }) => {
      f.receipt(runtime.identity, { user: { messageId: body.messageId, text: body.text } });
      return { ok: true };
    });
    const answered = { value: null };
    void runtime.sendAgentMessage({ message: "Rename the page", messageId: "accepted-before-reread" })
      .then(answer => { answered.value = answer; });
    await vi.waitFor(() => expect(answered.value).toMatchObject({ ok: true }));
    expect(f.owners[0].refresh).toHaveBeenCalledWith({ reason: "agent-message-accepted" });
    reread.resolve();
  });
  it("forwards Main's provisional voice transcript through the live host view without changing the retained conversation", async () => {
    const f = fixture();
    const runtime = f.runtime.value;
    const first = vi.fn();
    const view = { onTranscript: first };
    const binding = createProjectVoiceBinding(runtime, view);
    binding.retain(); releases.push(() => binding.release());
    const transcript = { id: "recording-one", text: "Still speaking while Main works" };
    binding.onTranscript(transcript);
    expect(first).toHaveBeenCalledWith(transcript);
    binding.onTranscript(null);
    expect(first).toHaveBeenLastCalledWith(null);
    const next = vi.fn();
    view.onTranscript = next;
    binding.onTranscript({ ...transcript, text: "Updated words" });
    expect(next).toHaveBeenCalledWith({ ...transcript, text: "Updated words" });
    expect(first).toHaveBeenCalledTimes(2);
    expect(binding.conversationId).toBe(mainConversationId(runtime.identity));
    expect(runtime.conversationLog.turns).toEqual([]);
    expect(runtime.draft.value).toBe("");
    expect(runtime.delivery.state.messages).toEqual([]);
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("revokes the old actor before a pending HTTP request can acknowledge delivery", async () => {
    const f = fixture(); const runtime = f.runtime.value; const retained = runtime.retain(); releases.push(retained.release);
    mocks.request.mockReturnValue(new Promise(() => {}));
    const sending = runtime.send({ message: "Private request" }, { messageId: "owner-request" });
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    f.viewer.value = { actorKey: "member" }; await nextTick();
    expect(runtime.available.value).toBe(false); expect(await sending).toBe(false);
    await expect(runtime.send({ message: "Another" })).rejects.toThrow("no longer available");
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("rechecks current authorization and refuses a mismatched utterance context", async () => {
    const f = fixture(); const binding = createProjectVoiceBinding(f.runtime.value);
    const context = binding.captureContext(); f.access.canUseChat.value = false; f.access.restrictionMessage.value = "Connection unavailable";
    await expect(binding.submitText("Send", { messageId: "denied", context })).rejects.toThrow("Connection unavailable");
    expect(() => binding.submitText("Send", { context: { ...context, projectSlug: "other" } })).toThrow("another conversation");
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("refuses voice submission after its retained project session is archived", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    binding.retain(); releases.push(() => binding.release());
    const context = binding.captureContext();
    f.owners[0].session.value.status = "archived";
    await nextTick();
    expect(binding.available).toBe(false);
    await expect(binding.submitText("Late words", { messageId: "archived-voice", context }))
      .rejects.toThrow("no longer available");
    expect(runtime.draft.value).toBe("");
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("retains both spoken followers of a nonsteerable Main turn until each canonical ready boundary", async () => {
    const f = fixture({ status: "working", steering: false });
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    const context = binding.captureContext();
    f.owners[0].session.value.agentSession.turn = { active: true, id: "opencode-turn", state: "active" };
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await vi.waitFor(() => expect(runtime.steerable.value).toBe(false));
    runtime.draft.value = "Keep this independent typed draft";
    const first = binding.submitText("First spoken follow-up", { messageId: "speech-a", context });
    const second = binding.submitText("Second spoken follow-up", { messageId: "speech-b", context });
    await vi.waitFor(() => expect(runtime.delivery.state.messages.map(message => message.id)).toEqual(["speech-a", "speech-b"]));
    expect(mocks.request).not.toHaveBeenCalled();
    for (const message of runtime.delivery.state.messages) {
      expect(message.status).toBe("pending");
      expect(message.payload.submissionKind).toBe("send");
      expect(message.payload.request.steer).toBeUndefined();
    }
    mocks.request.mockImplementation(async (_url, { body }) => {
      f.snapshot(runtime.identity, { status: "working" });
      f.receipt(runtime.identity, { user: { messageId: body.messageId, text: body.text } });
      return { ok: true };
    });
    f.snapshot(runtime.identity, { status: "ready" });
    expect(await first).toEqual({ ok: true, status: "accepted", messageId: "speech-a" });
    await vi.waitFor(() => expect(runtime.delivery.state.messages.map(message => message.id)).toEqual(["speech-b"]));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][1].body).toEqual({ text: "First spoken follow-up", data: { originId: expect.stringMatching(/^tab:/) }, messageId: "speech-a" });
    const authoredOrigin = mocks.request.mock.calls[0][1].body.data.originId;
    f.snapshot(runtime.identity, { status: "ready" });
    expect(await second).toEqual({ ok: true, status: "accepted", messageId: "speech-b" });
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][1].body).toEqual({ text: "Second spoken follow-up", data: { originId: authoredOrigin }, messageId: "speech-b" });
    expect(runtime.delivery.state.messages).toEqual([]);
    expect(runtime.draft.value).toBe("Keep this independent typed draft");
    expect(runtime.conversationLog.turns.map(turn => turn.user.messageId)).toEqual(["speech-a", "speech-b"]);
  });
  it("sends the plan's Pause to the server at once while a turn that can't be steered runs, never held as a chat message", async () => {
    const f = fixture({ status: "working", steering: false });
    const runtime = f.runtime.value;
    f.owners[0].session.value.agentSession.turn = { active: true, id: "opencode-turn", state: "active" };
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await vi.waitFor(() => expect(runtime.steerable.value).toBe(false));
    // A message the person typed waits for the turn to end; Pause never waits behind it.
    const follower = runtime.send({ message: "Then rename it", submissionKind: "send" }, { messageId: "follower" });
    await vi.waitFor(() => expect(runtime.delivery.state.messages.map(message => message.id)).toEqual(["follower"]));
    mocks.request.mockResolvedValueOnce({ ok: true, delivered: false, messageId: "pause-1", planAction: "pause" });
    expect(await runtime.sendAgentMessage({ message: "Pause", planAction: "pause", submissionKind: "send", messageId: "pause-1" }))
      .toMatchObject({ ok: true, planAction: "pause" });
    // On the conversation's own route, past its delivery.
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.request.mock.calls[0][0]).toMatch(/\/conversations\/[^/]+\/messages$/u);
    expect(mocks.request.mock.calls[0][1]).toMatchObject({ method: "POST",
      body: { messageId: "pause-1", text: "Pause", data: { planAction: "pause" } } });
    expect(runtime.delivery.state.messages.map(message => message.id)).toEqual(["follower"]);
    // The server's refusal says why, as the plan's control shows it.
    mocks.request.mockResolvedValueOnce({ ok: false, error: "There's no paused plan to resume." });
    await expect(runtime.send({ message: "Resume", planAction: "resume" })).rejects.toThrow("There's no paused plan to resume.");
    expect(mocks.request.mock.calls[1][1].body).toMatchObject({ text: "Resume", data: { planAction: "resume" }, messageId: expect.any(String) });
    expect(await runtime.cancelMessage("follower")).toBe(true);
    expect(await follower).toBe(false);
  });
  it("keeps Codex steering immediate and never converts a failed authored steer into an ordinary follower", async () => {
    const f = fixture();
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    const context = binding.captureContext();
    f.owners[0].session.value.agentSession.turn = { active: true, id: "codex-turn", state: "active" };
    f.snapshot(runtime.identity, { status: "working" });
    await vi.waitFor(() => expect(runtime.steerable.value).toBe(true));
    mocks.request.mockResolvedValue({ ok: false, error: "That turn finished", code: "conversation_not_steerable" });
    await expect(binding.submitText("Original spoken steering", { messageId: "steer-a", context })).rejects.toThrow("That turn finished");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    const request = runtime.delivery.find("steer-a").payload.request;
    const authored = { ...request, data: { ...request.data } };
    expect(authored).toEqual({ text: "Original spoken steering", data: { originId: expect.stringMatching(/^tab:/) }, steer: true });
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await vi.waitFor(() => expect(runtime.steerable.value).toBe(false));
    expect(await binding.submitText("Different words must not replace retry", { messageId: "steer-a", context })).toBe(false);
    expect(runtime.delivery.find("steer-a").payload.request).toEqual(authored);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("retains an uncertain authored steering request without turning it into a new send", async () => {
    const f = fixture({ status: "working" });
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    const context = binding.captureContext();
    f.owners[0].session.value.agentSession.turn = { active: true, id: "codex-turn", state: "active" };
    mocks.request.mockRejectedValue(new Error("The HTTP receipt was lost"));
    expect(await binding.submitText("Keep these exact words", { messageId: "unknown-steer", context })).toBe(false);
    const message = runtime.delivery.find("unknown-steer");
    expect(message.status).toBe("uncertain");
    const authored = { ...message.payload.request, data: { ...message.payload.request.data } };
    expect(authored.steer).toBe(true);
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await vi.waitFor(() => expect(runtime.steerable.value).toBe(false));
    expect(await binding.submitText("Do not replace these words", { messageId: "unknown-steer", context })).toBe(false);
    expect(await binding.submitText("Do not bypass uncertainty", { messageId: "new-speech", context })).toBe(false);
    expect(runtime.delivery.find("unknown-steer").payload.request).toEqual(authored);
    expect(runtime.delivery.find("unknown-steer").status).toBe("uncertain");
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("preserves native turn and connection guards when the canonical conversation advertises steering", async () => {
    const f = fixture({ status: "working" });
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    const owner = f.owners[0];
    for (const turn of [
      { active: true, id: "native-turn", state: "active", status: "observation_lost" },
      { active: true, state: "active" },
      { active: true, id: "native-turn", state: "stopping" }
    ]) {
      owner.session.value.agentSession.turn = turn;
      await expect(binding.submitText("Unsafe native steering", { messageId: "unsafe-steer", context: binding.captureContext() }))
        .rejects.toThrow("Wait for this turn to finish or stop it before sending.");
    }
    owner.session.value.agentSession.turn = { active: true, id: "native-turn", state: "active" };
    owner.agentConnectionStatus.value = "disconnected";
    await expect(binding.submitText("Disconnected native steering", { messageId: "unsafe-steer", context: binding.captureContext() }))
      .rejects.toThrow("Wait for this turn to finish or stop it before sending.");
    expect(mocks.request).not.toHaveBeenCalled();
    expect(runtime.delivery.state.messages).toEqual([]);
  });
  it("retains startup follow-ups as Pending until the exact preceding admission arrives", async () => {
    const f = fixture({ status: "working" });
    const runtime = f.runtime.value;
    const firstReply = Promise.withResolvers();
    mocks.request.mockImplementationOnce(() => firstReply.promise).mockResolvedValue({ ok: true });
    const first = runtime.send({ message: "Start Claude" }, { messageId: "first-startup" });
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    f.owners[0].session.value.agentSession.turn = { active: true, state: "starting", id: "" };
    f.snapshot(runtime.identity, { status: "working" });
    await nextTick();
    const second = runtime.send({ message: "Keep this follow-up" }, { messageId: "queued-startup" });
    expect(runtime.delivery.state.messages.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "first-startup", status: "pending" }, { id: "queued-startup", status: "pending" }
    ]);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    f.owners[0].session.value.agentSession.turn = { active: true, state: "active", id: "native" };
    f.receipt(runtime.identity, { user: { messageId: "first-startup", text: "Start Claude" } });
    await first;
    await second;
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][1].body).toMatchObject({ messageId: "queued-startup", text: "Keep this follow-up" });
    firstReply.resolve({ ok: true });
  });

  it("cancels only the exact deferred speech and retires an undispatched follower on actor change", async () => {
    const f = fixture({ status: "working", steering: false });
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    const context = binding.captureContext();
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await nextTick();
    const first = binding.submitText("Cancel these words", { messageId: "deferred-a", context });
    const second = binding.submitText("Never cross accounts", { messageId: "deferred-b", context });
    await vi.waitFor(() => expect(runtime.delivery.state.messages).toHaveLength(2));
    expect(await runtime.cancelMessage("unrelated")).toBe(false);
    // Cancel asks the server, which records it; the words never send.
    expect(await runtime.cancelMessage("deferred-a")).toBe(true);
    expect(await first).toBe(false);
    f.viewer.value = { actorKey: "member" };
    await nextTick();
    expect(await second).toBe(false);
    expect(runtime.available.value).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][0]).toMatch(/\/deliveries\/deferred-a\/cancel$/);
  });
  it("stops both undispatched spoken followers through the original conversation Stop owner", async () => {
    const f = fixture({ status: "working", steering: false });
    const runtime = f.runtime.value;
    const binding = createProjectVoiceBinding(runtime);
    f.snapshot(runtime.identity, { status: "working", capabilities: { steering: false, attachments: true } });
    await nextTick();
    const first = binding.submitText("First waiting words", { messageId: "stop-a", context: binding.captureContext() });
    const second = binding.submitText("Second waiting words", { messageId: "stop-b", context: binding.captureContext() });
    await vi.waitFor(() => expect(runtime.delivery.state.messages).toHaveLength(2));
    expect(await binding.cancelWork()).toEqual({ ok: true });
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][0]).toMatch(/\/cancel$/);
    expect(mocks.request.mock.calls[0][1].body).toBeUndefined();
  });
  it("aborts only the captured pending message through the supplied Send owner", async () => {
    const f = fixture();
    let signal;
    const agreement = Promise.withResolvers();
    mocks.request.mockImplementation((url, options) => url.endsWith("/cancel") ? agreement.promise : new Promise((_resolve, reject) => {
      signal = options.signal;
      signal.addEventListener("abort", () => reject(new Error("Request aborted")), { once: true });
    }));
    const runtime = f.runtime.value;
    const sending = runtime.send({ message: "Routing this exact request" }, { messageId: "pending-router" });
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(await runtime.cancelMessage("another-message")).toBe(false);
    expect(signal.aborted).toBe(false);
    const cancelled = runtime.cancelMessage("pending-router");
    expect(signal.aborted).toBe(true);
    expect(await sending).toBe(false);
    // The message shows Cancelling… until the server agrees.
    expect(runtime.delivery.find("pending-router").cancelling).toBe(true);
    agreement.resolve({ ok: true });
    expect(await cancelled).toBe(true);
    expect(runtime.delivery.find("pending-router")).toBe(null);
    expect(await runtime.cancelMessage("pending-router")).toBe(false);
    expect(mocks.request.mock.calls.map(([url]) => url.endsWith("/deliveries/pending-router/cancel")))
      .toEqual([false, true]);
  });
});


// Deferred first hydration uses the original reader, mounted product host,
// controller, session and transport. Only their browser/service endpoints are controlled.
async function mountedOriginalMainVoice({ preferences, preparePreferences } = {}) {
  let voice;
  const Probe = { setup() { voice = useVibe64Voice(); return () => h("div"); } };
  // The test pipeline compiles SFCs for SSR; retain the actual Host setup and
  // lifecycle while rendering only its supplied probe slot in this renderer.
  const MountedVoiceHost = { ...VoiceHost, render() { return h("div", this.$slots.default?.()); } };
  const host = renderer.createApp({ render: () => h(MountedVoiceHost, {
    preferences: preferences || { actorKey: "owner", coding: { readAloud: true, vocalizeThinking: true, vocalizeInterimTurns: true } },
    ...(preparePreferences ? { preparePreferences } : {})
  }, { default: () => h(Probe) }) });
  host.provide(ssrContextKey, { modules: new Set() });
  host.mount({});
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const controlled = { heldId: "", httpReads: 0, socketAcknowledgements: 0, response: null,
    gate: Promise.withResolvers() };
  let readState;
  function beforeMount(app, { socket, read }) {
    readState = read;
    app.use(VueQueryPlugin, { queryClient });
    app.provide(VIBE64_VOICE_KEY, voice);
    const originalEmit = socket.emit.bind(socket);
    socket.emit = (name, input, acknowledge) => {
      if (name === "assistant.conversation.subscribe" && input.conversationId === controlled.heldId) {
        controlled.socketAcknowledgements += 1;
        // Original socket owns its epoch/subscription/reducer; only ACK timing changes.
        void controlled.gate.promise.then(response => {
          expect(response).toBe(read(input.conversationId));
          originalEmit(name, input, acknowledge);
        });
        return;
      }
      return originalEmit(name, input, acknowledge);
    };
    mocks.read.mockImplementation(url => {
      if (url.endsWith("/goal")) return null;
      if (url.includes("/training/presentation")) return { ok: true, navigation: null, cue: null };
      const id = decodeURIComponent(url.split("/conversations/")[1]);
      if (id !== controlled.heldId) return read(id);
      controlled.httpReads += 1;
      return controlled.gate.promise;
    });
  }
  function hold(identity) {
    controlled.heldId = mainConversationId(identity);
    controlled.response = readState(controlled.heldId);
    const user = { role: "user", messageId: "historic-question", text: "Earlier accepted request", receipt: true };
    const assistant = { role: "assistant", messageId: "historic-answer", outputId: "historic-output",
      text: "This is an earlier completed answer and must not be narrated again.", status: "completed" };
    // Saved SERVER response, not a seeded Runtime/voice snapshot. Both channels await it.
    controlled.response.conversationLog.push({ turnId: "historic-turn", messages: [user, assistant],
      user, assistant, metadata: { runtime: { status: "complete", origin: "user" } } });
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    controlled.gate.resolve(controlled.response);
    await voice.controller.dispose();
    host.unmount();
    queryClient.clear();
  }
  return { voice, controlled, beforeMount, hold,
    release: () => controlled.gate.resolve(controlled.response), close };
}

function controlledVoiceBrowserEndpoints() {
  const sockets = [];
  const frames = [];
  const audioContexts = [];
  const microphone = vi.fn(async () => { throw new Error("This target-order test never opens a microphone."); });
  class Socket {
    constructor(url) {
      this.url = url; this.readyState = 1; this.listeners = new Map(); sockets.push(this);
      queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "voice.ready", voices: [] }) }));
    }
    addEventListener(name, listener) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(listener);
    }
    removeEventListener(name, listener) { this.listeners.get(name)?.delete(listener); }
    fire(name, event) { for (const listener of [...this.listeners.get(name) || []]) listener(event); }
    send(value) { frames.push({ url: this.url, body: JSON.parse(value) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close", {}); }
  }
  class AudioContext {
    constructor() { this.state = "running"; this.currentTime = 0; this.destination = {}; audioContexts.push(this); }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { AudioContext, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("location", { href: "http://localhost/app" });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: microphone } });
  return { sockets, frames, audioContexts, microphone,
    speech: () => frames.filter(frame => frame.body.type === "speak.start"),
    restore: () => vi.unstubAllGlobals() };
}

// A project voice binding is frozen; the controller is handed a copy whose getters and operations are the
// binding's own closures, so a test can spy on the copy's retain and release.
function spyableBinding(binding) {
  const descriptors = Object.getOwnPropertyDescriptors(binding);
  for (const descriptor of Object.values(descriptors)) {
    descriptor.configurable = true;
    if ("value" in descriptor) descriptor.writable = true;
  }
  return Object.defineProperties({}, descriptors);
}

describe("actual shared VoiceHost restores loaded saved review policy before replacing a Main target", () => {
  // Setup that throws before a test's own try/finally still leaves the browser globals real for the next one.
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps the existing controller target and capture until preparation publishes edit, then maps it for Main and Colleague", async () => {
    const endpoints = controlledVoiceBrowserEndpoints();
    window.location = { href: "http://localhost/app", origin: "http://localhost" };
    const preferences = reactive({ actorKey: "owner", coding: { readAloud: true }, colleague: { readAloud: false } });
    const gate = Promise.withResolvers();
    let wait = false;
    const preparePreferences = vi.fn(async () => { if (wait) await gate.promise; return "owner"; });
    const mounted = await mountedOriginalMainVoice({ preferences, preparePreferences });
    try {
      const f = fixture({ projectSlug: "alpha", sessionId: "before-settings", beforeMount: mounted.beforeMount });
      const before = spyableBinding(createProjectVoiceBinding(f.runtime.value, { presentation: "inline" }));
      const release = vi.spyOn(before, "release");
      expect(await mounted.voice.open(before)).toBe(true);
      const originalSession = mounted.voice.controller.state.session;
      const capture = before.captureContext();
      f.selected.sessionId = "after-settings"; await nextTick();
      const target = spyableBinding(createProjectVoiceBinding(f.runtime.value, { presentation: "inline" }));
      const retain = vi.spyOn(target, "retain");
      wait = true;
      const pending = mounted.voice.open(target);
      await vi.waitFor(() => expect(preparePreferences).toHaveBeenCalledTimes(2));
      expect(mounted.voice.controller.state.session).toBe(originalSession);
      expect(mounted.voice.controller.state.binding.captureContext()).toEqual(capture);
      expect(release).not.toHaveBeenCalled(); expect(retain).not.toHaveBeenCalled();
      expect(target.available).toBe(true); expect(endpoints.microphone).not.toHaveBeenCalled();
      preferences.coding = { readAloud: true, sendMode: "edit" };
      preferences.colleague = { readAloud: false, sendMode: "edit" };
      gate.resolve();
      expect(await pending).toBe(true);
      expect(mounted.voice.controller.state.binding.defaults.reviewBeforeSend).toBe(true);
      expect(release).toHaveBeenCalledTimes(1); expect(retain).toHaveBeenCalledTimes(1);
      // SAME Host and controller exercise the original Colleague preference target,
      // not a second policy reader/controller or another microphone acquisition.
      const colleague = { ...target, id: "original-colleague-policy-target", preferenceTarget: "colleague" };
      expect(await mounted.voice.open(colleague)).toBe(true);
      expect(mounted.voice.controller.state.binding.defaults.reviewBeforeSend).toBe(true);
      preferences.colleague = { readAloud: false };
      expect(mounted.voice.controller.state.binding.defaults.reviewBeforeSend).toBeUndefined();
      f.app.unmount();
    } finally { gate.resolve(); await mounted.close(); endpoints.restore(); }
  });

  it("failed or actor-retired preparation cannot release the original target or create a replacement session", async () => {
    const endpoints = controlledVoiceBrowserEndpoints();
    window.location = { href: "http://localhost/app", origin: "http://localhost" };
    const preferences = reactive({ actorKey: "owner", coding: { readAloud: true } });
    const gate = Promise.withResolvers();
    let wait = false;
    const mounted = await mountedOriginalMainVoice({ preferences,
      preparePreferences: async () => { if (wait) await gate.promise; return "owner"; } });
    try {
      const f = fixture({ projectSlug: "alpha", sessionId: "original", beforeMount: mounted.beforeMount });
      const before = spyableBinding(createProjectVoiceBinding(f.runtime.value, { presentation: "inline" }));
      const released = vi.spyOn(before, "release");
      expect(await mounted.voice.open(before)).toBe(true);
      const session = mounted.voice.controller.state.session;
      f.selected.sessionId = "retired"; await nextTick();
      const target = spyableBinding(createProjectVoiceBinding(f.runtime.value, { presentation: "inline" }));
      const retained = vi.spyOn(target, "retain"); wait = true;
      const pending = mounted.voice.open(target);
      const rejection = expect(pending).rejects.toThrow(/no longer available/);
      await nextTick(); preferences.actorKey = "other"; gate.resolve(); await rejection;
      expect(mounted.voice.controller.state.session).toBe(session);
      expect(released).not.toHaveBeenCalled(); expect(retained).not.toHaveBeenCalled();
      expect(endpoints.microphone).not.toHaveBeenCalled();
      f.app.unmount();
    } finally { gate.resolve(); await mounted.close(); endpoints.restore(); }
  });
});


// The next-step card's "Don't start it", the one control that sent `cancel-routing` here, went on 7 Dec 2026; every
// Stop the page makes is the supplied conversation's own Stop, whatever reason it gives.
it("stops Main through the supplied conversation's Stop, whatever reason the page gives", async () => {
  const f = fixture({ status: "working" });
  const runtime = f.runtime.value;
  for (const reason of ["user_interrupt", { reason: "skip-review" }, { reason: "cancel-routing" }]) {
    mocks.request.mockClear();
    await runtime.interrupt(reason);
    expect(mocks.request.mock.calls.map(([url]) => url), JSON.stringify(reason))
      .toEqual([expect.stringMatching(/\/conversations\/[^/]+\/cancel$/u)]);
  }
});

it("invites Main's own voice session to speak after a new typed request, never another conversation's", async () => {
  const inviteSpeech = vi.fn();
  // A failed or hidden reply left this session silent (speechSuppressed).
  const state = reactive({ binding: { conversationId: "another-conversation" }, session: { inviteSpeech } });
  const f = fixture({ projectSlug: "one", sessionId: "s1",
    provideShell() { provide(VIBE64_VOICE_KEY, { controller: { state } }); } });
  const runtime = f.runtime.value;
  await runtime.send({ message: "Another conversation owns voice" }, { messageId: "not-invited" });
  expect(inviteSpeech).not.toHaveBeenCalled();
  state.binding = { conversationId: mainConversationId(runtime.identity) };
  await runtime.send({ message: "Explain the server again" }, { messageId: "typed-after-failure" });
  expect(inviteSpeech).toHaveBeenCalledTimes(1);
  expect(inviteSpeech).toHaveBeenCalledWith("typed-after-failure");
  expect(mocks.request).toHaveBeenCalledTimes(2);
});

// On 24 Nov 2026 a message sent while the workspace was being prepared after a restart showed "Request failed with
// status 504." with Retry and Cancel: its send waited inside its request for the whole preparation, past the edge's
// minute. The send now answers at once with the message held while it waits, and the page follows the held message
// through its delivery check until its delivery ends, showing what it waits for; an answer lost on the way is
// followed the same way, and what the page cannot confirm it says in plain words, never as a status code.
describe("a Main chat message the server holds while its delivery waits", () => {
  const SENT = /\/conversations\/[^/]+\/messages$/u;
  // The page's own clock paces its delivery checks (250 ms, 500 ms, 1 s, then longer), so each test moves a fake one
  // instead of waiting the pauses out: about 8 s of every run of this file, before.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });
  // Moves the clock a quarter second at a time, each step's checks answered, until `done` holds.
  async function settle(done, limitMs = 10_000) {
    for (let elapsed = 0; !done(); elapsed += 250) {
      if (elapsed >= limitMs) throw new Error(`Still waiting after ${limitMs} ms of the page's clock.`);
      await vi.advanceTimersByTimeAsync(250);
    }
  }
  // Whether the message's delivery has ended, one way or another.
  function ended(runtime, messageId) {
    const status = runtime.delivery.find(messageId)?.status;
    return Boolean(status) && status !== "pending";
  }
  function heldServer(messageId, receipts) {
    const checks = [];
    mocks.request.mockImplementation(async (url, options) => {
      if (SENT.test(url)) return { ok: true, delivered: false, status: "queued", messageId, waitingFor: "workspace-preparation" };
      if (url.endsWith(`/deliveries/${messageId}/inspect`)) {
        checks.push(url);
        const next = receipts.length > 1 ? receipts.shift() : receipts[0];
        if (next instanceof Error) throw next;
        return typeof next === "function" ? next(options) : next;
      }
      return { ok: true };
    });
    return checks;
  }
  const sends = () => mocks.request.mock.calls.filter(([url]) => SENT.test(url));

  it("stays pending, saying it waits for the workspace preparation, until its delivery check says it arrived", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const checks = heldServer("held-1", [
      { status: "pending", messageId: "held-1", waitingFor: "workspace-preparation" },
      { status: "pending", messageId: "held-1", waitingFor: "assistant" },
      { status: "accepted", messageId: "held-1" }
    ]);
    const sending = runtime.send({ message: "Fix the login page" }, { messageId: "held-1" });
    await settle(() => runtime.delivery.find("held-1")?.waiting === "Waiting for the workspace preparation to finish");
    expect(runtime.delivery.find("held-1").status).toBe("pending");
    await settle(() => runtime.delivery.find("held-1")?.waiting === "Waiting for the assistant to start");
    expect(runtime.delivery.find("held-1").status).toBe("pending");
    await settle(() => ended(runtime, "held-1"));
    expect(await sending).toMatchObject({ ok: true });
    expect(runtime.delivery.find("held-1")?.status).toBe("accepted");
    expect(checks.length).toBe(3);
    expect(sends()).toHaveLength(1);
  });

  it("ends as not sent, with the server's refusal and code, when its held delivery was refused", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    heldServer("held-2", [{ status: "not-sent", messageId: "held-2", code: "vibe64_assistant_routing_request_unresolved",
      error: "Resolve or cancel the pending request before sending another." }]);
    const refused = expect(runtime.send({ message: "Add a footer" }, { messageId: "held-2" }))
      .rejects.toMatchObject({ code: "vibe64_assistant_routing_request_unresolved" });
    await settle(() => ended(runtime, "held-2"));
    await refused;
    expect(runtime.delivery.find("held-2")).toMatchObject({ status: "failed",
      error: "Resolve or cancel the pending request before sending another." });
    expect(sends()).toHaveLength(1);
  });

  it("is accepted by its transcript receipt and then stops checking", async () => {
    // The clock moves past the receipt to the check that ends the following, and then well past the three-second step
    // a follower still running would check again at.
    const f = fixture(); const runtime = f.runtime.value;
    const checks = heldServer("held-3", [{ status: "pending", messageId: "held-3", waitingFor: "workspace-preparation" }]);
    const sending = runtime.send({ message: "Rename the page" }, { messageId: "held-3" });
    await settle(() => checks.length > 0);
    f.receipt(runtime.identity, { user: { messageId: "held-3", text: "Rename the page" } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await sending).toEqual({ ok: true, status: "accepted", messageId: "held-3" });
    const seen = checks.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(checks.length).toBeLessThanOrEqual(seen + 1);
  });

  it("says in plain words that delivery is unconfirmed when the editor no longer knows the held message", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    heldServer("held-4", [{ status: "unknown", messageId: "held-4" }]);
    const unconfirmed = expect(runtime.send({ message: "Check the footer" }, { messageId: "held-4" })).rejects.toThrow(/Retry checks first/u);
    await settle(() => ended(runtime, "held-4"));
    await unconfirmed;
    const message = runtime.delivery.find("held-4");
    expect(message.status).toBe("uncertain");
    expect(message.error).toMatch(/did not confirm it received this message/u);
    expect(message.error).not.toMatch(/status \d{3}/u);
  });

  it("follows a send whose answer the edge replaced with a 504, and accepts it once its delivery check says it arrived", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const edge = Object.assign(new Error("Request failed with status 504."), { status: 504, code: null,
      messageCode: "http.request.failedWithStatus", messageParams: { status: 504 } });
    const checks = [];
    mocks.request.mockImplementation(async (url) => {
      if (SENT.test(url)) throw edge;
      if (url.endsWith("/deliveries/edge-1/inspect")) {
        checks.push(url);
        return checks.length === 1 ? { status: "pending", messageId: "edge-1", waitingFor: "workspace-preparation" }
          : { status: "accepted", messageId: "edge-1" };
      }
      return { ok: true };
    });
    const sending = runtime.send({ message: "Fix the header" }, { messageId: "edge-1" });
    await settle(() => checks.length === 2);
    expect(await sending).toMatchObject({ ok: true });
    expect(runtime.delivery.find("edge-1")?.status).toBe("accepted");
    expect(sends()).toHaveLength(1);
  });

  // A reload while the server holds a message restores it from the page's storage. JSKIT restores an unsent
  // message as unconfirmed ("Message delivery is not confirmed."), which a held message is not: it is still on its
  // way, and must show what it waits for until its delivery check settles it.
  function reloadedWith(messages) {
    const saved = new Map([[`vibe64:chat-composer:v1:${JSON.stringify(["owner", "one", "s1"])}`,
      JSON.stringify({ draft: "", attachments: [], messages })]]);
    vi.stubGlobal("window", { sessionStorage: { getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, String(value)), removeItem: key => saved.delete(key) },
    location: new URL("http://vibe64.local/"), requestAnimationFrame: callback => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout });
  }
  const restored = (id, text) => ({ id, text, payload: { message: text }, status: "pending", createdAt: new Date().toISOString() });

  it("after a reload, a message the server still holds stays pending in words, never unconfirmed, until it arrives", async () => {
    reloadedWith([restored("held-r1", "Fix the login page")]);
    try {
      // The fixture answers every request plainly; the server's delivery check is set right after it, before the
      // recovery's first check, which waits for the clock.
      const f = fixture(); const runtime = f.runtime.value;
      const checks = heldServer("held-r1", [
        { status: "pending", messageId: "held-r1", waitingFor: "workspace-preparation" },
        { status: "pending", messageId: "held-r1", waitingFor: "workspace-preparation" },
        { status: "accepted", messageId: "held-r1" }
      ]);
      const statuses = [runtime.delivery.find("held-r1")?.status];
      watch(() => runtime.delivery.find("held-r1")?.status, status => statuses.push(status), { flush: "sync" });
      await settle(() => runtime.delivery.find("held-r1")?.waiting === "Waiting for the workspace preparation to finish");
      expect(runtime.delivery.find("held-r1").status).toBe("pending");
      await settle(() => ended(runtime, "held-r1"));
      expect(runtime.delivery.find("held-r1").status).toBe("accepted");
      expect(statuses.filter(status => status === "uncertain")).toEqual([]);
      expect(checks.length).toBe(3);
      expect(sends()).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("after a reload, a message the server knows nothing of ends unconfirmed in words, and one it refused ends not sent", async () => {
    reloadedWith([restored("lost-r1", "Fix the footer"), restored("refused-r1", "Fix the header")]);
    try {
      const f = fixture(); const runtime = f.runtime.value;
      mocks.request.mockImplementation(async (url) => {
        if (url.endsWith("/deliveries/lost-r1/inspect")) return { status: "unknown", messageId: "lost-r1" };
        if (url.endsWith("/deliveries/refused-r1/inspect")) return { status: "not-sent", messageId: "refused-r1",
          code: "vibe64_agent_message_server_restarting", error: "Vibe64 restarted before this message reached the assistant. Send it again." };
        return { ok: true };
      });
      await settle(() => ended(runtime, "refused-r1"));
      expect(runtime.delivery.find("refused-r1")).toMatchObject({ status: "failed",
        error: "Vibe64 restarted before this message reached the assistant. Send it again." });
      await settle(() => ended(runtime, "lost-r1"));
      expect(runtime.delivery.find("lost-r1").status).toBe("uncertain");
      expect(runtime.delivery.find("lost-r1").error).toMatch(/did not confirm it received this message/u);
      expect(sends()).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("never shows the edge's status code for a lost answer it cannot confirm", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const edge = Object.assign(new Error("Request failed with status 504."), { status: 504, code: null,
      messageCode: "http.request.failedWithStatus", messageParams: { status: 504 } });
    mocks.request.mockImplementation(async (url) => {
      if (SENT.test(url)) throw edge;
      if (url.endsWith("/deliveries/edge-2/inspect")) throw edge;
      return { ok: true };
    });
    const sending = runtime.send({ message: "Fix the footer" }, { messageId: "edge-2" }).catch(() => false);
    await settle(() => ended(runtime, "edge-2"));
    await sending;
    const message = runtime.delivery.find("edge-2");
    expect(message.status).toBe("uncertain");
    expect(message.error).not.toMatch(/status \d{3}/u);
    expect(message.error).toMatch(/lost contact with the editor/u);
    expect(sends()).toHaveLength(1);
  });

  // 26 Dec 2026: a pass's Run dialog stayed open, its Run pending, for about ten seconds after the server took the
  // pass, while the page followed the held message until the assistant's turn started. A send that asks for it answers
  // once the server holds the message; the chat still shows it pending and follows its delivery to the end.
  it("answers a send that asks for it as soon as the server holds the message, and the chat follows its delivery on", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    const sent = [];
    let arrived = false;
    mocks.request.mockImplementation(async (url, { body }) => {
      if (SENT.test(url)) {
        sent.push(body.messageId);
        return { ok: true, delivered: false, status: "queued", messageId: body.messageId, waitingFor: "assistant" };
      }
      if (/\/deliveries\/[^/]+\/inspect$/u.test(url)) {
        return arrived ? { status: "accepted", messageId: sent[0] } : { status: "pending", messageId: sent[0], waitingFor: "assistant" };
      }
      return { ok: true };
    });
    let answer = null;
    void runtime.sendAgentMessage({ message: "Quality pass the whole app.", genesisTask: "quality-pass",
      passRun: "whole", submissionKind: "send" }, { resolveWhenHeld: true }).then((value) => { answer = value; });
    await vi.waitFor(() => expect(answer).not.toBeNull(), { timeout: 1_000 });
    expect(answer).toMatchObject({ ok: true, status: "queued", messageId: sent[0] });
    expect(sent).toHaveLength(1);
    expect(runtime.delivery.find(sent[0])).toMatchObject({ status: "pending", waiting: "Waiting for the assistant to start" });
    arrived = true;
    await settle(() => ended(runtime, sent[0]));
    expect(runtime.delivery.find(sent[0])?.status).toBe("accepted");
    expect(sends()).toHaveLength(1);
  });

  it("still refuses a send that asks to be answered when held, with the server's refusal, when the server refuses it at once", async () => {
    const f = fixture(); const runtime = f.runtime.value;
    mocks.request.mockImplementation(async (url) => (SENT.test(url)
      ? { ok: false, code: "vibe64_pass_unavailable", error: "Quality pass can't run in this project." } : { ok: true }));
    await expect(runtime.sendAgentMessage({ message: "Quality pass the whole app.", genesisTask: "quality-pass",
      passRun: "whole", submissionKind: "send" }, { resolveWhenHeld: true }))
      .rejects.toMatchObject({ message: "Quality pass can't run in this project." });
    expect(sends()).toHaveLength(1);
  });
});
