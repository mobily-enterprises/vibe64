import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { parse } from "@vue/compiler-sfc";
import { compile, NodeTypes } from "@vue/compiler-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY } from "../../src/lib/vibe64SessionChecks.js";

// The chat's own setup, mounted as vibe64RoutingActionRefusal.vitest.js mounts it: its children and the composables that
// read the server are stand-ins, so what it takes from the host is all that differs.
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: vi.fn() }) }));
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

let mountedChat = null;
afterEach(() => { mountedChat?.unmount(); mountedChat = null; });

// The component the chat shows for the host's checks, with `provided` under the key or nothing provided.
async function chatSessionChecks(provided) {
  const { default: Chat } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  const props = Vue.reactive({ active: true, session: { sessionId: "shop-session", metadata: {} },
    conversationRuntime: { continueWorkflow: vi.fn() }, sendAgentMessage: vi.fn(), interruptAgentTurn: vi.fn(async () => true) });
  const parts = { props, routingRequest: Vue.computed(() => null), numberedQuestions: Vue.ref([]) };
  const view = new Proxy(parts, { get: (values, key) => key in values ? values[key] : (values[key] = Vue.ref(undefined)) });
  const chat = Vue.ref();
  const renderer = Vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  mountedChat = renderer.createApp({ render: () => h({ ...Chat, render: () => null }, { view, ref: chat }) });
  mountedChat.provide(Vue.ssrContextKey, { modules: new Set() });
  mountedChat.provide(SHELL_WEB_ERROR_RUNTIME_KEY, { report: vi.fn(() => ({})), dismiss: vi.fn() });
  if (provided) mountedChat.provide(VIBE64_SESSION_CHECKS_KEY, provided);
  mountedChat.mount({});
  return chat.value.$.setupState.sessionChecks;
}

// A host shows a session's running checks in its chat, just above the next-step card, through a component it
// provides under VIBE64_SESSION_CHECKS_KEY; public Vibe64 provides none, and then the composer is as it was.

const CHAT = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue", import.meta.url), "utf8");
const { descriptor } = parse(CHAT);

function findElement(node, test) {
  if (node.type === NodeTypes.ELEMENT && test(node)) return node;
  for (const child of node.children || []) {
    const found = findElement(child, test);
    if (found) return found;
  }
  return null;
}
const composer = findElement(descriptor.template.ast, (node) =>
  node.tag === "div" && node.props.some((prop) => prop.name === "class" && prop.value?.content === "studio-autopilot__composer"));
const composerElements = composer.children.filter((child) => child.type === NodeTypes.ELEMENT);
const nextStepIndex = composerElements.findIndex((child) => child.tag === "Vibe64NextStep");
const checksIndex = composerElements.findIndex((child) => child.tag === "component"
  && child.props.some((prop) => prop.name === "bind" && prop.arg?.content === "is" && prop.exp?.content === "sessionChecks"));

// The composer's own template from the host's component through the next-step card, rendered as the chat renders it.
const slice = composerElements.slice(checksIndex, nextStepIndex + 1).map((child) => child.loc.source).join("\n");
const render = new Function("Vue", compile(`<div data-test="composer">${slice}</div>`, { mode: "function" }).code)(Vue);
// The place the card keeps for the host's icon, as the chat names it, kept here rather than rendered.
const nextStepHosts = [];
const NextStep = defineComponent({
  name: "Vibe64NextStep", inheritAttrs: false, props: { checksHostId: { type: String, default: "" } },
  setup: (props) => () => { nextStepHosts.push(props.checksHostId); return h("section", { "data-test": "next-step" }); }
});
const HostChecks = defineComponent({
  props: { projectSlug: { type: String, required: true }, sessionId: { type: String, required: true }, iconTarget: { type: String, required: true } },
  setup: (props) => () => [h("aside", { "data-test": "host-checks" }, `${props.projectSlug}/${props.sessionId}`),
    h("i", { "data-test": "icon-target" }, props.iconTarget)]
});

function renderComposer({ sessionChecks, session = { sessionId: "s-7" }, sessionSelectionArchived = false, nextStep = null }) {
  const app = createSSRApp(defineComponent({
    components: { Vibe64NextStep: NextStep },
    setup: () => ({ sessionChecks, projectSlug: "shop", sessionId: session?.sessionId || "", props: { session, sessionSelectionArchived },
      checksPlanHostId: "plan-checks", checksComposerHostId: "composer-checks",
      nextStep, routingRequest: null, conversationLogVisible: true, routingActionError: "", nextStepStopping: false,
      interrupting: false, routingActionSending: "", sendRoutingAction() {}, pressNextStepSecondary() {},
      backgroundItems: { visible: false }, backgroundTasksPlaced: false }),
    render
  }));
  return renderToString(app);
}

it("takes the host's component from its key, and shows none when the host provides none", async () => {
  expect(typeof VIBE64_SESSION_CHECKS_KEY).toBe("symbol");
  expect(NO_SESSION_CHECKS.render()).toBeNull();
  expect(await chatSessionChecks(HostChecks)).toBe(HostChecks);
  mountedChat.unmount();
  expect(await chatSessionChecks(null)).toBeNull();
});

it("places the host's component immediately before the next-step card in the composer", () => {
  expect(nextStepIndex).toBeGreaterThan(-1);
  expect(checksIndex).toBe(nextStepIndex - 1);
});

it("renders a provided component with the session's project slug and id, before the next-step card", async () => {
  const html = await renderComposer({ sessionChecks: HostChecks });
  expect(html).toContain('<aside data-test="host-checks">shop/s-7</aside>');
  expect(html.indexOf("host-checks")).toBeLessThan(html.indexOf("next-step"));
});

it("renders nothing extra without a provided component, without a session, or for an archived selection", async () => {
  const bare = await renderComposer({ sessionChecks: null });
  expect(bare).toBe('<div data-test="composer"><!--v-if--><section data-test="next-step"></section></div>');
  expect(await renderComposer({ sessionChecks: HostChecks, session: null })).toBe(bare);
  expect(await renderComposer({ sessionChecks: HostChecks, sessionSelectionArchived: true })).toBe(bare);
});

// The host shows its icon in the chat, not above the card: beside the plan line's actions while a next step shows,
// else in the message box's icon row, after the chat mode button. Exactly one of the two places exists at a time.
it("tells the host where its icon goes: the plan line's place with a next step, the message box's without one", async () => {
  nextStepHosts.length = 0;
  const withStep = await renderComposer({ sessionChecks: HostChecks, nextStep: { state: "waiting", headline: "Waits for you" } });
  expect(withStep).toContain('<i data-test="icon-target">#plan-checks</i>');
  const withoutStep = await renderComposer({ sessionChecks: HostChecks });
  expect(withoutStep).toContain('<i data-test="icon-target">#composer-checks</i>');
  await renderComposer({ sessionChecks: null, nextStep: { state: "waiting", headline: "Waits for you" } });
  // The card keeps the place only where a host provides its component.
  expect(nextStepHosts).toEqual(["plan-checks", "plan-checks", ""]);
});

// 10 Dec 2026: on a workspace the checks icon vanished after the owner pressed Retry on a stopped plan, and came back
// only with a reload ("THIS HAS HAPPENED BEFORE"): the stopped plan's row and a running plan's actions were two places
// under one id, and the host's Teleport stayed in the removed one. Since 15 Dec 2026 the card has one layout whether the
// plan works, waits or is paused, so the icon has one place, under one id, that the card keeps as it changes.
it("keeps one place for the icon whether the plan waits, is paused or runs, under the id the host is told", async () => {
  nextStepHosts.length = 0;
  const cards = [{ state: "waiting", headline: "Waiting for you: the AI asked you something" },
    { state: "paused", headline: "Paused · 1 of 3 built" }, { state: "running", headline: "Plan: working · 1 of 3 built" }];
  const targets = [];
  for (const nextStep of cards) {
    const html = await renderComposer({ sessionChecks: HostChecks, nextStep });
    targets.push(html.match(/<i data-test="icon-target">#([^<]+)<\/i>/u)[1]);
  }
  expect(targets).toEqual(["plan-checks", "plan-checks", "plan-checks"]);
  expect(nextStepHosts).toEqual(targets);
});

// The message box's icons read [chat mode ✦] [checks] [+ Add to message] [☆ Starred] … (the owner, 10 Dec 2026): the chat
// mode button stays first, and the checks icon comes straight after it, then, while the AI has background tasks, their
// icon (vibe64BackgroundTasksPanel.vitest.js).
it("keeps the message box's place for the host's icon right after the chat mode button, before Add to message, only with a host and no next step", () => {
  const actions = findElement(descriptor.template.ast, (node) =>
    node.tag === "div" && node.props.some((prop) => prop.name === "class" && prop.value?.content === "studio-autopilot__composer-actions"));
  const row = actions.children.filter((child) => child.type === NodeTypes.ELEMENT);
  expect(row[0].tag, "the chat mode button comes first").toBe("Vibe64ChatModeControls");
  const place = row[1];
  expect(place.tag).toBe("span");
  expect(place.props.find((prop) => prop.name === "if")?.exp?.content).toBe("sessionChecks && !nextStep");
  expect(place.props.find((prop) => prop.name === "bind" && prop.arg?.content === "id")?.exp?.content).toBe("checksComposerHostId");
  expect(place.props.find((prop) => prop.name === "class")?.value?.content).toBe("studio-autopilot__composer-checks");
  expect(row[2].tag).toBe("Vibe64BackgroundTasksButton");
  // Then Add to message: the menu whose activator is the + button.
  expect(row[3].tag).toBe("v-menu");
  expect(row[3].loc.source).toMatch(/aria-label="Add to message"[^>]*icon="\$add"/u);
  // Chat mode draws one button in the row, its menu's activator; its dialogs open over the page, so nothing of it comes
  // between that button and the checks icon.
  const modes = parse(readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64ChatModeControls.vue", import.meta.url),
    "utf8")).descriptor.template.ast.children.filter((child) => child.type === NodeTypes.ELEMENT);
  expect(modes.map((child) => child.tag)).toEqual(["v-menu", "v-dialog"]);
  const activator = findElement(modes[0], (node) => node.tag === "template"
    && node.props.some((prop) => prop.name === "slot" && prop.arg?.content === "activator"));
  expect(activator.children.filter((child) => child.type === NodeTypes.ELEMENT).map((child) => child.tag)).toEqual(["v-btn"]);
  // Both ids are made as the chat's other ids are, unique to each chat.
  const script = descriptor.scriptSetup.content;
  expect(script).toMatch(/const checksPlanHostId = `[^`]*\$\{useId\(\)\}`;/u);
  expect(script).toMatch(/const checksComposerHostId = `[^`]*\$\{useId\(\)\}`;/u);
});
