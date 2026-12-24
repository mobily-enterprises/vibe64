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
  ssrContextKey
} from "vue";
import { describe, expect, it, vi } from "vitest";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { readAutopilotViewSource } from "./helpers/autopilotViewSource.js";

vi.mock("vuetify/lib/components/VBtn/index.mjs", () => ({
  VBtn: defineComponent({ render: () => null })
}));

vi.mock("vuetify/lib/components/VIcon/index.mjs", () => ({
  VIcon: defineComponent({ render: () => null })
}));

// The main chat's own setup, for what a chosen hint and the working line do: the hints' owner records what the chat
// gives it, and the person typing elsewhere is a label the test sets. The composer's other parts are stubbed.
const chatMocks = vi.hoisted(() => ({ hints: null, typingLabel: null, visible: null }));
vi.mock("../../src/composables/useVibe64PromptHints.js", async (importOriginal) => {
  const { ref: vueRef } = await import("vue");
  return {
    ...await importOriginal(),
    useVibe64PromptHints(options) {
      chatMocks.hints = options;
      chatMocks.visible = vueRef(false);
      return { blurComposer() {}, dismissPromptHints() {}, focusComposer() {}, loading: vueRef(false), preview: vueRef(""),
        previewPromptHint() {}, selectPromptHint() {}, suggestions: vueRef([]), visible: chatMocks.visible };
    }
  };
});
vi.mock("../../src/composables/useVibe64SessionTypingPresence.js", async () => {
  const { ref: vueRef } = await import("vue");
  chatMocks.typingLabel = vueRef("");
  return { useVibe64SessionTypingPresence: () => ({ blur() {}, noteInputActivity() {}, submit() {}, typingLabel: chatMocks.typingLabel }) };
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
  return { app, container, events, state };
}

// The main chat's setup with an idle, empty chat around it: nothing sent, no turn, the composer's draft and input the
// test's own.
async function mountChat() {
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
  it("shows a stable pending label without creating a transcript message", () => {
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

  it("reuses the support row for authenticated typing presence", () => {
    const autopilot = readAutopilotViewSource();
    const promptTextarea = fs.readFileSync(promptTextareaPath, "utf8");

    expect(autopilot).toContain("useVibe64SessionTypingPresence({");
    expect(autopilot).toContain('event: VIBE64_SESSION_CHANGED_EVENT');
    expect(autopilot).toContain('payload.assistantProgress');
    expect(autopilot).toContain(
      'const openCodeProviderLabel = computed(() => vibe64ProviderPresentation(props.session?.assistantSelection).label || "OpenCode");'
    );
    expect(autopilot).toContain('`${openCodeProviderLabel.value} is using a tool…`');
    expect(autopilot).toContain('`${openCodeProviderLabel.value} is reasoning…`');
    expect(autopilot).toContain('"opencode-server-message-delivered"');
    expect(autopilot).toContain('"opencode-server-turn-active"');
    expect(autopilot).toContain('"opencode-server-turn-idle"');
    expect(autopilot).toContain(
      "assistantProgressLabel: openCodeProgressLabel"
    );
    expect(autopilot).toMatch(
      /watch\(agentActive,[\s\S]{0,120}!active[\s\S]{0,120}openCodeProgressLabel\.value = ""[\s\S]{0,80}immediate: true/u
    );
    // What the label says and when it pulses: 'puts the person typing, the AI's work, ... in the support row'.
    expect(autopilot).toContain(':activity="{ label: composerAssistantLabel, animated: composerActivityAnimated }"');
    expect(autopilot).toContain('@input-activity="noteTypingActivity"');
    expect(autopilot).toContain("stopTypingOnSubmit();");
    expect(autopilot).toContain("stopTypingOnBlur();");
    expect(promptTextarea).toContain('"input-activity"');
    expect(promptTextarea).toContain('@input-activity="emit(\'input-activity\')"');
  });

  // What a chosen hint does is 'fills and refocuses the editable composer with a chosen hint rather than sending it'.
  it("binds the composer's hint events, placeholder and focus handling in its template", () => {
    const autopilot = readAutopilotViewSource();
    const promptTextarea = fs.readFileSync(promptTextareaPath, "utf8");

    expect(autopilot).toContain('@select="selectPromptHint"');
    expect(autopilot).toContain('@preview="previewPromptHint"');
    expect(autopilot).toContain(':placeholder="composerPromptHintPlaceholder"');
    expect(autopilot).toContain(
      ':placeholder-affects-height="!composerPromptHintPreview"'
    );
    expect(autopilot).toContain("promptHintPreview.value");
    expect(promptTextarea).toContain('"attachment-state-change"');
    expect(promptTextarea).toContain('"escape"');
    expect(promptTextarea).toContain('@focus="emit(\'focus\', $event)"');
    expect(promptTextarea).toContain('@blur="emit(\'blur\', $event)"');
    expect(promptTextarea).toContain("focus: focusTextarea");
    expect(promptTextarea).toContain("function preserveHeightForNextModelValue()");
    expect(promptTextarea).toContain("promptInput.value?.preserveHeightForNextModelValue()");
    expect(autopilot).toContain('@blur="handleComposerBlur"');
    expect(autopilot).toContain('@focusout="handleComposerRegionFocusOut"');
    expect(autopilot).toContain('@dismiss="dismissPromptHintsAndFocus"');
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
    mounted.app.unmount();
  });

  it("hydrates one shared project policy and passes it through hidden runtime hosts", () => {
    const sessionPanel = fs.readFileSync(sessionPanelPath, "utf8");
    const sessionPanelComposable = fs.readFileSync(sessionPanelComposablePath, "utf8");
    const runtimeHost = fs.readFileSync(runtimeHostPath, "utf8");

    expect(sessionPanelComposable).toContain("const projectSettings = useEndpointResource({");
    expect(sessionPanelComposable).toContain("projectSettingsQueryKey(");
    expect(sessionPanel).toContain(':prompt-hint-policy="promptHintPolicy"');
    expect(runtimeHost).toContain(':prompt-hint-policy="props.promptHintPolicy"');
    // The main chat hands that policy and the session's address to its hints: 'keeps static starters available ...'.
  });
});
