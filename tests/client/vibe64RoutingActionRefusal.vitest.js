import { computed, createRenderer, createSSRApp, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import NextStep from "../../src/components/studio/vibe64-session/Vibe64NextStep.vue";

// Main chat's workflow actions as the person presses them above its composer: the chat's own setup, with the
// composer's other parts stubbed, and its next step rendered from what the chat passes it. The shell's error runtime,
// which shows the snackbar, is the app's, as the shell provides it.
const feedback = { report: vi.fn(() => ({})), dismiss: vi.fn() };
// The app's HTTP client, as the chat's Retry of an ended Master pass's record posts through it.
const httpRequest = vi.hoisted(() => vi.fn());
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: httpRequest }) }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({
  AssistantQuestionInputs: { render: () => null }, AssistantComposerSupport: { render: () => null }
}));
vi.mock("../../src/composables/useVibe64MainChatPromptHints.js", () => ({ useVibe64MainChatPromptHints: () => ({}) }));
vi.mock("../../src/composables/useVibe64Passes.js", async (importOriginal) => ({ ...await importOriginal(),
  useVibe64Passes: () => ({ recommendation: { value: null } }) }));
vi.mock("../../src/composables/useVibe64SessionTypingPresence.js", () => ({
  useVibe64SessionTypingPresence: () => ({ blur() {}, noteInputActivity() {}, submit() {}, typingLabel: { value: "" } })
}));
for (const child of ["Vibe64AgentPlanUsage", "Vibe64WorkPlan", "Vibe64ChatModeControls", "Vibe64SessionAssistantMenu",
  "Vibe64StarredMenu", "Vibe64PassesMenu", "Vibe64PassSuggestion", "Vibe64AutopilotPromptTextarea",
  "Vibe64ConversationLog", "Vibe64ComposerDelivery", "Vibe64MainChatApprovals", "Vibe64TemporaryAiWorkspace"]) {
  vi.doMock(`../../src/components/studio/vibe64-session/${child}.vue`, () => ({ default: { render: () => null } }));
}

// The refusal the owner's action met on 28 Nov 2026, with a plan at item 9 of 14.
const REFUSAL = "The selected AI connection changed. Cancel this request and send it again.";
// A Senior chat's plan step whose delivery was left unconfirmed: its one action is Check delivery (a request never
// waits for a Continue, 10 Dec 2026).
const unconfirmed = { messageId: "plan-request", status: "complete", stage: "implementation", workflow: true, delivery: "uncertain",
  resolvedMode: "senior", followup: { messageId: "plan-followup" }, attemptedMessageId: "plan-followup", input: { message: "Implement the plan." } };

let app;
afterEach(() => { app?.unmount(); app = null; feedback.report.mockClear(); feedback.dismiss.mockClear(); });

async function mountChat(extra = {}) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  // The session as each read returns it: the saved request travels as text, so every read brings a new object.
  const props = reactive({
    active: true,
    session: { sessionId: "shop-session", metadata: { assistant_routing_request: JSON.stringify(unconfirmed) } },
    conversationRuntime: { continueWorkflow: vi.fn() },
    sendAgentMessage: vi.fn(),
    interruptAgentTurn: vi.fn(async () => true)
  });
  // The view's other parts as an idle chat has them: no turn, nothing being sent.
  const parts = { props, routingRequest: computed(() => assistantRoutingRequestForDisplay(props.session?.metadata)),
    numberedQuestions: ref([]), ...extra };
  const view = new Proxy(parts, { get: (values, key) => key in values ? values[key] : (values[key] = ref(undefined)) });
  const chat = ref();
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h({ ...Chat, render: () => null }, { view, ref: chat }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, feedback);
  app.mount({});
  const state = () => chat.value.$.setupState;
  return {
    props, state,
    // The read the chat makes after each workflow action, or a request-status event's: by default the same request.
    async read(request = view.routingRequest.value) {
      props.session = { ...props.session, metadata: { ...props.session.metadata, assistant_routing_request: JSON.stringify(request) } };
      await nextTick();
    },
    // The next step above the composer, as the chat renders it now.
    notice: () => renderToString(createSSRApp(NextStep, { step: state().nextStep, request: view.routingRequest.value,
      actionError: state().routingActionError }).use(createVuetify()))
  };
}

it("keeps a refused Check delivery readable after the read that follows it, and reports it in the snackbar", async () => {
  // Seen on 28 Nov 2026: the refusal showed right of Details for a fraction of a second, then the bar was as before.
  const chat = await mountChat();
  chat.props.conversationRuntime.continueWorkflow.mockRejectedValueOnce(new Error(REFUSAL));
  expect(await chat.state().sendRoutingAction("check")).toBe(false);
  expect(chat.state().routingActionError).toBe(REFUSAL);
  // The refresh continueWorkflow starts, then a request-status event, each bring the same request back.
  await chat.read();
  await chat.read();
  expect(chat.state().routingActionError).toBe(REFUSAL);
  const html = await chat.notice();
  expect(html).toMatch(/>\s*Check delivery\s*</u);
  expect(html).toMatch(new RegExp(`role="alert"[^>]*>${REFUSAL.replaceAll(".", "\\.")}</p>`, "u"));
  // A refused command also goes through the shell's action feedback, as the app's other refused commands do.
  expect(feedback.report).toHaveBeenCalledWith(expect.objectContaining({
    message: REFUSAL, intent: "action-feedback", severity: "error", channel: "snackbar"
  }));
});

it("keeps a refused Implement plan readable the same way", async () => {
  const chat = await mountChat();
  await chat.read({ ...unconfirmed, stage: "planning", delivery: "accepted", attemptedMessageId: undefined, workPlan: { status: "active", revision: "saved-plan" } });
  chat.props.sendAgentMessage.mockResolvedValueOnce({ ok: false, error: "The saved plan changed. View the plan and implement it again." });
  expect(await chat.state().sendRoutingAction("implement")).toBe(false);
  await chat.read();
  expect(chat.state().routingActionError).toBe("The saved plan changed. View the plan and implement it again.");
  expect(feedback.report).toHaveBeenCalledTimes(1);
});

it("clears a refusal when the person acts again or the request really moves on", async () => {
  const chat = await mountChat();
  chat.props.conversationRuntime.continueWorkflow.mockRejectedValueOnce(new Error(REFUSAL));
  await chat.state().sendRoutingAction("check");
  // Pressing Check delivery again clears it while the new attempt is sent.
  let finish;
  chat.props.conversationRuntime.continueWorkflow.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const again = chat.state().sendRoutingAction("check");
  expect(chat.state().routingActionSending).toBe("check");
  expect(chat.state().routingActionError).toBe("");
  finish({ ok: true });
  expect(await again).toEqual({ ok: true });
  // Refused, then the request starts working: the refusal no longer describes the bar.
  chat.props.conversationRuntime.continueWorkflow.mockRejectedValueOnce(new Error(REFUSAL));
  await chat.state().sendRoutingAction("check");
  expect(chat.state().routingActionError).toBe(REFUSAL);
  await chat.read({ ...unconfirmed, status: "working", delivery: "accepted" });
  expect(chat.state().routingActionError).toBe("");
  // Refused, then another request replaces this one.
  chat.props.conversationRuntime.continueWorkflow.mockRejectedValueOnce(new Error(REFUSAL));
  await chat.state().sendRoutingAction("check");
  await chat.read({ ...unconfirmed, messageId: "next-request" });
  expect(chat.state().routingActionError).toBe("");
});

it("the next step's Stop is the composer's own Stop while an answer runs, else the same stop of the background work; refused, it says so beside it", async () => {
  // The composer's Stop, as the view gives it to the message box (its stop event) and to the next step.
  let stopped;
  const requestAgentInterrupt = vi.fn(() => new Promise((resolve) => { stopped = resolve; }));
  const agentStopEnabled = ref(true);
  const chat = await mountChat({ requestAgentInterrupt, agentStopEnabled, agentActive: ref(true) });
  const pressed = chat.state().pressNextStepSecondary("stop");
  expect(requestAgentInterrupt).toHaveBeenCalledTimes(1);
  expect(chat.props.interruptAgentTurn).not.toHaveBeenCalled();
  // Stopping… until it settles.
  expect(chat.state().nextStepStopping).toBe(true);
  stopped(true);
  await pressed;
  expect(chat.state().nextStepStopping).toBe(false);
  expect(chat.state().routingActionError).toBe("");
  // With no answer running (the plan's full test suite in the background), the stop the running card's Stop has always used.
  agentStopEnabled.value = false;
  await chat.state().pressNextStepSecondary("stop");
  expect(chat.props.interruptAgentTurn).toHaveBeenCalledWith({ reason: "skip-review" });
  expect(requestAgentInterrupt).toHaveBeenCalledTimes(1);
  // Refused: the reason beside it, and in the snackbar as the card's other refused actions are.
  chat.props.interruptAgentTurn.mockResolvedValueOnce(false);
  await chat.state().pressNextStepSecondary("stop");
  expect(chat.state().routingActionError).toBe("It did not stop. Try Stop again.");
  expect(feedback.report).toHaveBeenCalledWith(expect.objectContaining({ message: "It did not stop. Try Stop again.", channel: "snackbar" }));
});

it("Retry of an ended Master pass's record posts to the session's route, and a refusal shows beside the chat", async () => {
  const chat = await mountChat({ sessionId: ref("shop-session") });
  chat.props.sessionsApiPath = "/api/vibe64/sessions";
  httpRequest.mockResolvedValueOnce({ ok: true, recorded: ["review"] });
  await chat.state().retryMasterPassRecord();
  expect(httpRequest).toHaveBeenLastCalledWith("/api/vibe64/sessions/shop-session/master-pass/record-retry", { method: "POST", body: {} });
  expect(chat.state().routingActionError).toBe("");
  httpRequest.mockResolvedValueOnce({ ok: false, error: "The Master pass's record is being made now." });
  await chat.state().retryMasterPassRecord();
  expect(chat.state().routingActionError).toBe("The Master pass's record is being made now.");
  expect(feedback.report).toHaveBeenCalledWith(expect.objectContaining({ message: "The Master pass's record is being made now.", severity: "error" }));
});
