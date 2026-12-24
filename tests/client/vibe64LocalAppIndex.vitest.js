import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

// Actual Learning Courses and shell-context setup/templates; only the courses
// adapter and presentation widgets are bounded fixtures.
import * as Vue from "vue";
import * as HostKeys from "../../src/lib/vibe64AssistantHost.js";
import * as LearningEnvironment from "../../src/lib/vibe64Learning.js";
import * as PageActivity from "../../src/lib/vibe64PageActivity.js";
import * as ColleagueModels from "../../src/lib/vibe64ColleagueModelBridge.js";
import { idleLearning } from "./helpers/learningHostParts.js";
import { allNodes, compiledUi, createTreeRenderer } from "./helpers/compiledComponent.js";
import { provideShellContext } from "./helpers/shellContext.js";
import { useVibe64ColleagueNavigation } from "../../src/composables/useVibe64ColleagueNavigation.js";
import { requestStudio } from "../../src/lib/studioUrls.js";

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent: () => {} }));

const uiWidget = { setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };

async function mountCourses({ slot = null, accounts = { aiOnboardingAvailable: Vue.ref(true), aiOnboardingNeeded: Vue.ref(false),
  requestVibe64AiOnboarding: vi.fn(() => true) } } = {}) {
  const route = Vue.reactive({ fullPath: "/app" });
  const calls = { pickerProps: null, opened: [] };
  const owner = { active: Vue.ref(true), learnerId: Vue.ref("learner"), busy: Vue.ref(false), startRetry: Vue.ref(null),
    learningResource: { data: Vue.ref({ ok: true, available: true, learnerId: "learner", sessions: [] }), isLoading: Vue.ref(false), loadError: Vue.ref("") },
    coursesResource: { data: Vue.ref({ ok: true, available: true, courses: [] }), isLoading: Vue.ref(false), loadError: Vue.ref("") } };
  owner.refresh = async () => null;
  owner.startLesson = async input => { calls.start = input; return { attemptId: "attempt", current: true }; };
  owner.resumeLesson = async attempt => { calls.resume = attempt; return { attemptId: attempt, current: true }; };
  // A start's failure shows on the card that requested it, through the picker's startError.
  const picker = { props: ["canStart", "canResume", "learningResult", "startError"], emits: ["start", "resume", "refresh"], setup(props, { emit }) {
    calls.pickerProps = props;
    return () => Vue.h("button", { "data-test": "start-lesson", onClick: () => emit("start", { courseId: "course", release: "0.1.7", lessonCode: "V64-START-00", expectedRevision: 3 }) },
      props.startError || "");
  } };
  // The shared controller's open step, recording each outcome Courses hands it (the outcome or its promise, which it
  // awaits as the real step does). That step's own rule (a start no longer current opens nothing) is tested on the
  // real controller in vibe64LearningEnvironment.vitest.js.
  const controller = { opened: async outcome => { const value = await outcome; calls.opened.push(value); return value; } };
  controller.startLesson = (selection, start) => start(selection).then(controller.opened);
  const component = compiledUi(path.resolve("src/components/learning/Vibe64LearningCourses.vue"), {
    vue: Vue, "vue-router": { useRoute: () => route }, "@local/vibe64-training/client/lesson-picker": { default: picker },
    "@/composables/useVibe64Learning.js": { useVibe64Learning: () => controller },
    "@local/vibe64-accounts/client": accounts, "@/lib/vibe64Learning.js": LearningEnvironment
  });
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component, { courses: owner }, slot ? { default: slot } : undefined) });
  for (const tag of ["v-btn", "v-alert", "v-skeleton-loader"]) app.component(tag, uiWidget);
  app.mount(root); await Vue.nextTick();
  return { app, root, owner, calls, route, accounts };
}

it("starts a lesson through the supplied courses owner and opens its actual returned attempt in the reader", async () => {
  const view = await mountCourses();
  try {
    expect(view.calls.pickerProps.canStart).toBe(true);
    allNodes(view.root).find(node => node.props?.["data-test"] === "start-lesson").props.onClick();
    await Vue.nextTick(); await Vue.nextTick();
    expect(view.calls.start).toEqual({ courseId: "course", release: "0.1.7", lessonCode: "V64-START-00", expectedRevision: 3 });
    await vi.waitFor(() => expect(view.calls.opened).toEqual([{ attemptId: "attempt", current: true }]));
    view.owner.startLesson = async () => ({ attemptId: "stale", current: false });
    allNodes(view.root).find(node => node.props?.["data-test"] === "start-lesson").props.onClick();
    await Vue.nextTick(); await Vue.nextTick();
    await vi.waitFor(() => expect(view.calls.opened, "a start that is no longer current goes to the shared open step, which decides")
      .toEqual([{ attemptId: "attempt", current: true }, { attemptId: "stale", current: false }]));
    view.owner.active.value = false; await Vue.nextTick();
    expect(view.calls.pickerProps.canStart).toBe(false);
  } finally { view.app.unmount(); }
});

it("retires local lesson errors when Learning closes, the route or the learner changes, including late failures", async () => {
  const view = await mountCourses();
  const messages = () => allNodes(view.root).map(node => node.text || "").join(" ");
  // The start passes through the shared controller, a few promise hops.
  const settle = async () => { for (let index = 0; index < 4; index += 1) await Vue.nextTick(); };
  const start = () => allNodes(view.root).find(node => node.props?.["data-test"] === "start-lesson").props.onClick();
  try {
    let reject;
    view.owner.startLesson = () => new Promise((_resolve, fail) => { reject = fail; });
    start();
    view.owner.active.value = false; await Vue.nextTick();
    view.owner.active.value = true; await Vue.nextTick();
    reject(new Error("retired operation")); await settle();
    expect(messages()).not.toContain("retired operation");
    view.owner.startLesson = async () => { throw new Error("current operation"); };
    start(); await settle();
    expect(messages()).toContain("current operation");
    view.route.fullPath = "/app/project/other"; await Vue.nextTick();
    expect(messages()).not.toContain("current operation");
    start(); await settle();
    expect(messages()).toContain("current operation");
    view.owner.learnerId.value = "another-learner"; await Vue.nextTick();
    expect(messages()).not.toContain("current operation");
    expect(view.calls.opened).toEqual([]);
  } finally { view.app.unmount(); }
});

it("tells a learner with no AI to set it up, before a start and when a start's practice project waits for their AI", async () => {
  const view = await mountCourses();
  const notice = () => allNodes(view.root).find(node => node.props?.["data-test"] === "learning-ai-notice");
  const settle = async () => { for (let index = 0; index < 4; index += 1) await Vue.nextTick(); };
  try {
    expect(notice(), "nothing to say while AI is set up").toBeUndefined();
    view.accounts.aiOnboardingNeeded.value = true; await Vue.nextTick();
    expect(allNodes(notice()).map(node => node.text || "").join(" ")).toContain("Lessons use your AI");
    // The start reserved the lesson, then its practice project refused for lack of AI.
    const waiting = "This lesson's practice project needs your AI, which isn't set up yet.";
    let reloaded = 0;
    view.owner.learningResource.reload = async () => {
      reloaded += 1;
      view.owner.learningResource.data.value = { ok: true, available: true, learnerId: "learner",
        active: { attemptId: "attempt", preparation: { phase: "preparing", failure: { code: LearningEnvironment.VIBE64_LEARNING_AI_REQUIRED_CODE, message: waiting } } } };
    };
    view.owner.startLesson = async () => { throw Object.assign(new Error(waiting), { code: LearningEnvironment.VIBE64_LEARNING_AI_REQUIRED_CODE }); };
    allNodes(view.root).find(node => node.props?.["data-test"] === "start-lesson").props.onClick();
    await settle();
    view.route.fullPath = "/app/project/training-attempt"; await Vue.nextTick();
    expect(reloaded, "the saved lesson is read again").toBe(1);
    const texts = allNodes(view.root).map(node => node.text || "").join(" ");
    expect(texts, "the saved lesson's reason stays after the start's navigation").toContain(waiting);
    expect(texts.split(waiting)).toHaveLength(2);
    expect(texts).not.toContain("Lessons use your AI");
    allNodes(notice()).find(node => node.props?.onClick).props.onClick();
    expect(view.accounts.requestVibe64AiOnboarding).toHaveBeenCalledTimes(1);
    view.accounts.aiOnboardingAvailable.value = false; await Vue.nextTick();
    expect(allNodes(notice()).some(node => node.props?.onClick), "no Set up your AI for a viewer who cannot set it up").toBe(false);
  } finally { view.app.unmount(); }
});

it("gives a host's Courses content the courses owner, its request state and the shared open", async () => {
  let scope = null;
  const view = await mountCourses({ slot: value => { scope = value; return [Vue.h("button", { "data-test": "host-resume",
    onClick: () => value.opened(owner => owner.resumeLesson("saved-lesson")) })]; } });
  try {
    expect([scope.courses, scope.busy, scope.canRequest]).toEqual([view.owner, false, true]);
    allNodes(view.root).find(node => node.props?.["data-test"] === "host-resume").props.onClick();
    await Vue.nextTick(); await Vue.nextTick();
    expect(view.calls.resume).toBe("saved-lesson");
    await vi.waitFor(() => expect(view.calls.opened).toEqual([{ attemptId: "saved-lesson", current: true }]));
  } finally { view.app.unmount(); }
});

it("shared original shell refs are per mount and only local composition supplies the established local display identity", () => {
  // Each shell's file link handler reads that shell's own session slots.
  const fileLinkShells = [];
  const context = compiledUi(path.resolve("src/components/Vibe64AssistantShellContext.vue"), { vue: Vue, "@/lib/vibe64AssistantHost.js": HostKeys,
    "@/lib/vibe64Learning.js": LearningEnvironment, "@/lib/vibe64PageActivity.js": PageActivity, "@/lib/vibe64ColleagueModelBridge.js": ColleagueModels,
    "@/composables/useVibe64FileLinks.js": { useVibe64FileLinks: shell => fileLinkShells.push(shell) },
    "vue-router": { useRouter: () => null } });
  const mount = local => {
    let captured;
    const probe = { setup() { captured = Object.fromEntries(Object.entries(HostKeys).map(([name, key]) => [name, Vue.inject(key, null)]));
      captured.colleagueModels = Vue.inject(ColleagueModels.VIBE64_COLLEAGUE_MODEL_KEY, null); return () => Vue.h("aside"); } };
    const root = { children: [] }, app = createTreeRenderer().createApp({ setup: () => () => Vue.h(context, { local }, { default: () => Vue.h(probe) }) });
    app.mount(root); return { app, captured };
  };
  const local = mount(true), nonLocal = mount(false);
  try {
    expect(local.captured.VIBE64_ASSISTANT_VIEWER_KEY).toEqual({ actorKey: "local" });
    expect(fileLinkShells).toEqual([
      { colleagueView: local.captured.VIBE64_COLLEAGUE_VIEW_KEY, assistantLayer: local.captured.VIBE64_ASSISTANT_HOST_KEY },
      { colleagueView: nonLocal.captured.VIBE64_COLLEAGUE_VIEW_KEY, assistantLayer: nonLocal.captured.VIBE64_ASSISTANT_HOST_KEY }
    ]);
    expect(fileLinkShells[0].colleagueView).toBe(local.captured.VIBE64_COLLEAGUE_VIEW_KEY);
    expect(fileLinkShells[0].assistantLayer).toBe(local.captured.VIBE64_ASSISTANT_HOST_KEY);
    expect(nonLocal.captured.VIBE64_ASSISTANT_VIEWER_KEY).toBeNull();
    for (const key of ["VIBE64_COLLEAGUE_VIEW_KEY", "VIBE64_COLLEAGUE_LAYOUT_KEY", "VIBE64_COLLEAGUE_PREVIEW_KEY", "VIBE64_BROWSER_NAVIGATION_KEY", "VIBE64_PAGE_FOCUS_KEY"]) {
      expect(Vue.isRef(local.captured[key])).toBe(true); expect(local.captured[key].value).toBeNull();
      expect(local.captured[key]).not.toBe(nonLocal.captured[key]);
    }
    // One page activity channel per shell for the lesson step bar's do beats.
    expect(typeof local.captured.VIBE64_PAGE_ACTIVITY_KEY.report).toBe("function");
    expect(local.captured.VIBE64_PAGE_ACTIVITY_KEY).not.toBe(nonLocal.captured.VIBE64_PAGE_ACTIVITY_KEY);
    // One Colleague model bridge per shell, with no Colleague mounted yet.
    expect(local.captured.colleagueModels.available.value).toBe(false);
    expect(local.captured.colleagueModels).not.toBe(nonLocal.captured.colleagueModels);
    // One Learning environment controller per shell, closed until the overlay binds a viewer.
    expect(local.captured.VIBE64_LEARNING_KEY.state.open).toBe(false);
    expect(local.captured.VIBE64_LEARNING_KEY.state.actorKey).toBe("");
    expect(local.captured.VIBE64_LEARNING_KEY).not.toBe(nonLocal.captured.VIBE64_LEARNING_KEY);
  } finally { local.app.unmount(); nonLocal.app.unmount(); }
});

// A stand-in that is one element named for what it stands for, with the props it was given (declared as the real
// component declares them, so a bare attribute reads as the real one reads it) and its slot inside.
const stubPart = (name, props = {}) => ({ inheritAttrs: false, props,
  setup: (given, { attrs, slots }) => () => Vue.h("div", { "data-stub": name, "data-props": given, ...attrs }, slots.default?.()) });
const stubbed = (root, name) => allNodes(root).filter(node => node.props?.["data-stub"] === name);
const insideStub = (node, name) => { for (let parent = node.parent; parent; parent = parent.parent) if (parent.props?.["data-stub"] === name) return true; return false; };

it("builds the local shell from its context, voice host, Colleague host and Learning overlay, with the page held and its sign-in prompt waiting", () => {
  const none = () => {};
  const component = compiledUi(path.resolve("src/App.vue"), {
    vue: Vue,
    "./components/Vibe64AssistantShellContext.vue": { default: stubPart("shell-context", { local: Boolean }) },
    "./components/Vibe64LocalColleagueHost.vue": { default: stubPart("colleague-host") },
    "./components/Vibe64LocalVoiceHost.vue": { default: stubPart("voice-host") },
    "./components/learning/Vibe64LearningOverlay.vue": { default: stubPart("learning-overlay") },
    "./components/learning/Vibe64LearningRouteHold.vue": { default: stubPart("route-hold") },
    "vue-router": { RouterView: stubPart("router-view") },
    "@jskit-ai/shell-web/client/components/ShellErrorHost": { default: stubPart("error-host") },
    "@local/vibe64-accounts/client": { AiOnboardingHost: stubPart("ai-onboarding", { canConfigure: Boolean, actorKey: String }) },
    "./composables/useVibe64HiddenTabAnimationPause.js": { useVibe64HiddenTabAnimationPause: none },
    "./composables/useVibe64InAppLinks.js": { useVibe64InAppLinks: none }
  });
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component) });
  for (const tag of ["v-app"]) app.component(tag, uiWidget);
  app.mount(root);
  try {
    const [context] = stubbed(root, "shell-context");
    expect(context.props["data-props"], "the shell's context is the local one").toEqual({ local: true });
    const [voice] = stubbed(root, "voice-host");
    for (const name of ["colleague-host", "learning-overlay"]) {
      const [part] = stubbed(root, name);
      expect(insideStub(part, "voice-host"), `${name} sits in the voice host`).toBe(true);
    }
    expect(insideStub(voice, "shell-context")).toBe(true);
    const [view] = stubbed(root, "router-view");
    expect(insideStub(view, "route-hold"), "the page waits behind the route hold").toBe(true);
    expect(insideStub(view, "voice-host")).toBe(true);
    const [onboarding] = stubbed(root, "ai-onboarding");
    expect(insideStub(onboarding, "route-hold"), "its account reads wait with the page").toBe(true);
    expect(insideStub(onboarding, "shell-context")).toBe(true);
    expect(onboarding.props["data-props"]).toEqual({ canConfigure: true, actorKey: "local" });
    expect(stubbed(root, "error-host")).toHaveLength(1);
  } finally { app.unmount(); }
});

it("gives Colleague the page focus, the studio request and the shell's browser navigator, which the shell loses with the host", async () => {
  const given = [];
  const colleague = { props: ["focus", "navigate", "request"], setup(props) { given.push(props); return () => Vue.h("div", { "data-stub": "colleague" }); } };
  const host = compiledUi(path.resolve("src/components/Vibe64LocalColleagueHost.vue"), {
    vue: Vue,
    "@local/vibe64-colleague/client": { Vibe64Colleague: colleague },
    "@local/vibe64-voice/client": { Vibe64ColleagueAvatar: stubPart("avatar") },
    "@/composables/useVibe64LocalAvatarPreferences.js": { useVibe64LocalAvatarPreferences: () => ({ avatars: { colleague: "robot" } }) },
    "@/composables/useVibe64ColleagueNavigation.js": { useVibe64ColleagueNavigation },
    "@/lib/studioUrls.js": { requestStudio }
  });
  const router = createRouter({ history: createMemoryHistory(),
    routes: [{ path: "/app/project/:slug/:rest(.*)*", component: { render: () => null } }] });
  await router.push("/app/project/demo");
  const root = { children: [] };
  // Mounted with nothing but the shell's context: the host needs no conversation runtime of its own.
  const app = createTreeRenderer().createApp({ render: () => Vue.h(host) });
  app.use(router);
  const slots = provideShellContext(app, { learning: Vue.reactive({}) });
  app.mount(root);
  let mounted = true;
  try {
    await Vue.nextTick();
    expect(given).toHaveLength(1);
    const [props] = given;
    expect(typeof props.navigate).toBe("function");
    expect(slots.browserNavigation.value, "the navigator the shell holds is the one Colleague drives").toBe(props.navigate);
    expect(props.request).toBe(requestStudio);
    expect(props.focus).toMatchObject({ projectSlug: "demo", route: "/app/project/demo" });
    expect(slots.pageFocus.value, "the page focus is published to the shell as Colleague gets it").toBe(props.focus);
    app.unmount(); mounted = false;
    expect(slots.browserNavigation.value).toBeNull();
    expect(slots.pageFocus.value).toBeNull();
  } finally { if (mounted) app.unmount(); }
});

// Local /app has no Projects page: it resolves by mode once the mode is read.
// Develop opens the started project; Learn opens Learn's place.
describe("local /app mode resolver", () => {
  // The server redirects a request for /app to the started project; `startedUrl`
  // is where that redirect ends (still /app when no project was started).
  async function resolveApp({ startedUrl = "http://127.0.0.1:4531/app/project/my-app", learning = idleLearning() } = {}) {
    const replace = vi.fn(async () => {});
    const fetch = vi.fn(async () => ({ ok: true, url: startedUrl }));
    vi.stubGlobal("fetch", fetch);
    const stub = name => ({ props: ["title", "error"], setup: (props, { slots }) => () => Vue.h("div", { "data-stub": name, ...props },
      [slots.default?.(), slots["top-right"]?.(), slots.actions?.()]) });
    const page = compiledUi(path.resolve("src/pages/app/index.vue"), {
      vue: Vue, "vue-router": { useRouter: () => ({ replace }) },
      "@/components/StudioAppShellLayout.vue": { default: stub("shell") },
      "@/components/studio/StudioErrorNotice.vue": { default: stub("error") },
      "@/components/studio/Vibe64AuthSettingsButton.vue": { default: stub("account-settings") },
      "@/composables/useVibe64Learning.js": { useVibe64Learning: () => learning }
    });
    const root = { children: [] };
    const app = createTreeRenderer().createApp({ render: () => Vue.h(page) });
    for (const tag of ["v-btn", "v-skeleton-loader"]) app.component(tag, uiWidget);
    app.mount(root);
    const settle = async () => { for (let index = 0; index < 4; index += 1) { await Promise.resolve(); await Vue.nextTick(); } };
    await settle();
    return { app, root, replace, fetch, settle };
  }

  it("opens the started project in Develop by following the server's /app redirect", async () => {
    const view = await resolveApp();
    try {
      expect(view.fetch).toHaveBeenCalledWith("/app", { method: "HEAD", credentials: "same-origin" });
      expect(view.replace).toHaveBeenCalledWith("/app/project/my-app");
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });

  it("waits for the mode, then opens Learn's place in Learn mode", async () => {
    const learning = Vue.reactive({ state: { modeRead: false }, learnMode: false, modePlace: vi.fn(() => "/app/project/training-abc/dashboard") });
    const view = await resolveApp({ learning });
    try {
      expect(view.replace, "nothing before the mode is read").not.toHaveBeenCalled();
      Object.assign(learning, { learnMode: true, state: { modeRead: true } });
      await view.settle();
      expect(view.replace).toHaveBeenCalledWith("/app/project/training-abc/dashboard");
      expect(view.fetch).not.toHaveBeenCalled();
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });

  it("explains a missing started project with Try again instead of a Projects page", async () => {
    // The server did not redirect /app: no project was started.
    const view = await resolveApp({ startedUrl: "http://127.0.0.1:4531/app" });
    try {
      expect(view.replace).not.toHaveBeenCalled();
      const notice = allNodes(view.root).find(node => node.props?.["data-stub"] === "error");
      expect(notice.props.error).toContain("no started project");
      expect(allNodes(view.root).some(node => node.props?.["data-stub"] === "account-settings")).toBe(true);
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });
});

// /app/learning: Learn mode with no practice project selected is the project
// page with no project selected.
it("renders /app/learning as the project page", () => {
  const page = compiledUi(path.resolve("src/pages/app/learning.vue"), { "./project/[slug].vue": { default: { render: () => Vue.h("main", { "data-stub": "project-page" }) } } });
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(page) });
  app.mount(root);
  try { expect(allNodes(root).some(node => node.props?.["data-stub"] === "project-page")).toBe(true); } finally { app.unmount(); }
});
