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
// A plan's v2 record (shared/planState.js): on until the person pauses it, its phase, and why it waits, when it does.
const record = (fields = {}) => ({ schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:40:00.000Z", ...fields });
// The owner's request: item 3 stopped when Claude signed out. A request runs or ends (10 Dec 2026): it ended, and the
// plan waits for the person in its own record, still on: their next message carries it on (15 Dec 2026).
const OWNER = { messageId: "plan-request", status: "complete", stage: "implementation", workflow: true, delivery: "pending",
  resolvedMode: "junior", planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "item-resume", message: "Continue the plan.", displayMessage: "Continue" },
  interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "item-resume" }],
  error: "The AI account needs signing in again: Claude isn't connected." };
const SIGNED_OUT = { ...BUILDING, planState: record({ waiting: { kind: "interrupted", why: "the AI account is signed out",
  message: "Sign in to it again in AI Accounts, then send a message to go on." } }) };
// The plan's Review and Deslop owed once a planned restart's window ends.
const OWED = { messageId: "plan-request", status: "complete", stage: "review", workflow: true, delivery: "pending",
  resolvedMode: "senior", planReview: true, planInvolved: true, input: { message: "Implement the plan." },
  followup: { messageId: "plan-review", message: "Review and Deslop the plan.", displayMessage: "Review and Deslop", owed: true } };
const ROUTING = { mode: "senior", autoSave: false };

afterEach(() => { mocks.chat = null; feedback.report.mockClear(); });

/** The chat in one state, rendered once; `chat` is its setup state, for pressing what it offers. */
async function renderChat({ request = null, step = BUILDING, running = false, goal = null, routing = ROUTING, purpose = "", revision = "", approvalMode = false } = {}) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  mocks.passes = { recommendation: ref(null), starting: ref(""), error: ref(""), passes: ref([]), unavailable: ref(""),
    planPause: vi.fn(async () => true), planResume: vi.fn(async () => true) };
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
    assistantAccountUnavailable: ref(false), conversationLogVisible: ref(true), approvalMode: ref(approvalMode), chatTurns: ref([]),
    composerDraft: ref(""), composerSending: ref(false), numberedQuestions: ref([]), answerChoices: ref([]),
    numberedQuestionSelectItems: ref([]), composerAttachments: ref([]), previewAttachmentState: ref({}),
    mainChatApprovals: reactive({ entries: [] }), submitComposerMessage: vi.fn(async () => true) };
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
  return { html, buttons, props, chat: mocks.chat, passes: mocks.passes, view };
}

const continues = (buttons) => buttons.filter((label) => /^Continue\b/u.test(label));

it("shows the owner's plan item that stopped when its AI account signed out as the waiting plan, with Pause, and the hints wait", async () => {
  // Seen on 29 Nov 2026: two Continues, on the strip and on the bar under it, for the same waiting step. The plan's own
  // record says it waits for the person: Retry, or their next message, carries it on (every stop shows its reason and
  // Retry, the owner, 21 Dec 2026), and Pause holds it; no Continue.
  const { html, buttons } = await renderChat({ request: OWNER, step: SIGNED_OUT });
  expect(continues(buttons)).toEqual([]);
  expect(buttons.filter(Boolean)).toEqual(["Pause", "Retry", "Send"]);
  expect(plain(html)).toContain("Waiting for you: the AI account is signed out");
  expect(plain(html)).toContain("Your next message carries the plan on.");
  // Nothing runs: the message box offers Send, and nothing offers Stop.
  expect(buttons).not.toContain("Stop");
  // The prompt hints wait while the step offers an action, so nothing sits between the conversation and it.
  expect(mocks.hints.held?.value).toBe(true);
});

// A project, 10 Dec 2026: a request outside a plan waited for a Continue that only brought the same answer. It ends now, saying
// why, and the person's next message goes on.
it("offers no Continue for a request outside a plan that ended early, and none while nothing waits", async () => {
  const { buttons, chat } = await renderChat({ request: { ...OWNER, planInvolved: false } });
  expect(continues(buttons)).toEqual([]);
  expect(chat.nextStep?.primary ?? null).toBe(null);
  // A plan with nothing waiting offers no Continue: nothing starts at a turn's end, and nothing here.
  expect(continues((await renderChat()).buttons)).toEqual([]);
  expect(continues((await renderChat({ step: BUILT })).buttons)).toEqual([]);
});

// A member's main-chat message waits for the owner to approve it, so the message box sends it for approval.
it("offers a member Send for approval in place of Send, and no Stop", async () => {
  const { buttons } = await renderChat({ approvalMode: true, step: null });
  expect(buttons).toContain("Send for approval");
  expect(buttons).not.toContain("Send");
  expect(buttons).not.toContain("Stop");
});

it("offers a paused goal's Continue in the same place, once", async () => {
  const { html, buttons, props, chat } = await renderChat({ step: null,
    goal: { status: "paused", objective: "Ship the threads report" } });
  expect(continues(buttons)).toEqual(["Continue"]);
  expect(html).toContain("Goal paused");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(props.conversationRuntime.changeGoal).toHaveBeenCalledWith("resume");
});


// The plan is on until the person pauses it (15 Dec 2026): Working, Checking, Waiting for you, Paused or Done, read from
// the plan's own record (step.planState). A failed final check, after its one automatic fix, waits for the person.
const WAITING = { ...BUILDING, planState: record({ phase: "checking", waiting: {
  kind: "check-failed", why: "the final check failed", part: "unit tests",
  message: "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.",
  firstLines: ["✖ tests/threads.test.js", "  AssertionError: expected 2 to equal 3"], checkId: "c-1234",
  log: "vibe64-helper check follow c-1234" } }) };
const PAUSED = { ...BUILDING, planState: record({ on: false }) };
const plain = (html) => html.replace(/<[^>]+>/gu, " ").replaceAll("&#39;", "'").replace(/\s+/gu, " ");

it("shows a waiting plan's line with Pause and Retry; each sends the plan's own action", async () => {
  const { html, buttons, props, chat, passes } = await renderChat({ step: WAITING });
  expect(chat.nextStep.state).toBe("waiting");
  expect(plain(html)).toContain("Waiting for you: the final check failed");
  // The failure's message, first lines and log stay in the plan's record, for the AI (8 Dec 2026).
  expect(plain(html)).not.toContain("The plan's final check stopped at its first failing part");
  expect(html).not.toContain("✖ tests/threads.test.js");
  expect(html).not.toContain("vibe64-helper check follow c-1234");
  // Pause, Retry, and the message box's Send, which carries the plan on too: no Fix it, no Continue, no Stop.
  expect(buttons.filter(Boolean)).toEqual(["Pause", "Retry", "Send"]);
  await chat.pressNextStepSecondary(chat.nextStep.secondary.kind);
  expect(passes.planPause).toHaveBeenCalledOnce();
  // Retry is the server's Resume of the waiting plan, which goes on with its next step.
  expect(chat.nextStep.primary.kind).toBe("retry");
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(passes.planResume).toHaveBeenCalledOnce();
  expect(props.conversationRuntime.continueWorkflow).not.toHaveBeenCalled();
  expect(props.sendAgentMessage).not.toHaveBeenCalled();
  expect(props.interruptAgentTurn).not.toHaveBeenCalled();
  // Refused, the reason stays beside it.
  passes.planPause.mockResolvedValueOnce(false);
  passes.error.value = "There's no running plan to pause.";
  expect(await chat.sendRoutingAction("pause")).toBe(false);
  expect(chat.routingActionError).toBe("There's no running plan to pause.");
});

// 7 Dec 2026: a lesson's plan, and one in Fix it with AI, offered no way on; one rule in every Main chat now.
it("offers a waiting plan's Pause and Retry and a paused plan's Resume in a lesson too", async () => {
  const waiting = await renderChat({ step: WAITING, purpose: "learning" });
  expect(waiting.buttons.filter(Boolean)).toEqual(["Pause", "Retry", "Send"]);
  const paused = await renderChat({ step: PAUSED, purpose: "learning" });
  expect(paused.buttons.filter(Boolean)).toEqual(["Resume", "Send"]);
});

// The person's Pause holds the plan once what runs finishes; Resume turns it back on. Neither waits for a turn: Pause
// sits beside the running plan's Stop, and a paused plan's Resume goes while the turn Pause let finish still runs.
it("offers Pause beside a working plan's Stop, and a paused plan's Resume, never held by the turn", async () => {
  const working = { messageId: "plan-request", status: "working", stage: "implementation", workflow: true, delivery: "accepted",
    resolvedMode: "senior", turnId: "turn-2", input: { message: "Implement the plan." } };
  const running = await renderChat({ request: working, step: { ...BUILDING, planState: record() }, running: true });
  expect([running.chat.nextStep.state, running.chat.nextStep.headline]).toEqual(["running", "Plan: working · 2 of 6 built"]);
  expect(running.chat.nextStep.primary).toMatchObject({ kind: "pause", label: "Pause", enabled: true, waits: "" });
  expect(running.buttons).toEqual(expect.arrayContaining(["Pause", "Stop"]));
  await running.chat.sendRoutingAction(running.chat.nextStep.primary.kind);
  expect(running.passes.planPause).toHaveBeenCalledOnce();
  expect(running.props.interruptAgentTurn).not.toHaveBeenCalled();

  const { html, buttons, chat, passes } = await renderChat({ step: PAUSED });
  expect([chat.nextStep.state, chat.nextStep.headline, chat.nextStep.supporting]).toEqual(["paused", "Paused · 2 of 6 built", "Resume carries the plan on."]);
  expect(plain(html)).toContain("Paused · 2 of 6 built");
  expect(buttons.filter(Boolean)).toEqual(["Resume", "Send"]);
  await chat.sendRoutingAction(chat.nextStep.primary.kind);
  expect(passes.planResume).toHaveBeenCalledOnce();
  const finishing = await renderChat({ request: working, step: PAUSED, running: true });
  expect(finishing.chat.nextStep.primary).toMatchObject({ kind: "resume", label: "Resume", enabled: true, waits: "" });
  expect(finishing.chat.nextStep.secondary).toEqual({ kind: "stop", label: "Stop" });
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

// E68, 8 Dec 2026: a typed "Fix it" pressed the stopped plan's button. Since 15 Dec 2026 nothing is pressed by typing:
// while the plan is on, the person's message is its next turn, so whatever they type goes to the AI as their message.
it("a message that is only a button's words goes as the person's message, pressing nothing", async () => {
  const { chat, passes, view } = await renderChat({ step: WAITING });
  for (const typed of ["Pause", "Resume", "Retry", "Fix it"]) {
    chat.composerDraft = typed;
    await chat.sendComposerMessage();
  }
  expect(view.submitComposerMessage).toHaveBeenCalledTimes(4);
  expect([passes.planPause, passes.planResume].map((action) => action.mock.calls.length)).toEqual([0, 0]);
});

it("the plan bar says Working, waiting on background commands with the part running, Waiting for you, Paused and Done in the plan's own words", async () => {
  const cases = [
    [{ ...BUILDING, planState: record() }, true, /Plan: working · 2 of 6 built/u],
    [{ ...BUILDING, built: 6, ready: [], planState: record({ phase: "checking", part: { index: 2, count: 4, label: "unit tests" } }) }, false,
      /Plan: waiting on background commands · the full test suite, part 2 of 4 \(unit tests\)/u],
    [{ ...BUILDING, built: 6, ready: [], planState: record({ phase: "checking" }) }, false,
      /Plan: waiting on background commands · the full test suite(?!,)/u],
    [{ step: "completed" }, false, /Plan done/u],
    [WAITING, false, /Waiting for you: the final check failed/u],
    [PAUSED, false, /Paused · 2 of 6 built/u]
  ];
  for (const [step, running, line] of cases) {
    const { html, buttons, chat } = await renderChat({ step, running });
    const name = JSON.stringify(step.planState || step.step);
    expect(plain(html), name).toMatch(line);
    expect(plain(html), name).not.toMatch(step.planState?.waiting ? /Plan stopped|Fix it/u : /Plan stopped|Retry|Fix it/u);
    // Its full test suite runs with no AI turn (on a host's check runner): ▶, Stop and Pause all the same.
    if (step.planState?.phase === "checking" && !step.planState.waiting) {
      expect([chat.nextStep.state, chat.nextStep.icon]).toEqual(["running", "$playCircle"]);
      expect(buttons).toEqual(expect.arrayContaining(["Stop", "Pause"]));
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
    // The chat rendered: its message box offers Send, or Stop while a turn runs, so an empty page proves nothing.
    expect(buttons.some((label) => label === "Send" || label === "Stop"), `${name} renders the message box`).toBe(true);
    expect(plain(html), name).not.toMatch(removed);
    expect(buttons, name).not.toContain("Don't start it");
    expect(buttons.filter((label) => ["Retry", "Fix it"].includes(label)), name).toEqual([]);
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
