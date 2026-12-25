import { readFileSync } from "node:fs";
import path from "node:path";
import { defineComponent, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { integrationConnectionText } from "../../src/lib/vibe64IntegrationConnectionText.js";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const mocks = vi.hoisted(() => ({ save: null, feedback: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({ useEndpointResource: () => ({ save: mocks.save }) }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => mocks.feedback }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({
  AssistantComposerSupport: { render: () => null }, AssistantConversationElement: { render: () => null }
}));
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks") }));
vi.mock("@/lib/vibe64AiTaskConversation.js", () => ({ aiTaskTranscript: () => ({}) }));
vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionSaveTarget.vue", () => ({ default: { render: () => null } }));
for (const name of ["Vibe64AgentSettingsMenu", "Vibe64AutopilotPromptTextarea", "Vibe64ChatModeControls", "Vibe64ComposerDelivery",
  "Vibe64ConversationAttachments", "Vibe64ConversationStatus", "Vibe64SteerReplyNote", "Vibe64TurnInterruption",
  "Vibe64SessionAssistantMenu"]) {
  vi.doMock(`../../src/components/studio/vibe64-session/${name}.vue`, () => ({ default: { render: () => null } }));
}

const { VIBE64_AI_TASKS_KEY } = await import("@local/vibe64-ai-tasks/client");
const sessionFolder = "src/components/studio/vibe64-session";
const sourceOf = (name) => path.resolve(sessionFolder, `${name}.vue`);
const { default: AiTaskChat } = await import("../../src/components/studio/vibe64-session/Vibe64AiTaskChat.vue");
const { default: CreateSessionButton } = await import("../../src/components/studio/vibe64-session/Vibe64CreateSessionButton.vue");
const { default: CreatePullRequestDialog } = await import("../../src/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue");
const { default: AutopilotDialogs } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue");
compileClientRender(AiTaskChat, sourceOf("Vibe64AiTaskChat"), "session-quality-chat");
compileClientRender(CreateSessionButton, sourceOf("Vibe64CreateSessionButton"), "session-quality-create");
compileClientRender(CreatePullRequestDialog, sourceOf("Vibe64CreatePullRequestDialog"), "session-quality-pull-request");
compileClientRender(AutopilotDialogs, sourceOf("Vibe64AutopilotDialogs"), "session-quality-dialogs");

const apps = [];
afterEach(() => { for (const app of apps.splice(0)) app.unmount(); });

// A Vuetify widget as the plain element it draws, named by `data-widget` so a test finds it.
function widget(tag, name) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, { ...attrs, "data-widget": name }, slots.default?.())
  });
}

function mount(Component, props, { provide = {} } = {}) {
  const app = createTreeRenderer().createApp(Component, props);
  for (const [name, tag] of [["VAlert", "div"], ["VBtn", "button"], ["VCard", "div"], ["VCardActions", "div"], ["VCardText", "div"],
    ["VCardTitle", "div"], ["VDialog", "div"], ["VIcon", "span"], ["VSheet", "div"], ["VSkeletonLoader", "div"], ["VSnackbar", "div"],
    ["VSpacer", "span"], ["VSwitch", "span"], ["VTextField", "span"], ["VTextarea", "span"]]) app.component(name, widget(tag, name));
  for (const key of Reflect.ownKeys(provide)) app.provide(key, provide[key]);
  app.provide(ssrContextKey, { modules: new Set() });
  const root = { children: [], props: {}, tag: "root" };
  app.mount(root);
  apps.push(app);
  const find = (matches) => allNodes(root).filter((node) => node.tag && matches(node));
  const widgets = (name) => find((node) => node.props["data-widget"] === name);
  return { find, root, widgets, button: (label) => widgets("VBtn").find((node) => textOf(node).includes(label)) };
}

describe("an AI task chat that cannot be restored", () => {
  const chat = (conversation) => mount(AiTaskChat, {
    assistantSelection: {}, canConfigureRouting: false, connectionUnavailable: false, conversation, previewAttachmentState: {},
    projection: {}, sessionId: "session-1", visible: true
  });

  it("shows the failure as an error alert in the person's words, not as a loading line", () => {
    const view = chat({ loadError: ref("The conversation could not be loaded: The server is unavailable."), task: ref(null) });
    const [alert] = view.widgets("VAlert");
    expect(alert.props.type).toBe("error");
    expect(textOf(alert)).toContain("The conversation could not be loaded: The server is unavailable.");
    expect(view.widgets("VSkeletonLoader")).toEqual([]);
    expect(view.find((node) => node.props.role === "status")).toEqual([]);
  });

  it("offers Try again beside the failure, which reads the conversation again", () => {
    const retryLoad = vi.fn(async () => {});
    const view = chat({ loadError: ref("The conversation could not be loaded: The server is unavailable."), retryLoad, task: ref(null) });
    const [alert] = view.widgets("VAlert");
    const retry = allNodes(alert).find((node) => node.props["data-widget"] === "VBtn" && textOf(node).trim() === "Try again");
    expect(retry).toBeTruthy();
    retry.props.onClick();
    expect(retryLoad).toHaveBeenCalledOnce();
  });

  it("shows a skeleton named for what it waits for while the conversation loads", () => {
    const view = chat({ loadError: ref(""), task: ref(null) });
    const [skeleton] = view.widgets("VSkeletonLoader");
    expect(skeleton.props["aria-label"]).toBe("Loading the conversation…");
    expect(skeleton.props["aria-busy"]).toBe("true");
    expect(view.widgets("VAlert")).toEqual([]);
  });
});

describe("the New session button while creating is unavailable", () => {
  const button = (toolbar) => mount(CreateSessionButton, { toolbar });

  it("says why on press, in a message a person without hover can read", async () => {
    const reason = "You have reached the limit of open sessions. Archive one to start another.";
    const view = button({ canCreateSession: false, createSession: vi.fn(), createSessionRunning: false, createSessionTitle: reason });
    expect(view.widgets("VSnackbar")).toEqual([]);
    view.widgets("VBtn")[0].props.onClick();
    await nextTick();
    const [message] = view.widgets("VSnackbar");
    expect(textOf(message).trim()).toBe(reason);
  });

  it("opens the dialog, with no message, when creating is available", async () => {
    const view = button({ canCreateSession: true, createSession: vi.fn(), createSessionRunning: false, createSessionTitle: "Create a session" });
    view.widgets("VBtn")[0].props.onClick();
    await nextTick();
    expect(view.widgets("VSnackbar")).toEqual([]);
  });
});

describe("the Create pull request dialog before the repository status is read", () => {
  function dialog({ suspended = false } = {}) {
    const refresh = vi.fn(async () => {});
    mocks.save = vi.fn();
    mocks.feedback = { error: vi.fn(), success: vi.fn() };
    const dashboardContext = reactive({
      projectContext: { repository: { defaultBranch: "main", owner: "acme", name: "shop" } },
      session: { sessionId: "session-1", metadata: {} }, sessionId: "session-1", sessionsApiPath: "/api/sessions",
      sessionToolbar: { refreshRepositoryState: refresh }, sourceOperationsSuspended: suspended, workState: null
    });
    return { ...mount(CreatePullRequestDialog, { dashboardContext, modelValue: true }), refresh };
  }

  it("is named, and offers the check it asks for", async () => {
    const view = dialog();
    expect(view.widgets("VDialog")[0].props["aria-label"]).toBe("Create pull request");
    const check = view.button("Check repository status");
    expect(check.props.disabled).toBeFalsy();
    check.props.onClick();
    expect(view.refresh).toHaveBeenCalledWith("session-1");
    await nextTick();
  });

  it("says a session renewal holds Create, and offers no check meanwhile", () => {
    const view = dialog({ suspended: true });
    expect(textOf(view.root)).toContain("Wait for the session renewal to finish before creating a pull request.");
    expect(view.button("Check repository status").props.disabled).toBe(true);
  });
});

describe("the Save dialog before the repository status is read", () => {
  it("offers the check its message asks for, as the header's Save does", async () => {
    const refresh = vi.fn(async () => {});
    const parts = {
      props: { projectContext: {}, sessionToolbar: { refreshRepositoryState: refresh }, workState: null },
      saveWorkConfirmOpen: ref(true), saveWorkReview: ref(null), sessionId: ref("session-1"), sourceOperationsSuspended: ref(false)
    };
    // A part a test does not set is an empty ref, and Vue's own probes find nothing.
    const view = new Proxy(parts, {
      get: (values, key) => {
        if (key in values) return values[key];
        if (typeof key === "symbol" || key.startsWith("__v") || key === "then") return undefined;
        return (values[key] = ref(undefined));
      }
    });
    const mounted = mount(AutopilotDialogs, { view }, { provide: { [VIBE64_AI_TASKS_KEY]: { task: null, projection: {} } } });
    const check = mounted.button("Check repository status");
    expect(check, "the dialog offers the check").toBeTruthy();
    check.props.onClick();
    expect(refresh).toHaveBeenCalledWith("session-1");
    await nextTick();
  });
});

describe("an integration connection the conversation cannot act on", () => {
  it("says what each state means and what to do, and never prints the server's word alone", () => {
    for (const status of ["cancelled", "connected", "disconnected", "reconnect-required"]) {
      const text = integrationConnectionText(status);
      expect(text, status).toMatch(/Choose Connect|Skip/u);
      expect(text, status).not.toBe(status);
    }
    expect(integrationConnectionText("failed-in-some-new-way")).toBe(
      "The connection could not be understood. Choose Connect to check it again, or Skip."
    );
    const log = readFileSync(sourceOf("Vibe64ConversationLog"), "utf8");
    expect(log).toContain("integrationConnectionText(integrationConnections[turn.integrationSetup.requestId].status)");
    expect(log).not.toMatch(/\{\{\s*integrationConnections\[[^\]]+\]\.status\s*\}\}/u);
  });
});
