import { computed, createSSRApp, h, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";

// Main chat's composer region as the person sees it: everything between the conversation and the message box, and the
// message box's own Stop. The chat's own template renders, with the parts that hold no workflow control stubbed, so a
// control drawn by any of its children counts. The chat's setup state is read before it renders (created), where the
// open plan's step is put as its plan viewer would give it.
const mocks = vi.hoisted(() => ({ passes: null, hints: null, step: null, chat: null }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({
  AssistantQuestionInputs: { render: () => null }, AssistantComposerSupport: { render: () => null }
}));
vi.mock("../../src/composables/useVibe64MainChatPromptHints.js", async () => {
  const { ref: vueRef } = await import("vue");
  return { useVibe64MainChatPromptHints: (_view, options) => {
    mocks.hints = options;
    return new Proxy({}, { get: (values, key) => (values[key] ??= vueRef(undefined)) });
  } };
});
vi.mock("../../src/composables/useVibe64Passes.js", async (importOriginal) => ({
  ...await importOriginal(), useVibe64Passes: () => mocks.passes
}));
vi.mock("../../src/composables/useVibe64SessionTypingPresence.js", () => ({
  useVibe64SessionTypingPresence: () => ({ blur() {}, noteInputActivity() {}, submit() {}, typingLabel: { value: "" } })
}));
for (const child of ["Vibe64AgentPlanUsage", "Vibe64WorkPlan", "Vibe64ChatModeControls", "Vibe64SessionAssistantMenu",
  "Vibe64StarredMenu", "Vibe64PassesMenu", "Vibe64PassSuggestion", "Vibe64MainChatApprovals", "Vibe64TemporaryAiWorkspace"]) {
  vi.doMock(`../../src/components/studio/vibe64-session/${child}.vue`, () => ({ default: { render: () => null } }));
}
// The conversation log draws only the composer it is given; the message box draws its footer, where Send or Stop is.
vi.doMock("../../src/components/studio/vibe64-session/Vibe64ConversationLog.vue", () => ({ default: {
  setup: (_props, { slots }) => () => h("div", slots.composer?.({ composerBlocked: false, setVoiceFeedbackTarget() {} }))
} }));
vi.doMock("../../src/components/studio/vibe64-session/Vibe64AutopilotPromptTextarea.vue", () => ({ default: {
  setup: (_props, { slots }) => () => h("div", slots.footer?.({ attachmentState: { canSubmit: true, canAddFiles: true } }))
} }));
vi.doMock("../../src/components/studio/vibe64-session/Vibe64ComposerDelivery.vue", () => ({ default: {
  props: { stopVisible: Boolean },
  setup: (props) => () => h("button", props.stopVisible ? "Stop" : "Send")
} }));

const feedback = { report: vi.fn(() => ({})), dismiss: vi.fn() };
// A plan with 2 of 6 items built and item 3 next, and the same plan built, its Review and Deslop next.
const BUILDING = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: "Threads report" }], blocked: [], waiting: [] };
const BUILT = { step: "review" };
// The owner's request: item 3 stopped when Claude signed out, and waits for Continue now Claude is back.
const OWNER = { messageId: "plan-request", status: "waiting", stage: "implementation", workflow: true, delivery: "pending",
  resolvedMode: "junior", planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "item-resume", message: "Continue the plan.", displayMessage: "Continue" },
  interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "item-resume" }],
  error: "The AI account needs signing in again: Claude isn't connected." };
// The plan's Review and Deslop, owed once a planned restart's window ends.
const OWED = { messageId: "plan-request", status: "waiting", stage: "review", workflow: true, delivery: "pending",
  resolvedMode: "senior", planReview: true, planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "plan-review", message: "Review and Deslop the plan.", displayMessage: "Review and Deslop", owed: true } };
const ROUTING = { mode: "senior", autoSave: false };

afterEach(() => { mocks.chat = null; feedback.report.mockClear(); });

/** The chat in one state, rendered once; `chat` is its setup state, for pressing what it offers. */
async function renderChat({ request = null, step = BUILDING, running = false, goal = null, routing = ROUTING } = {}) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  mocks.passes = { recommendation: ref(null), starting: ref(""), error: ref(""), passes: ref([]), unavailable: ref(""),
    markDone: ref({}), planContinue: vi.fn(async () => true) };
  const props = reactive({
    active: true,
    session: { sessionId: "shop-session", metadata: { assistant_routing: JSON.stringify(routing),
      ...(request ? { assistant_routing_request: JSON.stringify(request) } : {}) } },
    conversationRuntime: { continueWorkflow: vi.fn(async () => ({ ok: true })), changeGoal: vi.fn(async () => ({ ok: true })),
      goalState: ref({ goal }) },
    sendAgentMessage: vi.fn(async () => ({ ok: true })),
    interruptAgentTurn: vi.fn(async () => true)
  });
  const parts = { props, routingRequest: computed(() => assistantRoutingRequestForDisplay(props.session?.metadata)),
    agentActive: ref(running), agentStopVisible: ref(running), agentStopEnabled: ref(running), agentObservationLost: ref(false),
    assistantAccountUnavailable: ref(false), conversationLogVisible: ref(true), approvalMode: ref(false), chatTurns: ref([]),
    composerDraft: ref(""), composerSending: ref(false), numberedQuestions: ref([]), answerChoices: ref([]),
    numberedQuestionSelectItems: ref([]), composerAttachments: ref([]), previewAttachmentState: ref({}),
    mainChatApprovals: reactive({ entries: [] }) };
  const view = new Proxy(parts, { get: (values, key) => key in values ? values[key] : (values[key] = ref(undefined)) });
  const app = createSSRApp({ render: () => h(Chat, { view }) });
  app.mixin({ created() {
    if (this.$.type !== Chat) return;
    mocks.chat = this.$.setupState;
    mocks.chat.workPlanViewer = { step, freshness: null, showPlan: vi.fn() };
  } });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, feedback);
  app.use(createVuetify({ ssr: true }));
  const html = await renderToString(app);
  const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gu)]
    .map(([, inner]) => inner.replace(/<[^>]+>/gu, "").replace(/&#39;/gu, "'").replace(/&amp;/gu, "&").replace(/\s+/gu, " ").trim());
  return { html, buttons, props, chat: mocks.chat, passes: mocks.passes };
}

const continues = (buttons) => buttons.filter((label) => /^Continue\b/u.test(label));

it("shows one Continue for the owner's waiting plan item, and the hints wait", async () => {
  // Seen on 29 Nov 2026: two Continues, on the strip and on the bar under it, for the same waiting step.
  const { html, buttons } = await renderChat({ request: OWNER });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toMatch(/Stopped at \d\d:\d\d: 2 of 6 built, 0 tested · Threads report/u);
  // Its secondary action stops it starting by itself; the message box offers Send, as nothing runs.
  expect(buttons.filter((label) => label === "Stop")).toHaveLength(1);
  // The prompt hints wait while the step asks for an action, so nothing sits between the conversation and it.
  expect(mocks.hints.held?.value).toBe(true);
});

it("continues the waiting request with that Continue; with nothing waiting at a built plan, the same Continue starts its Review and Deslop", async () => {
  const { props, chat, passes } = await renderChat({ request: OWNER });
  expect(chat.nextStep.primary.kind).toBe("continue");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(props.conversationRuntime.continueWorkflow).toHaveBeenCalledOnce();
  expect(props.conversationRuntime.continueWorkflow.mock.calls[0][0].messageId).toBe("plan-request");
  expect(passes.planContinue).not.toHaveBeenCalled();
  expect(props.sendAgentMessage).not.toHaveBeenCalled();
  const idle = await renderChat({ step: BUILT });
  expect(continues(idle.buttons)).toEqual(["Continue"]);
  await idle.chat.sendRoutingAction(idle.chat.nextStep.primary.kind);
  expect(idle.passes.planContinue).toHaveBeenCalledOnce();
  expect(idle.props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
  // An unfinished plan with nothing waiting offers no Continue: nothing starts at a turn's end, and nothing here.
  expect(continues((await renderChat()).buttons)).toEqual([]);
});

it("shows one Stop while a step waits for a restart: the message box's, with Don't start it for the step", async () => {
  const { html, buttons, props, chat } = await renderChat({ request: OWED, running: true, step: BUILT });
  expect(buttons.filter((label) => label === "Stop")).toHaveLength(1);
  expect(buttons).toContain("Don't start it");
  expect(continues(buttons)).toEqual([]);
  expect(html).toContain("After the restart: Review and Deslop");
  // Don't start it stops only the owed step; the message box's Stop stops the answer, and the step with it.
  await chat.pressNextStepSecondary("skip");
  expect(props.interruptAgentTurn).toHaveBeenCalledWith({ reason: "cancel-routing" });
});

it("offers a paused goal's Continue in the same place, once", async () => {
  const { html, buttons, props, chat } = await renderChat({ plan: null, step: null,
    goal: { status: "paused", objective: "Ship the threads report" } });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toContain("Goal paused");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(props.conversationRuntime.changeGoal).toHaveBeenCalledWith("resume");
});

it("offers the plan's Continue when its Review and Deslop is next and nothing runs or waits, which starts it; one the person stopped keeps its own", async () => {
  // The owner, 29 Nov 2026: "I realise that it should start automatically but I still think we need a 'start' button
  // there -- what if the user stops it?"
  const { html, buttons, props, chat, passes } = await renderChat({ step: BUILT });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toContain("Plan built: ready for Review and Deslop");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(passes.planContinue).toHaveBeenCalledOnce();
  expect(props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
  // The person's Stop of it: its own Continue carries it on.
  const stoppedReview = { messageId: "plan-request", status: "waiting", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", planReview: true, planInvolved: true, stopped: true, error: "Paused at your request.", followup: null,
    input: { message: "Implement the plan." } };
  const stopped = await renderChat({ request: stoppedReview, step: BUILT });
  expect(continues(stopped.buttons)).toEqual(["Continue"]);
  expect(stopped.html).toContain("Paused: Review and Deslop");
  await stopped.chat.sendRoutingAction(stopped.chat.nextStep.primary.kind);
  expect(stopped.props.conversationRuntime.continueWorkflow).toHaveBeenCalledOnce();
  expect(stopped.passes.planContinue).not.toHaveBeenCalled();
  // A Custom chat's Continue starts it too, on the chat's own model (the server resolves the mode); Fix it with AI never.
  const override = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
    modelId: "gpt-6-astra", variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };
  const custom = await renderChat({ step: BUILT, routing: { ...ROUTING, mode: "custom", override } });
  expect(continues(custom.buttons)).toEqual(["Continue"]);
  const fix = await renderChat({ step: BUILT, routing: { ...ROUTING, mode: "fix" } });
  expect(continues(fix.buttons)).toEqual([]);
});
