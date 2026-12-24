import path from "node:path";
import { defineComponent, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { saveWorkButtonPress, saveWorkNoticeHeldReason } from "../../src/lib/vibe64SaveWorkButton.js";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionPin.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionToolbar.vue", () => ({ default: { render: () => null } }));
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks"), Vibe64AiTaskButton: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/WorkspaceSetupToolRows.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/repository/GitStandInIdentityNotice.vue", () => ({ default: { render: () => null } }));
// The terminal around the notice shows only what the notice puts in its error actions.
vi.mock("@/components/studio/Vibe64TemporaryActionTerminal.vue", () => ({
  default: { inheritAttrs: false, setup: (_props, { slots }) => () => (slots["error-actions"] ? slots["error-actions"]() : null) }
}));

const { VIBE64_AI_TASKS_KEY } = await import("@local/vibe64-ai-tasks/client");
const { default: Header } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue");
const { default: Activity } = await import("../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue");
compileClientRender(Header, path.resolve("src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue"), "save-work-header-test");
compileClientRender(Activity, path.resolve("src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue"), "save-work-activity-test");

const WAIT = "Wait for the current repository operation to finish";
const apps = [];
afterEach(() => { for (const app of apps.splice(0)) app.unmount(); });

function passthrough(tag) {
  return defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h(tag, attrs, slots.default?.()) });
}

// A tooltip shows its activator and, here always, its content, with the state the header gives it as an attribute.
const tooltip = defineComponent({
  inheritAttrs: false,
  setup: (_props, { attrs, slots }) => () => h("div", attrs, [slots.activator?.({ props: {} }), slots.default?.()])
});

// What the Autopilot view's parts are, as plain refs: a part a test does not set is an empty ref. Vue's own probes
// (symbols and `__v_` flags) find nothing, so the view is never taken for a ref.
function viewOf(parts) {
  return new Proxy(parts, {
    get: (values, key) => {
      if (key in values) return values[key];
      if (typeof key === "symbol" || key.startsWith("__v") || key === "then") return undefined;
      return (values[key] = ref(undefined));
    }
  });
}

function mount(Component, view, { provideTasks = false } = {}) {
  const app = createTreeRenderer().createApp(Component, { view });
  for (const [name, tag] of [["VAlert", "div"], ["VBtn", "button"], ["VIcon", "span"], ["VChip", "span"], ["VBadge", "span"], ["VSheet", "div"],
    ["VDivider", "hr"], ["VList", "ul"], ["VListItem", "li"], ["VMenu", "div"]]) app.component(name, passthrough(tag));
  app.component("VTooltip", tooltip);
  app.provide(ssrContextKey, { modules: new Set() });
  if (provideTasks) app.provide(VIBE64_AI_TASKS_KEY, { task: null, projection: {} });
  const root = { children: [], props: {}, tag: "root" };
  app.mount(root);
  apps.push(app);
  return { find: (matches) => allNodes(root).filter((node) => node.tag && matches(node)), root };
}

// The session header with Save shown: the repository can or cannot act as the test says.
function mountHeader({ disabled = false, suspended = false, sending = false, refresh = vi.fn(async () => {}) } = {}) {
  const parts = {
    githubProject: ref(false), mainChatApprovals: { isOwner: false, waitingCount: 0 },
    props: reactive({ active: true, session: { sessionId: "s1" }, sessionSelectionArchived: false,
      sessionToolbar: { refreshRepositoryState: refresh, sessions: [] }, workState: null }),
    repositoryOperationActive: ref(false), requestSaveWork: vi.fn(), saveWorkActivityLabel: ref("Save"),
    saveWorkDisabled: ref(disabled), saveWorkError: ref(""), saveWorkHeaderAriaLabel: ref("Save"),
    saveWorkHeaderVisible: ref(true), saveWorkOperationActive: ref(false), saveWorkRequiresUpdate: ref(false),
    saveWorkSending: ref(sending), saveWorkTitle: ref(WAIT), saveWorkUnsaved: ref(false), sessionId: ref("s1"),
    sessionToolbarVisible: ref(false), sourceOperationsSuspended: ref(suspended), temporaryAiWorkspace: ref(null),
    workspaceSetupActionVisible: ref(false)
  };
  const mounted = mount(Header, viewOf(parts));
  const save = mounted.find((node) => node.props["data-vibe64-guide"] === "save")[0];
  const tip = mounted.find((node) => "model-value" in node.props && node.props.location === "bottom")[0];
  return { ...mounted, parts, save, tip };
}

it("a press of Save says why it cannot act, rather than nothing, and otherwise checks, waits or saves", () => {
  expect(saveWorkButtonPress({ checking: false, checkAvailable: false, disabled: true })).toBe("explain");
  expect(saveWorkButtonPress({ checking: false, checkAvailable: true, disabled: true })).toBe("check");
  expect(saveWorkButtonPress({ checking: true, checkAvailable: true, disabled: true })).toBe("wait");
  expect(saveWorkButtonPress({ checking: false, checkAvailable: false, disabled: false })).toBe("save");
});

it("keeps Save reachable while it cannot act, marked unavailable, with its reason shown beside it on a press", async () => {
  // A disabled button takes no tap, hover or focus, so its reason never shows on a phone or to a pointer.
  const { parts, save, tip } = mountHeader({ disabled: true, sending: true });
  expect(save.props.disabled).toBe(false);
  expect(save.props["aria-disabled"]).toBe("true");
  expect(tip.props["model-value"]).toBe(false);
  await save.props.onClick();
  await nextTick();
  expect(tip.props["model-value"]).toBe(true);
  expect(textOf(tip)).toContain(WAIT);
  expect(parts.requestSaveWork).not.toHaveBeenCalled();
});

it("checks for updates when Save cannot act but a check can, holding the button, and says it is checking", async () => {
  let finish;
  const refresh = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
  const { parts, save, tip } = mountHeader({ disabled: true, refresh });
  expect(save.props["aria-disabled"]).toBeUndefined();
  expect(save.props["aria-label"]).toBe("Check for updates");
  const pressed = save.props.onClick();
  await nextTick();
  expect(refresh).toHaveBeenCalledWith("s1");
  expect(save.props.disabled).toBe(true);
  expect(save.props["aria-label"]).toBe("Checking repository status");
  expect(textOf(tip)).toContain("Checking…");
  finish();
  await pressed;
  await nextTick();
  expect(save.props.disabled).toBe(false);
  expect(parts.requestSaveWork).not.toHaveBeenCalled();
});

it("saves when Save can act", async () => {
  const { parts, save } = mountHeader();
  expect(save.props["aria-disabled"]).toBeUndefined();
  await save.props.onClick();
  expect(parts.requestSaveWork).toHaveBeenCalledTimes(1);
});

it("says why the Save or Update notice's Review resolved conflicts or Create draft PR waits, beside them", async () => {
  const title = "Wait for the current repository operation to finish";
  expect(saveWorkNoticeHeldReason({ held: false, renewing: false, saveWorkTitle: title })).toBe("");
  expect(saveWorkNoticeHeldReason({ held: true, renewing: false, saveWorkTitle: title })).toBe(title);
  expect(saveWorkNoticeHeldReason({ held: true, renewing: true, saveWorkTitle: title }))
    .toBe("Wait for the session renewal to finish before saving or updating.");

  // Each button is held exactly when it is disabled, and the reason is shown as text, which a phone reads too.
  const notice = ({ updateHeld = false, saveHeld = false, suspended = false } = {}) => {
    const mounted = mount(Activity, viewOf({
      githubProject: ref(true), props: reactive({ session: {} }), saveWorkDisabled: ref(saveHeld),
      saveWorkConnectedResults: ref([]), saveWorkError: ref("Save failed."), saveWorkFailure: ref({ code: "vibe64_pull_request_required" }),
      saveWorkTitle: ref(title), sessionPullRequest: ref(null), sourceOperationsSuspended: ref(suspended),
      updateConflictRecovery: ref(true), updateWorkDisabled: ref(updateHeld)
    }), { provideTasks: true });
    const button = (text) => mounted.find((node) => node.tag === "button" && textOf(node).trim() === text)[0];
    const why = mounted.find((node) => "data-vibe64-save-work-why" in node.props)[0];
    return { review: button("Review resolved conflicts"), pullRequest: button("Create draft PR"), why };
  };
  const free = notice();
  expect(free.review.props.disabled).toBe(false);
  expect(free.pullRequest.props.disabled).toBe(false);
  expect(free.why).toBeUndefined();

  const saving = notice({ saveHeld: true, updateHeld: true });
  expect(saving.review.props.disabled).toBe(true);
  expect(saving.pullRequest.props.disabled).toBe(true);
  expect(saving.why.props.role).toBe("status");
  expect(textOf(saving.why).trim()).toBe(title);

  const renewing = notice({ suspended: true });
  expect(renewing.review.props.disabled).toBe(true);
  expect(renewing.pullRequest.props.disabled).toBe(true);
  expect(textOf(renewing.why).trim()).toBe("Wait for the session renewal to finish before saving or updating.");

  // Create draft PR waits only for Save, Review resolved conflicts only for Update.
  const updateOnly = notice({ updateHeld: true });
  expect(updateOnly.review.props.disabled).toBe(true);
  expect(updateOnly.pullRequest.props.disabled).toBe(false);
  expect(textOf(updateOnly.why).trim()).toBe(title);
});
