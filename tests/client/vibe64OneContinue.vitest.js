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
// The open plan as the owner's was on 29 Nov 2026: Senior had reviewed it, and none of its nine passes had run.
const NINE = ["Review", "Security pass", "Data pass", "Quality pass", "UX pass", "Speed pass", "UI pass", "Identity pass", "Deslop"];
const planAt = (done) => ({ title: "Threads report", atPasses: true,
  passes: NINE.map((title, index) => ({ id: title, title, done: index < done, state: index < done ? "done" : "" })) });
const REVIEW_STEP = { step: "pass", item: 1, items: 9, title: "Review", scope: "deep" };
// The owner's request: its Review pass stopped when Claude signed out, and waits for Continue now Claude is back.
const OWNER = { messageId: "plan-request", status: "waiting", stage: "pass", workflow: true, delivery: "pending",
  resolvedMode: "senior", pass: { id: "review", title: "Review", scope: "deep" }, input: { message: "Run the plan's passes." },
  followup: { messageId: "review-resume", message: "Continue the Review pass.", displayMessage: "Review" },
  interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "review-resume" }],
  error: "The AI account needs signing in again: Claude isn't connected." };
// A Senior review owed once the answer running now ends, which another session's message started.
const OWED = { messageId: "plan-request", status: "waiting", stage: "review", workflow: true, delivery: "pending",
  resolvedMode: "senior", input: { message: "Implement the plan." },
  followup: { messageId: "senior-review", message: "Senior review of the plan: check every item.", displayMessage: "Senior review", owed: true } };
const ROUTING = { mode: "senior", afterPlan: ["review", "security-pass"], afterPlanDeep: [], autoSave: false };

afterEach(() => { mocks.chat = null; feedback.report.mockClear(); });

/** The chat in one state, rendered once; `chat` is its setup state, for pressing what it offers. */
async function renderChat({ request = null, plan = planAt(0), step = REVIEW_STEP, running = false, goal = null, routing = ROUTING } = {}) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  mocks.passes = { plan: ref(plan), planProgress: computed(() => {
    const listed = plan?.passes || [];
    const done = listed.filter((pass) => pass.done).length;
    return { done, total: listed.length, left: listed.length - done };
  }), recommendation: ref(null), starting: ref(""), error: ref(""), passes: ref([]), unavailable: ref(""),
  planAction: vi.fn(async () => true) };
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

it("shows one Continue for the owner's waiting Review pass, never the plan's passes beside it, and the hints wait", async () => {
  // Seen on 29 Nov 2026: "Continue the passes" on the strip and "Continue (9 passes left)" on the bar under it, for
  // the same waiting Review pass.
  const { html, buttons } = await renderChat({ request: OWNER });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).not.toContain("passes left");
  expect(html).toContain("Review (deep) stopped at");
  expect(html).toContain("Next: Review (deep), then 8 more passes · 0 of 9 done");
  // Its secondary action stops it starting by itself; the message box offers Send, as nothing runs.
  expect(buttons.filter((label) => label === "Stop")).toHaveLength(1);
  // The prompt hints wait while the step asks for an action, so nothing sits between the conversation and it.
  expect(mocks.hints.held?.value).toBe(true);
});

it("continues the waiting request with that Continue, and never sends the plan's passes a new Continue", async () => {
  const { props, chat, passes } = await renderChat({ request: OWNER });
  expect(chat.nextStep.primary.kind).toBe("continue");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(props.conversationRuntime.continueWorkflow).toHaveBeenCalledOnce();
  expect(props.conversationRuntime.continueWorkflow.mock.calls[0][0].messageId).toBe("plan-request");
  expect(passes.planAction).not.toHaveBeenCalled();
  expect(props.sendAgentMessage).not.toHaveBeenCalled();
  // With nothing waiting, the same one Continue starts the plan's next pass.
  const idle = await renderChat();
  expect(continues(idle.buttons)).toEqual(["Continue"]);
  expect(idle.html).toContain("Plan: 0 of 9 passes done");
  await idle.chat.sendRoutingAction(idle.chat.nextStep.primary.kind);
  expect(idle.passes.planAction).toHaveBeenCalledWith("continue");
  expect(idle.props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
});

it("shows one Stop while a step is owed: the message box's, with Don't start it for the step", async () => {
  const { html, buttons, props, chat } = await renderChat({ request: OWED, running: true, plan: planAt(0), step: { step: "review" } });
  expect(buttons.filter((label) => label === "Stop")).toHaveLength(1);
  expect(buttons).toContain("Don't start it");
  expect(continues(buttons)).toEqual([]);
  expect(html).toContain("Next: Senior review, when this answer ends");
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

it("offers the plan's Continue when Senior's review of it is next and nothing runs or waits, which starts that review; a review the person stopped keeps its own", async () => {
  // The owner, 29 Nov 2026: "I realise that it should start automatically but I still think we need a 'start' button
  // there -- what if the user stops it?"
  const ready = { step: "review", pass: { title: "Review", scope: "the plan's changes", item: 1, items: 9 } };
  const built = { ...planAt(0), atPasses: false };
  const { html, buttons, props, chat, passes } = await renderChat({ plan: built, step: ready });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toContain("Plan: ready for Senior review and Review pass");
  expect(html).toContain("Continue starts it.");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(passes.planAction).toHaveBeenCalledWith("continue");
  expect(props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
  // A plan without passes has no Passes view: its review alone is next, with the same Continue.
  const alone = await renderChat({ plan: null, step: { step: "review" } });
  expect(continues(alone.buttons)).toEqual(["Continue"]);
  expect(alone.html).toContain("Plan: ready for Senior review");
  expect(alone.html).toContain("Continue starts it.");
  // The person's Stop of that review: the review's own Continue carries it on.
  const stoppedReview = { messageId: "plan-request", status: "waiting", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", planReview: true, stopped: true, error: "Paused at your request.", followup: null,
    input: { message: "Continue the plan's passes." } };
  const stopped = await renderChat({ request: stoppedReview, plan: built, step: ready });
  expect(continues(stopped.buttons)).toEqual(["Continue"]);
  expect(stopped.html).toContain("Senior review and Review pass paused");
  await stopped.chat.sendRoutingAction(stopped.chat.nextStep.primary.kind);
  expect(stopped.props.conversationRuntime.continueWorkflow).toHaveBeenCalledOnce();
  expect(stopped.passes.planAction).not.toHaveBeenCalled();
  // A Custom chat reviews no plan: its line asks for Senior's, with no Continue.
  const override = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
    modelId: "gpt-6-astra", variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };
  const custom = await renderChat({ plan: built, step: ready, routing: { ...ROUTING, mode: "custom", override } });
  expect(continues(custom.buttons)).toEqual([]);
  expect(custom.html).toContain("Plan: ready for Senior review and Review pass, ask Senior to start it");
});
