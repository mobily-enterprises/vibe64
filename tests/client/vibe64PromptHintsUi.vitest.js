import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import {
  createRenderer,
  defineComponent,
  h,
  markRaw,
  nextTick,
  reactive,
  ref,
  ssrContextKey,
  effectScope
} from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { VIBE64_SESSION_CHANGED_EVENT } from "../../src/lib/vibe64SessionRequestConfig.js";
import { useVibe64OpenCodeProgress } from "../../src/composables/useVibe64OpenCodeProgress.js";
import { readAutopilotViewSource } from "./helpers/autopilotViewSource.js";

vi.mock("vuetify/lib/components/VBtn/index.mjs", () => ({
  VBtn: defineComponent({ render: () => null })
}));

vi.mock("vuetify/lib/components/VIcon/index.mjs", () => ({
  VIcon: defineComponent({ render: () => null })
}));

// The main chat's own setup, for what a chosen hint and the working line do: the hints' owner records what the chat
// gives it, and the person typing elsewhere is a label the test sets. The composer's other parts are stubbed.
const chatMocks = vi.hoisted(() => ({ hints: null, typingLabel: null, visible: null, preview: null, realtime: [],
  hintCalls: { blur: vi.fn(), dismiss: vi.fn(), focus: vi.fn(), preview: vi.fn(), select: vi.fn() },
  typingCalls: { blur: vi.fn(), noteInputActivity: vi.fn(), options: null, submit: vi.fn() } }));
// The progress composable's realtime subscription is recorded, to be driven by the test.
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent(options) { chatMocks.realtime.push(options); }
}));
vi.mock("../../src/composables/useVibe64PromptHints.js", async (importOriginal) => {
  const { ref: vueRef } = await import("vue");
  return {
    ...await importOriginal(),
    useVibe64PromptHints(options) {
      chatMocks.hints = options;
      chatMocks.visible = vueRef(false);
      chatMocks.preview = vueRef("");
      return { blurComposer: chatMocks.hintCalls.blur, dismissPromptHints: chatMocks.hintCalls.dismiss,
        focusComposer: chatMocks.hintCalls.focus, loading: vueRef(false), preview: chatMocks.preview,
        previewPromptHint: chatMocks.hintCalls.preview, selectPromptHint: chatMocks.hintCalls.select,
        suggestions: vueRef([]), visible: chatMocks.visible };
    }
  };
});
vi.mock("../../src/composables/useVibe64SessionTypingPresence.js", async () => {
  const { ref: vueRef } = await import("vue");
  chatMocks.typingLabel = vueRef("");
  return { useVibe64SessionTypingPresence: (options) => {
    chatMocks.typingCalls.options = options;
    return { blur: chatMocks.typingCalls.blur, noteInputActivity: chatMocks.typingCalls.noteInputActivity,
      submit: chatMocks.typingCalls.submit, typingLabel: chatMocks.typingLabel };
  } };
});
vi.mock("../../src/composables/useVibe64Passes.js", async (importOriginal) => ({ ...await importOriginal(),
  useVibe64Passes: () => ({ recommendation: { value: null } }) }));
for (const child of ["Vibe64AgentPlanUsage", "Vibe64WorkPlan", "Vibe64ChatModeControls", "Vibe64SessionAssistantMenu",
  "Vibe64StarredMenu", "Vibe64PassesMenu", "Vibe64PassSuggestion", "Vibe64AutopilotPromptTextarea",
  "Vibe64ConversationLog", "Vibe64ComposerDelivery", "Vibe64MainChatApprovals", "Vibe64TemporaryAiWorkspace"]) {
  vi.doMock(`../../src/components/studio/vibe64-session/${child}.vue`, () => ({ default: { render: () => null } }));
}

import { AssistantComposerSupport } from "@jskit-ai/assistant-core/client/conversation";

const promptTextareaPath = path.resolve(
  "src/components/studio/vibe64-session/Vibe64AutopilotPromptTextarea.vue"
);
const sessionPanelPath = path.resolve("src/components/studio/Vibe64SessionPanel.vue");
const sessionPanelComposablePath = path.resolve("src/composables/useVibe64SessionPanel.js");
const runtimeHostPath = path.resolve(
  "src/components/studio/vibe64-session/Vibe64SessionRuntimeHost.vue"
);
// The published component, compiled from its own file for this test's renderer.
const { descriptor: hintDescriptor } = parse(fs.readFileSync(AssistantComposerSupport.__file, "utf8"), {
  filename: AssistantComposerSupport.__file
});
const hintScript = compileScript(hintDescriptor, { id: "assistant-composer-support-test" });
const hintTemplate = compile(hintDescriptor.template.content, {
  bindingMetadata: hintScript.bindings,
  mode: "function",
  prefixIdentifiers: true
});
AssistantComposerSupport.render = new Function("Vue", hintTemplate.code)(VueRuntime);

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, slots.default?.());
    }
  });
}

function testRenderer() {
  return createRenderer({
    createComment: (text) => ({ text, type: "comment" }),
    createElement: (type) => ({ children: [], parent: null, props: {}, type }),
    createText: (text) => ({ text, type: "text" }),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) {
        parent.children.push(child);
      } else {
        parent.children.splice(index, 0, child);
      }
    },
    nextSibling(node) {
      const index = node.parent?.children?.indexOf(node) ?? -1;
      return index >= 0 ? node.parent.children[index + 1] || null : null;
    },
    parentNode: (node) => node.parent,
    patchProp(element, key, _previous, value) {
      element.props[key] = value;
    },
    remove(child) {
      const index = child.parent?.children?.indexOf(child) ?? -1;
      if (index >= 0) {
        child.parent.children.splice(index, 1);
      }
    },
    setElementText(element, text) {
      element.text = text;
    },
    setText(node, text) {
      node.text = text;
    }
  });
}

function findNodes(root, predicate, matches = []) {
  if (predicate(root)) {
    matches.push(root);
  }
  for (const child of root.children || []) {
    findNodes(child, predicate, matches);
  }
  return matches;
}

function nodeText(node) {
  return [node?.text, ...(node?.children || []).map(nodeText)]
    .filter(Boolean)
    .join("");
}

// Each mounted app is unmounted after its test, whether its assertions passed or not.
const mountedApps = [];
afterEach(() => { for (const app of mountedApps.splice(0)) app.unmount(); });

function mountPromptHints(input = {}) {
  const state = reactive({
    activity: { label: "" },
    loading: false,
    statusId: "prompt-hint-status",
    suggestions: [],
    ...input
  });
  const events = {
    dismiss: vi.fn(),
    focusout: vi.fn(),
    preview: vi.fn(),
    select: vi.fn()
  };
  const Root = defineComponent({
    setup() {
      return () => h(AssistantComposerSupport, {
        ...state,
        onDismiss: events.dismiss,
        onFocusout: events.focusout,
        onPreview: events.preview,
        onSelect: events.select
      });
    }
  });
  const container = { children: [], parent: null, type: "root" };
  const app = testRenderer().createApp(Root);
  app.component("VBtn", passthroughComponent("button"));
  app.component("VIcon", passthroughComponent("span"));
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(container);
  mountedApps.push(app);
  return { app, container, events, state };
}

// The main chat's setup with an idle, empty chat around it: nothing sent, no turn, the composer's draft and input the
// test's own.
async function mountChat() {
  for (const call of [...Object.values(chatMocks.hintCalls), chatMocks.typingCalls.blur,
    chatMocks.typingCalls.noteInputActivity, chatMocks.typingCalls.submit]) call.mockClear();
  const hintsAllowed = ref(false);
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  const props = reactive({
    active: true,
    conversationLog: null,
    // Kept raw, as the view hands it on: its canSubmit stays a ref.
    conversationRuntime: markRaw({ canSubmit: ref(true) }),
    promptHintPolicy: { dynamic: false, staticStarters: true },
    sendAgentMessage: vi.fn(),
    session: { sessionId: "session-1", metadata: {} },
    sessionsApiPath: "/api/vibe64/sessions"
  });
  const parts = {
    assistantAccessScopeKey: ref("owner"),
    // Whether the AI may make hints, read reactively as the view's own answer is.
    assistantCanUsePurpose: vi.fn((purpose) => purpose === "prompt_hint" && hintsAllowed.value),
    assistantPurposes: ref({}),
    assistantRestrictionMessage: ref(""),
    chatTurns: ref([]),
    composerDraft: ref(""),
    composerInput: ref(null),
    composerPlaceholder: ref("Message the AI"),
    numberedQuestions: ref([]),
    previewAttachmentState: ref({ captureBusy: false, diagnosticsBusy: false }),
    props,
    sessionId: ref("session-1"),
    sessionSourceRoot: ref("/projects/shop/sessions/active/session-1/source"),
    submitComposerMessage: vi.fn(),
    testApproval: ref(null),
    thinkingAnimated: ref(false),
    thinkingLabel: ref("Thinking…"),
    thinkingVisible: ref(false)
  };
  const view = new Proxy(parts, { get: (values, key) => key in values ? values[key] : (values[key] = ref(undefined)) });
  const chat = ref();
  const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h({ ...Chat, render: () => null }, { view, ref: chat }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, { report: vi.fn(() => ({})), dismiss: vi.fn() });
  app.mount({});
  return { app, hintsAllowed, parts, props, state: () => chat.value.$.setupState };
}


describe("Vibe64 prompt hints UI", () => {
  // A layout rule: nothing renders the whole view here, so the order of its parts is read from the source.
  it("lays the support row between the conversation log and the composer, with no thinking mark of its own", () => {
    const autopilot = readAutopilotViewSource();

    expect(autopilot).toContain("<AssistantComposerSupport");
    expect(autopilot.indexOf("<AssistantComposerSupport")).toBeGreaterThan(
      autopilot.indexOf("<Vibe64ConversationLog")
    );
    expect(autopilot.indexOf("<AssistantComposerSupport")).toBeLessThan(
      autopilot.indexOf('class="studio-autopilot__composer"')
    );
    expect(autopilot.indexOf("<AssistantComposerSupport")).toBeLessThan(
      autopilot.indexOf("<Vibe64TemporaryAiWorkspace")
    );
    expect(autopilot).not.toContain("studio-autopilot__thinking-mark");
  });

  it("keeps static starters available without granting dynamic hints", async () => {
    const chat = await mountChat();
    try {
      const { canRequest } = chatMocks.hints;
      // A blank conversation asks for its starters even where the AI may not make hints.
      expect(canRequest.value).toBe(true);
      expect(chat.parts.assistantCanUsePurpose).not.toHaveBeenCalledWith("prompt_hint");
      // Once it has a turn, only an AI allowed to make hints is asked.
      chat.parts.chatTurns.value = [{ id: "turn-1" }];
      expect(canRequest.value).toBe(false);
      expect(chat.parts.assistantCanUsePurpose).toHaveBeenLastCalledWith("prompt_hint");
      chat.hintsAllowed.value = true;
      expect(canRequest.value).toBe(true);
      // The project's one policy and the session's address reach the hints as the page gives them.
      expect(chatMocks.hints.policy.value).toEqual({ dynamic: false, staticStarters: true });
      expect(chatMocks.hints.sessionsApiPath.value).toBe("/api/vibe64/sessions");
    } finally {
      chat.app.unmount();
    }
  });

  it("puts the person typing, the AI's work, a restriction or a waiting approval in the support row, and pulses only for work", async () => {
    const chat = await mountChat();
    try {
      const state = chat.state();
      const { parts, props } = chat;
      expect(state.composerAssistantLabel).toBe("");
      expect(state.composerSupportStatusVisible).toBe(false);
      // No AI turn: the row says who else is typing, standing still.
      chatMocks.typingLabel.value = "Ada is typing…";
      expect(state.composerAssistantLabel).toBe("Ada is typing…");
      expect(state.composerActivityAnimated).toBe(false);
      expect(state.composerSupportStatusVisible).toBe(true);
      // The AI's work takes its place, and only it pulses.
      parts.thinkingVisible.value = true;
      parts.thinkingAnimated.value = true;
      expect(state.composerAssistantLabel).toBe("Thinking…");
      expect(state.composerActivityAnimated).toBe(true);
      parts.assistantRestrictionMessage.value = "This AI can't answer here.";
      expect(state.composerAssistantLabel).toBe("This AI can't answer here.");
      expect(state.composerActivityAnimated).toBe(false);
      parts.assistantRestrictionMessage.value = "";
      props.conversationLog = { error: "The conversation could not load." };
      expect(state.composerAssistantLabel).toBe("");
      expect(state.composerActivityAnimated).toBe(false);
      props.conversationLog = null;
      parts.testApproval.value = { state: "waiting" };
      expect(state.composerAssistantLabel).toBe("Waiting for memory approval");
      expect(state.composerActivityAnimated).toBe(false);
      // With nothing to say, the row stays for the hints alone.
      parts.testApproval.value = null;
      parts.thinkingVisible.value = false;
      chatMocks.typingLabel.value = "";
      expect(state.composerSupportStatusVisible).toBe(false);
      chatMocks.visible.value = true;
      expect(state.composerSupportStatusVisible).toBe(true);
    } finally {
      chat.app.unmount();
    }
  });

  it("fills and refocuses the editable composer with a chosen hint rather than sending it", async () => {
    const chat = await mountChat();
    try {
      const { composerDraft, composerInput, submitComposerMessage } = chat.parts;
      const heightKeptAt = [];
      const focus = vi.fn();
      composerInput.value = { focus, preserveHeightForNextModelValue: vi.fn(() => heightKeptAt.push(composerDraft.value)) };
      expect(chatMocks.hints.onSelect("   ")).toBe(false);
      expect(composerDraft.value).toBe("");
      expect(chatMocks.hints.onSelect("  Explain the current project  ")).toBe(true);
      expect(composerDraft.value).toBe("Explain the current project");
      // The box keeps its height for the new text, asked before the text changes.
      expect(heightKeptAt).toEqual([""]);
      await nextTick();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      // The same hint again leaves the draft and its height alone, and still nothing is sent.
      expect(chatMocks.hints.onSelect("Explain the current project")).toBe(true);
      expect(heightKeptAt).toEqual([""]);
      await nextTick();
      expect(focus).toHaveBeenCalledTimes(2);
      expect(submitComposerMessage).not.toHaveBeenCalled();
      expect(chat.props.sendAgentMessage).not.toHaveBeenCalled();
    } finally {
      chat.app.unmount();
    }
  });

  it("tells the typing presence about input, blur and submit, and takes the person typing from it", async () => {
    const chat = await mountChat();
    try {
      const state = chat.state();
      const { typingCalls } = chatMocks;
      // The presence follows the chat's own session and activity.
      expect(typingCalls.options.sessionId).toBe(chat.parts.sessionId);
      expect(typingCalls.options.sessionsApiPath.value).toBe("/api/vibe64/sessions");
      expect(typingCalls.options.active.value).toBe(true);
      chat.props.active = false;
      expect(typingCalls.options.active.value).toBe(false);
      chat.props.active = true;
      state.noteTypingActivity();
      expect(typingCalls.noteInputActivity).toHaveBeenCalledTimes(1);
      // A blur inside the composer or its support row keeps the hints; any other blur closes them.
      const inside = { closest: (selector) => selector.includes("data-assistant-composer-support") ? {} : null };
      state.handleComposerBlur({ relatedTarget: inside });
      expect(typingCalls.blur).toHaveBeenCalledTimes(1);
      expect(chatMocks.hintCalls.blur).not.toHaveBeenCalled();
      state.handleComposerBlur({ relatedTarget: { closest: () => null } });
      expect(typingCalls.blur).toHaveBeenCalledTimes(2);
      expect(chatMocks.hintCalls.blur).toHaveBeenCalledTimes(1);
      // Sending says the person stopped typing.
      chat.props.conversationRuntime.canSubmit.value = true;
      chat.parts.composerInput.value = { attachmentsCanSubmit: () => true };
      await state.sendComposerMessage();
      expect(typingCalls.submit).toHaveBeenCalledTimes(1);
    } finally {
      chat.app.unmount();
    }
  });

  it("closes the hints when focus leaves the composer region, and dismissing them refocuses the message box", async () => {
    const chat = await mountChat();
    try {
      const state = chat.state();
      const region = { contains: (node) => node === "inside" };
      state.handleComposerRegionFocusOut({ currentTarget: region, relatedTarget: "inside" });
      state.handleComposerRegionFocusOut({ currentTarget: region,
        relatedTarget: { closest: (selector) => selector === "[data-assistant-composer-support]" ? {} : null } });
      expect(chatMocks.hintCalls.blur).not.toHaveBeenCalled();
      state.handleComposerRegionFocusOut({ currentTarget: region, relatedTarget: { closest: () => null } });
      expect(chatMocks.hintCalls.blur).toHaveBeenCalledTimes(1);
      const focus = vi.fn();
      chat.parts.composerInput.value = { focus };
      state.dismissPromptHintsAndFocus();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(chatMocks.hintCalls.dismiss).toHaveBeenCalledTimes(1);
    } finally {
      chat.app.unmount();
    }
  });

  it("shows the previewed hint as the placeholder only while the box is empty and the hints are shown", async () => {
    const chat = await mountChat();
    try {
      const state = chat.state();
      expect(state.composerPromptHintPlaceholder).toBe("Message the AI");
      chatMocks.preview.value = "Explain the current project";
      // A preview waits for the hints to be visible.
      expect(state.composerPromptHintPlaceholder).toBe("Message the AI");
      chatMocks.visible.value = true;
      expect(state.composerPromptHintPlaceholder).toBe("Explain the current project");
      expect(state.composerPromptHintPreview).toBe("Explain the current project");
      chat.parts.composerDraft.value = "Something typed";
      expect(state.composerPromptHintPlaceholder).toBe("Message the AI");
      expect(state.composerPromptHintPreview).toBe("");
    } finally {
      chat.app.unmount();
    }
  });

  it("names what an OpenCode session is doing from its realtime progress, and clears the name when the turn is idle", () => {
    chatMocks.realtime.length = 0;
    const props = reactive({ active: true, session: { assistantSelection: { engineId: "opencode" }, sessionId: "s1" },
      sessionSelectionArchived: false });
    const scope = effectScope();
    const progress = scope.run(() => useVibe64OpenCodeProgress(props, { selectedAssistantSessionId: ref("s1") }));
    try {
      const subscription = chatMocks.realtime.at(-1);
      expect(subscription.event).toBe(VIBE64_SESSION_CHANGED_EVENT);
      const say = (payload) => subscription.onEvent({ payload: { sessionId: "s1", ...payload } });
      const label = () => progress.openCodeProgressLabel.value;
      say({ assistantProgress: { tool: "bash" } });
      expect(label()).toBe("OpenCode is using a tool…");
      say({ assistantProgress: { partType: "reasoning" } });
      expect(label()).toBe("OpenCode is reasoning…");
      say({ assistantProgress: { text: "Hello" } });
      expect(label()).toBe("OpenCode is writing…");
      say({ reason: "opencode-server-turn-active" });
      expect(label()).toBe("OpenCode is working…");
      say({ reason: "opencode-server-turn-idle" });
      expect(label()).toBe("");
      // Only the selected session's progress or turn events count, and only while it is an active OpenCode session.
      expect(subscription.matches({ payload: { sessionId: "s1", assistantProgress: { text: "x" } } })).toBe(true);
      expect(subscription.matches({ payload: { sessionId: "s1", reason: "opencode-server-message-delivered" } })).toBe(true);
      expect(subscription.matches({ payload: { sessionId: "other", assistantProgress: { text: "x" } } })).toBe(false);
      expect(subscription.matches({ payload: { sessionId: "s1", reason: "something-else" } })).toBe(false);
      expect(subscription.enabled.value).toBe(true);
      props.session = { assistantSelection: { engineId: "codex" }, sessionId: "s1" };
      expect(subscription.enabled.value).toBe(false);
      props.session = { assistantSelection: { engineId: "opencode" }, sessionId: "s1" };
      props.sessionSelectionArchived = true;
      expect(subscription.enabled.value).toBe(false);
    } finally {
      scope.stop();
    }
  });

  // The prompt textarea is not rendered in this file (its attachments need the upload commands), so the events it
  // relays to the chat are read from its source.
  it("relays the prompt input's activity, focus and blur from the prompt textarea", () => {
    const promptTextarea = fs.readFileSync(promptTextareaPath, "utf8");

    expect(promptTextarea).toContain('@input-activity="emit(\'input-activity\')"');
    expect(promptTextarea).toContain('@focus="emit(\'focus\', $event)"');
    expect(promptTextarea).toContain('@blur="emit(\'blur\', $event)"');
    expect(promptTextarea).toContain("preserveHeightForNextModelValue,");
  });

  it("renders a persistent live status and a keyboard-operable suggestion group", async () => {
    const mounted = mountPromptHints({ loading: true });
    let statuses = findNodes(mounted.container, (node) => node.props?.role === "status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0].props["aria-live"]).toBe("polite");
    expect(statuses[0].props["aria-atomic"]).toBe("true");
    expect(nodeText(statuses[0])).toBe("Thinking of a few ideas.");

    mounted.state.loading = false;
    const maximumLengthPrompt = "Set up a dashboard on the home page so I can see all my tracked projects and their status at a quick glance.";
    expect(maximumLengthPrompt).toHaveLength(108);
    mounted.state.suggestions = [
      {
        label: "Create dashboard view",
        prompt: maximumLengthPrompt
      },
      {
        label: "Explain current project",
        prompt: "Explain the current project in plain language before we decide what to change"
      },
      {
        label: "Plan small improvement",
        prompt: "Help me plan one small improvement that we can verify together"
      }
    ];
    await nextTick();

    statuses = findNodes(mounted.container, (node) => node.props?.role === "status");
    expect(statuses).toHaveLength(1);
    expect(nodeText(statuses[0])).toBe(
      "3 suggested prompts are available before the message controls."
    );
    const groups = findNodes(mounted.container, (node) => node.props?.role === "group");
    expect(groups).toHaveLength(1);
    expect(groups[0].props["aria-label"]).toBe("Suggested prompts");
    const buttons = findNodes(groups[0], (node) => node.type === "button");
    expect(buttons).toHaveLength(3);
    expect(buttons[0].props["aria-label"]).toContain(maximumLengthPrompt);
    expect(nodeText(buttons[0])).toBe("Create dashboard view");
    buttons[0].props.onMouseenter();
    expect(mounted.events.preview).toHaveBeenLastCalledWith(mounted.state.suggestions[0]);
    buttons[0].props.onMouseleave();
    expect(mounted.events.preview).toHaveBeenLastCalledWith(null);
    buttons[0].props.onFocus();
    expect(mounted.events.preview).toHaveBeenLastCalledWith(mounted.state.suggestions[0]);
    buttons[0].props.onBlur();
    expect(mounted.events.preview).toHaveBeenLastCalledWith(null);
    buttons[0].props.onClick();
    expect(mounted.events.select).toHaveBeenCalledWith(mounted.state.suggestions[0]);

    const section = findNodes(mounted.container, (node) => node.type === "section")[0];
    const keyboardEvent = {
      key: "Escape",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    };
    section.props.onKeydown(keyboardEvent);
    expect(keyboardEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(keyboardEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(mounted.events.dismiss).toHaveBeenCalledTimes(1);

    const focusoutEvent = { relatedTarget: null };
    section.props.onFocusout(focusoutEvent);
    expect(mounted.events.focusout).toHaveBeenCalledWith(focusoutEvent);
  });

  it("hydrates one shared project policy and passes it through hidden runtime hosts", () => {
    const sessionPanel = fs.readFileSync(sessionPanelPath, "utf8");
    const sessionPanelComposable = fs.readFileSync(sessionPanelComposablePath, "utf8");
    const runtimeHost = fs.readFileSync(runtimeHostPath, "utf8");

    expect(sessionPanelComposable).toContain("const projectSettings = useEndpointResource({");
    expect(sessionPanelComposable).toContain("projectSettingsQueryKey(");
    expect(sessionPanel).toContain(':prompt-hint-policy="promptHintPolicy"');
    expect(runtimeHost).toContain(':prompt-hint-policy="props.promptHintPolicy"');
  });
});
