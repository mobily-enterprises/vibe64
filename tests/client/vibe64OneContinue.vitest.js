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
// A plan with 2 of 6 items built and item 3 next, and the same plan built, as an older editor saved it.
const BUILDING = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: "Threads report" }], blocked: [], waiting: [] };
const BUILT = { step: "review" };
// The owner's request: item 3 stopped when Claude signed out. A request runs or ends (10 Dec 2026): it ended, and the
// plan stopped in its own record, which only Retry carries on.
const OWNER = { messageId: "plan-request", status: "complete", stage: "implementation", workflow: true, delivery: "pending",
  resolvedMode: "junior", planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "item-resume", message: "Continue the plan.", displayMessage: "Continue" },
  interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "item-resume" }],
  error: "The AI account needs signing in again: Claude isn't connected." };
const SIGNED_OUT = { ...BUILDING, planState: { state: "stopped", at: "2026-11-29T13:32:00.000Z", stopped: { reason: "interrupted",
  summary: "the AI account is signed out", message: "Sign in to it again in AI Accounts, then choose Retry.", stoppedIn: "building" } } };
// The plan's Review and Deslop owed once a planned restart's window ends.
const OWED = { messageId: "plan-request", status: "complete", stage: "review", workflow: true, delivery: "pending",
  resolvedMode: "senior", planReview: true, planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "plan-review", message: "Review and Deslop the plan.", displayMessage: "Review and Deslop", owed: true } };
const ROUTING = { mode: "senior", autoSave: false };

afterEach(() => { mocks.chat = null; feedback.report.mockClear(); });

/** The chat in one state, rendered once; `chat` is its setup state, for pressing what it offers. */
async function renderChat({ request = null, step = BUILDING, running = false, goal = null, routing = ROUTING, purpose = "", revision = "" } = {}) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  mocks.passes = { recommendation: ref(null), starting: ref(""), error: ref(""), passes: ref([]), unavailable: ref(""),
    markDone: ref({}), planRetry: vi.fn(async () => true), planFix: vi.fn(async () => true) };
  const props = reactive({
    active: true,
    session: { sessionId: "shop-session", ...(purpose ? { purpose } : {}), metadata: { assistant_routing: JSON.stringify(routing),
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
    mocks.chat.workPlanViewer = { step, revision, freshness: null, showPlan: vi.fn() };
  } });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, feedback);
  app.use(createVuetify({ ssr: true }));
  const html = await renderToString(app);
  const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gu)]
    .map(([, inner]) => inner.replace(/<[^>]+>/gu, "").replace(/&#39;/gu, "'").replace(/&amp;/gu, "&").replace(/\s+/gu, " ").trim());
  return { html, buttons, props, chat: mocks.chat, passes: mocks.passes };
}

const continues = (buttons) => buttons.filter((label) => /^Continue\b/u.test(label));

it("shows the owner's plan item that stopped when its AI account signed out as the stopped plan, with one Retry, and the hints wait", async () => {
  // Seen on 29 Nov 2026: two Continues, on the strip and on the bar under it, for the same waiting step. The plan's own
  // record says it stopped: one Retry, no Continue.
  const { html, buttons } = await renderChat({ request: OWNER, step: SIGNED_OUT });
  expect(continues(buttons)).toEqual([]);
  expect(buttons.filter((label) => label === "Retry")).toHaveLength(1);
  expect(html).toContain("Plan stopped:");
  // Nothing runs: the message box offers Send, and nothing offers Stop.
  expect(buttons).not.toContain("Stop");
  // The prompt hints wait while the step asks for an action, so nothing sits between the conversation and it.
  expect(mocks.hints.held?.value).toBe(true);
});

// 12 Dec 2026: the AI engine stopped a plan; the person's "Continue!" started a turn that went on with the plan's work,
// while Retry stayed greyed out. A running turn that can carry the plan takes the press: Retry goes, as the plan's own
// action, and the server joins it to that turn.
it("a stopped plan's Retry can be pressed while the person's message's turn, which can carry the plan, runs", async () => {
  const answering = { messageId: "continue-1", status: "working", stage: "implementation", workflow: true, delivery: "accepted",
    mode: "senior", reviewsPlan: true, resolvedMode: "senior", turnId: "turn-2", input: { message: "Continue!" } };
  const { chat, passes } = await renderChat({ request: answering, step: SIGNED_OUT, running: true });
  expect(chat.nextStep.primary).toMatchObject({ kind: "retry", label: "Retry", enabled: true, waits: "" });
  await chat.sendRoutingAction("retry");
  expect(passes.planRetry).toHaveBeenCalledOnce();
  // A reply that may only answer can't carry it: Retry waits for that answer.
  const replying = await renderChat({ request: { ...answering, workflow: false, stage: null }, step: SIGNED_OUT, running: true });
  expect(replying.chat.nextStep.primary).toMatchObject({ kind: "retry", enabled: false, waits: "available when this answer ends" });
});

// whs2, 10 Dec 2026: a request outside a plan waited for a Continue that only brought the same answer. It ends now, saying
// why, and the person's next message goes on.
it("offers no Continue for a request outside a plan that ended early, and none while nothing waits", async () => {
  const { buttons, chat } = await renderChat({ request: { ...OWNER, planInvolved: false } });
  expect(continues(buttons)).toEqual([]);
  expect(chat.nextStep?.primary ?? null).toBe(null);
  // A plan with nothing waiting offers no Continue: nothing starts at a turn's end, and nothing here.
  expect(continues((await renderChat()).buttons)).toEqual([]);
  expect(continues((await renderChat({ step: BUILT })).buttons)).toEqual([]);
});

it("offers a paused goal's Continue in the same place, once", async () => {
  const { html, buttons, props, chat } = await renderChat({ plan: null, step: null,
    goal: { status: "paused", objective: "Ship the threads report" } });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toContain("Goal paused");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(props.conversationRuntime.changeGoal).toHaveBeenCalledWith("resume");
});


// The owner's simple plan machine (7 Dec 2026): Building, Checking, Done or Stopped, read from the plan's own state
// (step.planState). "A failure in the tests should stop things, with the correct message, and then the retry is up to
// the user."
const STOPPED = { ...BUILDING, planState: { state: "stopped", at: "2026-12-07T09:40:00.000Z", stopped: {
  reason: "check-failed", summary: "unit tests failed", stoppedIn: "checking", part: "unit tests",
  message: "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.",
  firstLines: ["✖ tests/threads.test.js", "  AssertionError: expected 2 to equal 3"], checkId: "c-1234",
  log: "vibe64-helper check follow c-1234" } } };
const plain = (html) => html.replace(/<[^>]+>/gu, " ").replaceAll("&#39;", "'").replace(/\s+/gu, " ");

it("shows a stopped plan's headline with Fix it and Retry, and nothing else; Fix it and Retry send the plan's own actions", async () => {
  const { html, buttons, props, chat, passes } = await renderChat({ step: STOPPED });
  expect(chat.nextStep.state).toBe("stopped");
  expect(plain(html)).toContain("Plan stopped: unit tests failed");
  // The failure's message, first lines and log stay in the plan's record, for the AI (8 Dec 2026).
  expect(plain(html)).not.toContain("The plan's final check stopped at its first failing part");
  expect(html).not.toContain("✖ tests/threads.test.js");
  expect(html).not.toContain("vibe64-helper check follow c-1234");
  // Its two actions, and the message box's Send: no Continue, no Stop, nothing behind More.
  expect(buttons.filter(Boolean)).toEqual(["Retry", "Fix it", "Send"]);
  expect(continues(buttons)).toEqual([]);
  // Fix it: the AI gets what stopped the plan and builds again. Retry: the plan goes back to where it stopped.
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(passes.planFix).toHaveBeenCalledOnce();
  await chat.pressNextStepSecondary(chat.nextStep.secondary.kind);
  expect(passes.planRetry).toHaveBeenCalledOnce();
  expect(props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
  expect(props.sendAgentMessage).not.toHaveBeenCalled();
  expect(props.interruptAgentTurn).not.toHaveBeenCalled();
  // Refused, the reason stays beside them.
  passes.planFix.mockResolvedValueOnce(false);
  passes.error.value = "The plan isn't stopped any more.";
  expect(await chat.sendRoutingAction("fix")).toBe(false);
  expect(chat.routingActionError).toBe("The plan isn't stopped any more.");
});

// 7 Dec 2026: a lesson's stopped plan, and one in Fix it with AI, offered no way on; one rule in every Main chat now.
it("offers a stopped plan's Fix it and Retry in a lesson too", async () => {
  const { buttons, chat } = await renderChat({ step: STOPPED, purpose: "learning" });
  expect(chat.nextStep.state).toBe("stopped");
  expect(buttons.filter(Boolean)).toEqual(["Retry", "Fix it", "Send"]);
});

// 7 Dec 2026: Implement plan after an ordinary reply read a request field the simple machine removed, and threw.
it("Implement plan after an ordinary reply sends the current plan's revision, from the plan viewer", async () => {
  const reply = { messageId: "reply-1", mode: "auto", status: "complete", delivery: "accepted", stage: null, workPlan: null,
    input: { message: "What does item 1 change?" } };
  const { props, chat } = await renderChat({ request: reply, step: { ...BUILDING, built: 0 }, routing: { mode: "auto", autoSave: false },
    revision: "plan-rev-7" });
  expect(chat.nextStep.primary.kind).toBe("implement");
  expect(await chat.sendRoutingAction("implement")).not.toBe(false);
  expect(props.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ planRevision: "plan-rev-7" }));
});

// E68, 8 Dec 2026: a typed "Fix it" went to the AI, which said typing doesn't press it. A message that is only the
// stopped plan's button's words presses the button, and nothing goes to the AI.
it("a message that is only a stopped plan's button's words presses that button instead of going to the AI", async () => {
  const { chat, props, passes } = await renderChat({ step: STOPPED });
  // While delivery is held (Main owns unsent speech), the typed words press nothing and the draft stays.
  chat.conversationView = { composerBlocked: true };
  chat.composerDraft = "Fix it";
  expect(await chat.sendComposerMessage()).toBe(false);
  expect(passes.planFix).not.toHaveBeenCalled();
  expect(chat.composerDraft).toBe("Fix it");
  chat.conversationView = { composerBlocked: false };
  await chat.sendComposerMessage();
  expect(passes.planFix).toHaveBeenCalledOnce();
  expect(props.sendAgentMessage).not.toHaveBeenCalled();
  expect(chat.composerDraft).toBe("");
  chat.composerDraft = "retry.";
  await chat.sendComposerMessage();
  expect(passes.planRetry).toHaveBeenCalledOnce();
  const paused = await renderChat({ step: { ...BUILDING, planState: { state: "stopped", at: "2026-12-07T09:40:00.000Z", stopped: {
    reason: "message", summary: "you sent a message", stoppedIn: "building", message: "", firstLines: [] } } } });
  paused.chat.composerDraft = "Resume";
  await paused.chat.sendComposerMessage();
  expect(paused.passes.planRetry).toHaveBeenCalledOnce();
  expect(paused.props.sendAgentMessage).not.toHaveBeenCalled();
});

// The owner, 8 Dec 2026: a plan a message paused says so in one line, and Resume goes on with it, as Retry did; while
// the answer runs Resume is disabled, with no line saying why. Other stops keep their words (a failed check, Fix it).
it("a plan paused by a message says so in one line, with Resume alone, disabled while the answer runs", async () => {
  const step = { ...BUILDING, planState: { state: "stopped", at: "2026-12-07T09:40:00.000Z", stopped: { reason: "message",
    summary: "you sent a message", stoppedIn: "building", message: "Your message went to the AI at once.", firstLines: [] } } };
  const { html, buttons, chat, passes } = await renderChat({ step });
  expect(chat.nextStep.headline).toBe("Plan is paused. A message was received. Press 'Resume'.");
  expect([chat.nextStep.supporting, chat.nextStep.next]).toEqual(["", ""]);
  expect(plain(html)).toContain("Plan is paused. A message was received. Press 'Resume'.");
  expect(plain(html)).not.toContain("Plan stopped");
  expect(plain(html)).not.toContain("Your message went to the AI");
  expect(buttons).toContain("Resume");
  expect(buttons).not.toContain("Retry");
  expect(buttons).not.toContain("Fix it");
  await chat.sendRoutingAction("retry");
  expect(passes.planRetry).toHaveBeenCalledOnce();

  const running = await renderChat({ step, running: true });
  expect(running.chat.nextStep.primary).toMatchObject({ label: "Resume", enabled: false, waits: "" });
  expect(running.html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Resume/u);
  expect(plain(running.html)).not.toContain("available when this answer ends");
});

it("the plan bar says Building, waiting on background commands with the part running, Done and Stopped in the plan's own words", async () => {
  const at = "2026-12-07T09:12:03.000Z";
  const cases = [
    [{ ...BUILDING, planState: { state: "building", at } }, true, /Plan: building · 2 of 6 built/u],
    [{ ...BUILDING, built: 6, ready: [], planState: { state: "checking", at, part: { index: 2, count: 4, label: "unit tests" } } }, false,
      /Plan: waiting on background commands · the full test suite, part 2 of 4 \(unit tests\)/u],
    [{ ...BUILDING, built: 6, ready: [], planState: { state: "checking", at } }, false,
      /Plan: waiting on background commands · the full test suite(?!,)/u],
    [{ step: "completed" }, false, /Plan done/u],
    [STOPPED, false, /Plan stopped: unit tests failed/u]
  ];
  for (const [step, running, line] of cases) {
    const { html, buttons, chat } = await renderChat({ step, running });
    expect(plain(html), step.planState?.state || step.step).toMatch(line);
    // Its full test suite runs with no AI turn (after Retry, or on a host's check runner): ▶ and Stop all the same.
    if (step.planState?.state === "checking") {
      expect([chat.nextStep.state, chat.nextStep.icon]).toEqual(["running", "$playCircle"]);
      expect(buttons).toContain("Stop");
    }
  }
});

it("shows none of the plan states the simple machine removed, whatever a request holds", async () => {
  const removed = /After the restart|Don't start it|Waits for an AI account|Vibe64 continues it at|Waits for the usage limit|Paused:|Plan built: ready for|fixing what its Verification found|preparing its next step|Plan finished/u;
  const usageLimit = { ...OWNER, followup: { messageId: "item-resume", message: "Continue the plan." },
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "usage-limit" }], resumeAt: "2026-11-29T18:00:00.000Z" };
  const pausedPlan = { messageId: "answer", status: "complete", stage: "implementation", workflow: true, delivery: "accepted",
    planPaused: { stage: "implementation", stoppedBy: null } };
  const stoppedReview = { messageId: "plan-request", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", planReview: true, planInvolved: true, stopped: true, error: "Paused at your request.", followup: null,
    input: { message: "Implement the plan." } };
  for (const [name, input] of [["owed step", { request: OWED, running: true, step: BUILT }], ["account wait", { request: OWNER }],
    ["usage-limit wait", { request: usageLimit }], ["paused plan", { request: pausedPlan }], ["held review", { step: BUILT }],
    ["paused review", { request: stoppedReview, step: BUILT }], ["finished", { step: { step: "completed" } }]]) {
    const { html, buttons } = await renderChat(input);
    expect(plain(html), name).not.toMatch(removed);
    expect(buttons, name).not.toContain("Don't start it");
  }
});

// A pass is suggested only while the chat is idle: while the plan's full test suite runs in the background the chat
// reads "Still working · waiting on background commands", and the full test suite's own reminder would be refused.
it("suggests no pass while the plan's full test suite runs in the background", async () => {
  const { chat, passes } = await renderChat({ step: { step: "completed" } });
  passes.recommendation.value = { id: "full-test-suite", title: "Full test suite", lastRun: null, runs: [], commitsSince: 40 };
  expect(chat.passSuggestionVisible).toBe(true);
  chat.backgroundWork = "the full test suite, part 2 of 9";
  expect(chat.passSuggestionVisible).toBe(false);
});
